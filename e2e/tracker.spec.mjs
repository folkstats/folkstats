// The tracker's behaviour in a real browser, with no compose stack. Pages,
// the built script and a collector run on loopback. Run with `pnpm test:e2e`.
// It needs a Chromium. Firefox and WebKit are not run.
//
// Two of these are simulated, because an automated Chromium cannot be made to
// prerender a page or restore one from the back-forward cache on request. The
// prerendering test sets `document.prerendering` and dispatches
// `prerenderingchange`. The restore test dispatches `pageshow` with
// `persisted` set. Hiding a tab is simulated in `delivery.spec.mjs`.

import { randomBytes } from "node:crypto";
import { eventSchema, identifyProof } from "../packages/core/dist/index.js";
import { expect, test } from "./fixtures.mjs";
import { shell, startServers } from "./lib.mjs";

let s;
const identifyCase = { user: "user-e2e-1", proof: "" };

test.beforeAll(async () => {
	s = await startServers({ delayMs: 50 });
	const tag = s.tag();
	s.route("/auto", shell(`${tag}<p id="ready">ready</p>`));
	s.route("/spa", shell(`${tag}<p id="ready">ready</p>`));
	s.route(
		"/element-div",
		shell(
			`<div id="folkstats">an element</div><div id="moltedMetrics"></div>${tag}`,
		),
	);
	s.route(
		"/element-form",
		shell(
			`<form id="folkstats"><input name="q"><input name="track"></form>${tag}`,
		),
	);
	s.route(
		"/queue",
		shell(
			`<script>
window.folkstats = window.folkstats || function () { (folkstats.q = folkstats.q || []).push(arguments); };
window.__calls = [];
folkstats("track", "early_one", { n: 1 });
folkstats("track", "early_two");
folkstats("page");
folkstats("track", "early_three", { n: 3 });
</script>${s.tag()}`,
		),
	);
	s.route(
		"/signed-out",
		shell(
			`<script>
window.moltedMetrics = window.moltedMetrics || function () { (moltedMetrics.q = moltedMetrics.q || []).push(arguments); };
moltedMetrics("reset");
moltedMetrics("track", "after_sign_out");
</script>${s.tag()}`,
		),
	);
	// The proof is made here, as a site's backend makes it, with a secret
	// built at run time. The page hands it to the tracker untouched (#83).
	identifyCase.proof = identifyProof(
		randomBytes(32).toString("base64url"),
		"mm_e2e_site",
		identifyCase.user,
		new Date(),
	);
	s.route(
		"/signed-in",
		shell(
			`<script>
window.folkstats = window.folkstats || function () { (folkstats.q = folkstats.q || []).push(arguments); };
</script>${s.tag()}<p id="ready">ok</p>`,
		),
	);
	s.route(
		"/signed-in-manual",
		shell(`${s.tag("data-manual")}<p id="ready">ok</p>`),
	);
	s.route(
		"/clean",
		shell(`${s.tag('data-params="plan"')}<p id="ready">ok</p>`),
	);
	s.route(
		"/private/page",
		shell(`${s.tag('data-exclude="/private/*, /thanks"')}<p id="ready">ok</p>`),
	);
	s.route(
		"/open",
		shell(`${s.tag('data-exclude="/private/*, /thanks"')}<p id="ready">ok</p>`),
	);
	s.route(
		"/no-site",
		shell(
			`<script src="${s.pages}/script.js" data-endpoint="${s.endpoint}"></script>`,
		),
	);
});

test.afterAll(async () => {
	await s?.close();
});

test.afterEach(() => {
	// Whatever a test did, no request needed a preflight, every body went as
	// text/plain with no cookie, and every body is an event the server takes.
	expect(s.received.filter((r) => r.method !== "POST")).toEqual([]);
	for (const r of s.received) {
		expect(r.contentType).toMatch(/^text\/plain/);
		expect(r.cookie).toBe("");
		const parsed = eventSchema.safeParse(JSON.parse(r.text));
		expect(parsed.success, r.text).toBe(true);
	}
	s.clear();
});

const pageviews = () => s.events().filter((e) => e.type === "pageview");

