// The tracker's `ids()` in a real browser (#54), with no compose stack. Pages,
// the built script and a collector run on loopback. The collector answers the
// `GET /api/event` of `ids()` with ids the test sets, as the metrics server
// answers it, and with CORS for the pages' origin. That the server's ids are
// the ones the next event gets is shown on Postgres in
// `apps/server/src/ids.itest.ts`. Run with `pnpm test:e2e e2e/ids.spec.mjs`.

import { expect, test } from "./fixtures.mjs";
import { shell, startServers } from "./lib.mjs";

let s;

const VISITOR = "00112233445566778899aabbccddeeff";
const SESSION = "0b7c1c4e-8d0e-4f5c-9a3b-2c1d0e9f8a7b";
const IDS = { ids: { visitor_id: VISITOR, session_id: SESSION } };

test.beforeAll(async () => {
	s = await startServers({ delayMs: 50 });
	s.route("/checkout", shell(`${s.tag()}<p id="ready">ready</p>`));
	s.route(
		"/consent/checkout",
		shell(`${s.tag("data-require-consent")}<p id="ready">ok</p>`),
	);
});

test.afterAll(async () => {
	await s?.close();
});

test.afterEach(() => {
	// No question for the ids carried a cookie.
	for (const asked of s.idsAsked) expect(asked.cookie).toBe("");
	s.clear();
});

/** Every request the browser asked for to the collector, from this context. */
function watchCollector(context) {
	const asked = [];
	context.on("request", (request) => {
		if (request.url().startsWith(s.collector)) asked.push(request.url());
	});
	return asked;
}

async function storage(page, context) {
	return {
		cookies: (await context.cookies()).length,
		...(await page.evaluate(async () => ({
			cookie: document.cookie,
			local: localStorage.length,
			session: sessionStorage.length,
			databases: (await indexedDB.databases()).length,
		}))),
	};
}

const EMPTY = { cookies: 0, cookie: "", local: 0, session: 0, databases: 0 };

/** Defines `navigator.globalPrivacyControl` before any script of the page runs. */
async function gpc(page, value) {
	await page.addInitScript((on) => {
		Object.defineProperty(Navigator.prototype, "globalPrivacyControl", {
			get: () => on,
			configurable: true,
		});
	}, value);
}

test("ids() gives the session's ids and the checkout ref, and a full visit with it leaves cookies, local storage, session storage and IndexedDB empty", async ({
	page,
	context,
}) => {
	s.setIds(IDS);
	await page.goto(`${s.pages}/checkout`);
	await s.waitFor((e) => e.type === "pageview");
	const given = await page.evaluate(() => window.folkstats.ids());
	expect(given).toEqual({
		visitor_id: VISITOR,
		session_id: SESSION,
		ref: `mm1_${VISITOR}_${SESSION}`,
	});
	// The ref is a value a Payment Link keeps as client_reference_id
	// (https://docs.stripe.com/payment-links/url-parameters, checked
	// 2026-12-10).
	expect(given.ref).toMatch(/^[A-Za-z0-9_-]{1,200}$/);
	expect(s.idsAsked).toHaveLength(1);
	expect(s.idsAsked[0].path).toBe("/api/event?site=mm_e2e_site");
	expect(s.idsAsked[0].origin).toBe(s.pages);
	// ids() sent no event of its own.
	expect(s.events().map((e) => e.type)).toEqual(["pageview"]);
	await page.evaluate(() => {
		history.pushState(null, "", "/checkout/next");
		window.folkstats.track("checkout_started");
	});
	await s.waitFor((e) => e.name === "checkout_started");
	expect(await storage(page, context)).toEqual(EMPTY);
});

test("ids() answers null when the server has no open session, after asking once more", async ({
	page,
}) => {
	await page.goto(`${s.pages}/checkout`);
	await s.waitFor((e) => e.type === "pageview");
	const given = await page.evaluate(() => window.folkstats.ids());
	expect(given).toBeNull();
	expect(s.idsAsked).toHaveLength(2);
});

test("with consent required and not given, ids() answers null, makes no request and leaves storage empty (#93)", async ({
	page,
	context,
}) => {
	s.setIds(IDS);
	const asked = watchCollector(context);
	await page.goto(`${s.pages}/consent/checkout`);
	const given = await page.evaluate(async () => {
		const m = window.folkstats;
		const before = await m.ids();
		m.consent(false);
		return [before, await m.ids()];
	});
	expect(given).toEqual([null, null]);
	await page.waitForTimeout(300);
	expect(asked).toEqual([]);
	expect(s.idsAsked).toEqual([]);
	expect(s.received).toEqual([]);
	expect(await storage(page, context)).toEqual(EMPTY);
});

test("after consent(true), ids() asks with the consent mark", async ({
	page,
}) => {
	s.setIds(IDS);
	await page.goto(`${s.pages}/consent/checkout`);
	const given = await page.evaluate(() => {
		window.folkstats.consent(true);
		return window.folkstats.ids();
	});
	expect(given?.session_id).toBe(SESSION);
	expect(s.idsAsked.map((a) => a.path)).toEqual([
		"/api/event?site=mm_e2e_site&consent=1",
	]);
});

test("with Global Privacy Control, ids() answers null and makes no request, even after consent(true) (#93)", async ({
	page,
	context,
}) => {
	s.setIds(IDS);
	await gpc(page, true);
	const asked = watchCollector(context);
	await page.goto(`${s.pages}/checkout`);
	const given = await page.evaluate(() => {
		window.folkstats.consent(true);
		return window.folkstats.ids();
	});
	expect(given).toBeNull();
	await page.waitForTimeout(300);
	expect(asked).toEqual([]);
	expect(s.idsAsked).toEqual([]);
	expect(await storage(page, context)).toEqual(EMPTY);
});

test("the recipe's call on a page whose script was blocked gives undefined, throws nothing, and the checkout goes on (review of #54)", async ({
	page,
}) => {
	s.setIds(IDS);
	// As an ad blocker does, the script is refused.
	await page.route("**/script.js", (route) => route.abort());
	const errors = [];
	page.on("pageerror", (e) => errors.push(String(e)));
	await page.goto(`${s.pages}/checkout`);
	const result = await page.evaluate(async () => {
		const ids = await window.folkstats?.ids?.();
		return { ids: ids ?? "none", checkout: "went on" };
	});
	expect(result).toEqual({ ids: "none", checkout: "went on" });
	expect(errors).toEqual([]);
	expect(s.idsAsked).toEqual([]);
});