test("a page with an element whose id is folkstats still sends its page view and gets the API", async ({
	page,
}) => {
	for (const path of ["/element-div", "/element-form"]) {
		const errors = [];
		page.on("pageerror", (e) => errors.push(String(e)));
		await page.goto(`${s.pages}${path}`);
		await s.waitFor((e) => e.type === "pageview" && e.url.endsWith(path));
		const state = await page.evaluate(() => ({
			own: Object.hasOwn(window, "folkstats"),
			shared: window.folkstats === window.moltedMetrics,
			track: typeof window.folkstats.track,
			isElement: window.folkstats instanceof Element,
		}));
		expect(state, path).toEqual({
			own: true,
			shared: true,
			track: "function",
			isElement: false,
		});
		await page.evaluate(() => window.folkstats.track("after_collision"));
		await s.waitFor((e) => e.name === "after_collision");
		expect(errors, path).toEqual([]);
		s.clear();
	}
});

test("a full visit leaves cookies, local storage, session storage and IndexedDB empty", async ({
	page,
	context,
}) => {
	await page.goto(`${s.pages}/auto`);
	await s.waitFor((e) => e.type === "pageview");
	await page.evaluate(() => {
		history.pushState(null, "", "/auto/next");
		window.folkstats.track("visit_event", { a: 1 });
	});
	await s.waitFor((e) => e.name === "visit_event");
	await s.waitFor((e) => e.type === "pageview", 2);
	expect(await context.cookies()).toEqual([]);
	expect(
		await page.evaluate(async () => ({
			cookie: document.cookie,
			local: localStorage.length,
			session: sessionStorage.length,
			databases: (await indexedDB.databases()).length,
		})),
	).toEqual({ cookie: "", local: 0, session: 0, databases: 0 });
});

test("route changes through pushState, replaceState and the back button send one page view each for a new path, and none for a query or a fragment", async ({
	page,
}) => {
	await page.goto(`${s.pages}/spa`);
	await s.waitFor((e) => e.type === "pageview");
	await page.evaluate(() =>
		history.pushState({ n: 1 }, "", "/spa/a?token=secret#top"),
	);
	await s.waitFor((e) => e.url.endsWith("/spa/a"));
	await page.evaluate(() => history.replaceState({ n: 2 }, "", "/spa/b"));
	await s.waitFor((e) => e.url.endsWith("/spa/b"));
	// Neither of these leaves the page.
	await page.evaluate(() => history.pushState(null, "", "/spa/b?only=query"));
	await page.evaluate(() => {
		location.hash = "#fragment";
	});
	await page.evaluate(() => history.replaceState(null, "", "/spa/b#again"));
	// Back to the first page: the entry stack is /spa, /spa/b, ?only=query, #fragment.
	await page.evaluate(() => history.go(-3));
	await page.waitForURL(`${s.pages}/spa`);
	await s.waitFor(
		(e) => e.type === "pageview" && e.url === `${s.pages}/spa`,
		2,
	);
	await page.waitForTimeout(300);
	expect(pageviews().map((e) => e.url)).toEqual([
		`${s.pages}/spa`,
		`${s.pages}/spa/a`,
		`${s.pages}/spa/b`,
		`${s.pages}/spa`,
	]);
	for (const e of pageviews()) expect(e.url).not.toMatch(/[?#]/);
	for (const e of pageviews().slice(1, 3)) {
		expect(e.referrer).toMatch(/\/spa(\/a)?$/);
	}
	// What the page does with history is not changed.
	expect(
		await page.evaluate(() => [
			history.pushState(null, "", "/spa/c"),
			history.state,
			history.length > 1,
		]),
	).toEqual([undefined, null, true]);
	await s.waitFor((e) => e.url.endsWith("/spa/c"));
});

test("nothing is sent while the page is prerendering, and the page view goes out when it is shown", async ({
	page,
}) => {
	await page.addInitScript(() => {
		Object.defineProperty(document, "prerendering", {
			get: () => true,
			configurable: true,
		});
	});
	await page.goto(`${s.pages}/auto`);
	await page.waitForTimeout(500);
	expect(s.events()).toEqual([]);
	await page.evaluate(() => {
		Object.defineProperty(document, "prerendering", {
			get: () => false,
			configurable: true,
		});
		document.dispatchEvent(new Event("prerenderingchange"));
	});
	await s.waitFor((e) => e.type === "pageview");
});

test("a page view goes out when the page is restored from the back-forward cache", async ({
	page,
}) => {
	await page.goto(`${s.pages}/auto`);
	await s.waitFor((e) => e.type === "pageview");
	await page.evaluate(() =>
		window.dispatchEvent(
			new PageTransitionEvent("pageshow", { persisted: false }),
		),
	);
	await page.waitForTimeout(300);
	expect(pageviews()).toHaveLength(1);
	await page.evaluate(() =>
		window.dispatchEvent(
			new PageTransitionEvent("pageshow", { persisted: true }),
		),
	);
	await s.waitFor((e) => e.type === "pageview", 2);
});

test("calls made before the script loads are replayed in order", async ({
	page,
}) => {
	await page.addInitScript(() => {
		window.__order = [];
		const real = Navigator.prototype.sendBeacon;
		Navigator.prototype.sendBeacon = function (url, body) {
			window.__order.push(JSON.parse(body).name ?? JSON.parse(body).type);
			return real.call(this, url, body);
		};
	});
	await page.goto(`${s.pages}/queue`);
	await s.waitFor((e) => e.name === "early_three");
	expect(await page.evaluate(() => window.__order)).toEqual([
		"pageview",
		"early_one",
		"early_two",
		"pageview",
		"early_three",
	]);
	expect(s.events().find((e) => e.name === "early_one").properties).toEqual({
		n: 1,
	});
});

test("a reset queued before the script loads marks the first page view of a page loaded after sign-out (#79)", async ({
	page,
}) => {
	await page.goto(`${s.pages}/signed-out`);
	await s.waitFor((e) => e.name === "after_sign_out");
	const seen = s.events().map((e) => [e.type, e.name, e.reset]);
	expect(seen).toEqual([
		["pageview", undefined, true],
		["event", "after_sign_out", undefined],
	]);
});

test("a page that calls identify with a proof from its backend sends the type identify with the user id and the proof, and nothing of the page (#83)", async ({
	page,
}) => {
	await page.goto(`${s.pages}/signed-in`);
	await s.waitFor((e) => e.type === "pageview");
	await page.evaluate(
		([user, proof]) => window.folkstats("identify", user, proof),
		[identifyCase.user, identifyCase.proof],
	);
	await s.waitFor((e) => e.type === "identify");
	const identifies = s.events().filter((e) => e.type === "identify");
	expect(identifies).toEqual([
		{
			site: "mm_e2e_site",
			type: "identify",
			user_id: identifyCase.user,
			proof: identifyCase.proof,
		},
	]);
	expect(identifyCase.proof).toMatch(/^v1\.\d+\.[A-Za-z0-9_-]{43}$/);
});

test("in manual mode an identify waits for the page's own page view, and goes out once after it (review of #83)", async ({
	page,
}) => {
	await page.goto(`${s.pages}/signed-in-manual`);
	await page.evaluate(
		([user, proof]) => {
			window.folkstats("identify", user, proof);
			window.folkstats("track", "before_page_view");
		},
		[identifyCase.user, identifyCase.proof],
	);
	await s.waitFor((e) => e.name === "before_page_view");
	expect(s.events().map((e) => e.type)).toEqual(["event"]);
	await page.evaluate(() => window.folkstats("page"));
	await s.waitFor((e) => e.type === "identify");
	expect(s.events().map((e) => e.type)).toEqual([
		"event",
		"pageview",
		"identify",
	]);
});

test("a script tag with no data-site does nothing at all", async ({ page }) => {
	const errors = [];
	page.on("pageerror", (e) => errors.push(String(e)));
	await page.goto(`${s.pages}/no-site`);
	await page.evaluate(() => history.pushState(null, "", "/no-site/x"));
	await page.waitForTimeout(500);
	expect(s.events()).toEqual([]);
	expect(
		await page.evaluate(() => [
			typeof window.folkstats,
			typeof window.moltedMetrics,
		]),
	).toEqual(["undefined", "undefined"]);
	expect(errors).toEqual([]);
});

test("a page address with a query, a fragment and click ids reaches the collector with only what is allowed", async ({
	page,
}) => {
	const secret = "SECRET9f3a";
	await page.goto(
		`${s.pages}/clean?token=${secret}&plan=pro&utm_source=news&gclid=${secret}&FBCLID=${secret}&other=${secret}#frag${secret}`,
	);
	const [view] = await s.waitFor((e) => e.type === "pageview");
	const url = new URL(view.url);
	expect(url.origin + url.pathname).toBe(`${s.pages}/clean`);
	expect(Object.fromEntries(url.searchParams)).toEqual({
		plan: "pro",
		utm_source: "news",
	});
	expect(url.hash).toBe("");
	expect(view.click_id).toBe(true);
	// A client-side move carries the cleaned page on as the referrer.
	await page.evaluate(() => history.pushState(null, "", "/clean/next?x=1"));
	const [next] = await s.waitFor((e) => e.url.endsWith("/clean/next"));
	expect(new URL(next.referrer).searchParams.get("plan")).toBe("pro");
	await page.waitForTimeout(200);
	for (const r of s.received) {
		expect(r.text).not.toContain(secret);
		expect(r.path).not.toContain(secret);
	}
});

test("on an excluded path the script makes no request, also after a route change into it, and sends again after one out", async ({
	page,
}) => {
	// Loaded straight onto an excluded path.
	await page.goto(`${s.pages}/private/page`);
	await page.evaluate(() => {
		window.folkstats.track("on_excluded");
		window.folkstats.page();
	});
	await page.waitForTimeout(500);
	expect(s.received).toEqual([]);
	// Out of it, and the page view carries no referrer from the excluded page.
	await page.evaluate(() => history.pushState(null, "", "/open"));
	const [out] = await s.waitFor((e) => e.type === "pageview");
	expect(out.url).toBe(`${s.pages}/open`);
	expect(out).not.toHaveProperty("referrer");
	// Into it, by pushState, and by the back button, with track and page.
	for (const path of ["/private/a/b?x=1", "/thanks", "/%70rivate/c"]) {
		await page.evaluate((to) => {
			history.pushState(null, "", to);
			window.folkstats.track("inside");
			window.folkstats.page();
		}, path);
	}
	await page.evaluate(() => history.back());
	await page.waitForTimeout(500);
	expect(s.events().map((e) => e.url)).toEqual([`${s.pages}/open`]);
	// Out again, and the script is sending again.
	await page.evaluate(() => {
		history.pushState(null, "", "/open/more");
		window.folkstats.track("outside");
	});
	await s.waitFor((e) => e.name === "outside");
	expect(s.events().map((e) => e.name ?? e.url)).toEqual([
		`${s.pages}/open`,
		`${s.pages}/open/more`,
		"outside",
	]);
	for (const r of s.received) expect(r.text).not.toMatch(/private|thanks/);
});

// Hostile pages. Each one is a way a page can be that the script must not
// break on. A thrown error would reach `pageerror` or `window.onerror`.
const hostile = {
	"no fetch and no sendBeacon": () => {
		delete window.fetch;
		Object.defineProperty(Navigator.prototype, "sendBeacon", {
			value: undefined,
		});
	},
	"a sendBeacon that throws": () => {
		Navigator.prototype.sendBeacon = () => {
			throw new Error("beacon");
		};
	},
	"a sendBeacon that refuses and a fetch that throws": () => {
		Navigator.prototype.sendBeacon = () => false;
		window.fetch = () => {
			throw new Error("fetch");
		};
	},
	"history methods that cannot be replaced": () => {
		for (const name of ["pushState", "replaceState"]) {
			Object.defineProperty(history, name, {
				value: history[name],
				writable: false,
				configurable: false,
			});
		}
	},
	"a window with its listeners disabled": () => {
		window.addEventListener = () => {
			throw new Error("listener");
		};
	},
};

for (const [label, setup] of Object.entries(hostile)) {
	test(`throws nothing into the page with ${label}`, async ({ page }) => {
		const errors = [];
		page.on("pageerror", (e) => errors.push(String(e)));
		await page.addInitScript(() => {
			window.__onerror = [];
			window.addEventListener("error", (e) =>
				window.__onerror.push(String(e.message)),
			);
		});
		await page.addInitScript(setup);
		await page.goto(`${s.pages}/auto`);
		await page.evaluate(() => {
			try {
				history.pushState(null, "", "/auto/x");
			} catch {}
			const m = window.folkstats;
			for (const name of [
				"track",
				"page",
				"reset",
				"identify",
				"ids",
				"consent",
			]) {
				m?.[name]?.("x", { a: 1 });
			}
		});
		await page.waitForTimeout(300);
		expect(errors).toEqual([]);
		expect(await page.evaluate(() => window.__onerror)).toEqual([]);
	});
}

test("throws nothing into the page when the endpoint is blocked", async ({
	page,
}) => {
	const errors = [];
	page.on("pageerror", (e) => errors.push(String(e)));
	// The browser refuses every request to the collector.
	await page.route(`${s.collector}/**`, (route) => route.abort());
	await page.goto(`${s.pages}/auto`);
	await page.evaluate(() => window.folkstats.track("blocked"));
	await page.waitForTimeout(500);
	expect(errors).toEqual([]);
	expect(s.events()).toEqual([]);
});

test("throws nothing into the page when the window is frozen, and still sends the page view", async ({
	page,
}) => {
	const errors = [];
	page.on("pageerror", (e) => errors.push(String(e)));
	await page.addInitScript(() => {
		try {
			Object.freeze(window);
		} catch {}
	});
	await page.goto(`${s.pages}/auto`);
	await s.waitFor((e) => e.type === "pageview");
	expect(errors).toEqual([]);
});

test("throws nothing into the page when document.currentScript is missing", async ({
	page,
}) => {
	const errors = [];
	page.on("pageerror", (e) => errors.push(String(e)));
	// A module script has no currentScript. The tag is an ordinary page's
	// only way to get one here.
	s.route(
		"/module",
		shell(
			`<script type="module" src="${s.pages}/script.js" data-site="mm_e2e_site" data-endpoint="${s.endpoint}"></script>`,
		),
	);
	await page.goto(`${s.pages}/module`);
	await page.waitForTimeout(500);
	expect(errors).toEqual([]);
	expect(s.events()).toEqual([]);
});

// Consent (#93). With `data-require-consent` on its tag the script sends
// nothing until the page calls `consent(true)`, and it never remembers the
// decision. A browser that sends Global Privacy Control is a refusal unless
// the tag says `data-respect-gpc="false"`.
//
// A test that expects silence cannot wait for something to happen, so it
// waits a fixed 500 ms, ten times the collector's delay, and then looks. It
// looks in two places: every request the browser asked for to the collector,
// which sees a beacon even when the collector never counts it, and what the
// collector read, counted or abandoned. A test with consent shows that the
// first of the two sees a beacon at all.

/** Every request the browser asked for to the collector, from this context. */
function watchEndpoint(context) {
	const asked = [];
	context.on("request", (request) => {
		if (request.url().startsWith(s.collector)) asked.push(request.url());
	});
	return asked;
}

const SILENCE_MS = 500;

/** Nothing reached the collector, and the browser asked for nothing there. */
async function expectSilence(page, asked) {
	await page.waitForTimeout(SILENCE_MS);
	expect(asked).toEqual([]);
	expect(s.received).toEqual([]);
	expect(s.abandoned).toEqual([]);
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

test("with consent required and not given, a full visit makes no request to the event endpoint and leaves storage empty (#93)", async ({
	page,
	context,
}) => {
	const asked = watchEndpoint(context);
	s.route(
		"/consent/wait",
		shell(`${s.tag("data-require-consent")}<p id="ready">ok</p>`),
	);
	await page.goto(`${s.pages}/consent/wait`);
	await page.evaluate(
		([user, proof]) => {
			const m = window.folkstats;
			m.track("before_consent", { a: 1 });
			m.identify(user, proof);
			history.pushState(null, "", "/consent/wait/next");
			m.page();
			m.track("still_waiting");
			m.consent(false);
			m.track("refused");
		},
		[identifyCase.user, identifyCase.proof],
	);
	await expectSilence(page, asked);
	expect(await storage(page, context)).toEqual(EMPTY);
});

test("after consent(true) the held page view and the next event are sent with consent true, and after consent(false) nothing is (#93)", async ({
	page,
	context,
}) => {
	const asked = watchEndpoint(context);
	s.route(
		"/consent/give",
		shell(`${s.tag("data-require-consent")}<p id="ready">ok</p>`),
	);
	await page.goto(`${s.pages}/consent/give`);
	await page.evaluate(() => window.folkstats.track("dropped_before"));
	await page.evaluate(() => window.folkstats.consent(true));
	await s.waitFor((e) => e.type === "pageview");
	await page.evaluate(() => window.folkstats.track("after_consent"));
	await s.waitFor((e) => e.name === "after_consent");
	expect(s.events().map((e) => [e.type, e.name, e.consent])).toEqual([
		["pageview", undefined, true],
		["event", "after_consent", true],
	]);
	// The browser's own record saw both beacons, so the silence tests can see.
	expect(asked).toHaveLength(2);
	s.clear();
	asked.length = 0;
	await page.evaluate(() => {
		window.moltedMetrics.consent(false);
		window.folkstats.track("after_refusal");
		history.pushState(null, "", "/consent/give/next");
	});
	await expectSilence(page, asked);
	expect(await storage(page, context)).toEqual(EMPTY);
});

test("the script does not remember consent, so a reload sends nothing until consent is called again (#93)", async ({
	page,
	context,
}) => {
	const asked = watchEndpoint(context);
	s.route(
		"/consent/reload",
		shell(`${s.tag("data-require-consent")}<p id="ready">ok</p>`),
	);
	await page.goto(`${s.pages}/consent/reload`);
	await page.evaluate(() => window.folkstats.consent(true));
	await s.waitFor((e) => e.type === "pageview");
	s.clear();
	asked.length = 0;
	await page.reload();
	await page.evaluate(() => window.folkstats.track("after_reload"));
	await expectSilence(page, asked);
	expect(await storage(page, context)).toEqual(EMPTY);
	await page.evaluate(() => window.folkstats.consent(true));
	await s.waitFor((e) => e.type === "pageview");
	expect(s.events().map((e) => [e.type, e.consent])).toEqual([
		["pageview", true],
	]);
});

test("a consent call queued before the script loads is applied before the first page view (#93)", async ({
	page,
}) => {
	s.route(
		"/consent/queued",
		shell(
			`<script>
window.folkstats = window.folkstats || function () { (folkstats.q = folkstats.q || []).push(arguments); };
folkstats("consent", true);
folkstats("track", "queued_event");
</script>${s.tag("data-require-consent")}`,
		),
	);
	await page.goto(`${s.pages}/consent/queued`);
	await s.waitFor((e) => e.name === "queued_event");
	expect(s.events().map((e) => [e.type, e.name, e.consent])).toEqual([
		["pageview", undefined, true],
		["event", "queued_event", true],
	]);
});

test("a browser that sends Global Privacy Control is a refusal, even after consent(true), and with or without the consent attribute (#93)", async ({
	page,
	context,
}) => {
	const asked = watchEndpoint(context);
	await gpc(page, true);
	s.route("/gpc/plain", shell(`${s.tag()}<p id="ready">ok</p>`));
	s.route(
		"/gpc/wait",
		shell(`${s.tag("data-require-consent")}<p id="ready">ok</p>`),
	);
	for (const path of ["/gpc/plain", "/gpc/wait"]) {
		await page.goto(`${s.pages}${path}`);
		expect(await page.evaluate(() => navigator.globalPrivacyControl)).toBe(
			true,
		);
		await page.evaluate(() => {
			window.folkstats.consent(true);
			window.folkstats.track("with_gpc");
		});
		await expectSilence(page, asked);
	}
	expect(await storage(page, context)).toEqual(EMPTY);
});

test("Global Privacy Control turned off in the browser, or ignored by the tag with data-respect-gpc false, lets the script send (#93)", async ({
	browser,
}) => {
	s.route("/gpc/off", shell(`${s.tag()}<p id="ready">ok</p>`));
	s.route(
		"/gpc/ignored",
		shell(`${s.tag('data-respect-gpc="false"')}<p id="ready">ok</p>`),
	);
	for (const [value, path] of [
		[false, "/gpc/off"],
		[true, "/gpc/ignored"],
	]) {
		const context = await browser.newContext();
		const page = await context.newPage();
		await gpc(page, value);
		await page.goto(`${s.pages}${path}`);
		await page.evaluate(() => window.folkstats.track("sent"));
		await s.waitFor((e) => e.name === "sent");
		expect(
			s.events().map((e) => [e.type, e.name, e.url.endsWith(path)]),
			path,
		).toEqual([
			["pageview", undefined, true],
			["event", "sent", true],
		]);
		await context.close();
		s.clear();
	}
});
