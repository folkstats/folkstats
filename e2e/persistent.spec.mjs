// The test collector stays inside Chromium. The real collector is exercised
// separately in the timeline flow and the server's controlled-clock fixture.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test } from "./fixtures.mjs";

const source = (name) =>
	readFileSync(
		new URL(`../packages/web/dist/${name}.js`, import.meta.url),
		"utf8",
	);
async function visit(
	page,
	{
		wait = true,
		manual = false,
		opt = true,
		falseTag = false,
		noNonce = false,
		http = false,
		cross = false,
		gpc = false,
		module = false,
		delay,
		delayClear,
		queued = false,
	} = {},
) {
	const site = "mm_" + randomUUID().replaceAll("-", "");
	const cookie = "__Host-mm_" + site;
	const origin = http ? "http://localhost" : "https://localhost";
	const endpoint = cross
		? "https://127.0.0.1/api/event"
		: origin + "/api/event";
	const events = [];
	const count = async () =>
		(await page.context().cookies()).filter((c) => c.name === cookie).length;
	if (noNonce)
		await page.addInitScript(() =>
			Object.defineProperty(crypto, "randomUUID", { value: undefined }),
		);
	if (gpc)
		await page.addInitScript(() =>
			Object.defineProperty(navigator, "globalPrivacyControl", { value: true }),
		);
	await page.route(
		/^(https?:\/\/localhost|https:\/\/127\.0\.0\.1)\//,
		async (route) => {
			const req = route.request();
			const url = new URL(req.url());
			if (url.pathname === "/") {
				const code = module
					? `<script type="module">import * as api from "/tracker.js";window.folkstats=api;api.init(${JSON.stringify({ site, endpoint, manual, persistent: opt, requireConsent: wait })})</script>`
					: `<script src="/tracker.js" data-site="${site}" data-endpoint="${endpoint}" ${falseTag ? 'data-persistent="false"' : opt ? "data-persistent" : ""} ${manual ? "data-manual" : ""} ${wait ? "data-require-consent" : ""}></script>`;
				return route.fulfill({
					contentType: "text/html",
					body:
						(queued
							? '<script>window.folkstats=function(){};window.folkstats.q=[["consent",true]]</script>'
							: "") + code,
				});
			}
			if (url.pathname === "/tracker.js")
				return route.fulfill({
					contentType: "text/javascript",
					body: source(module ? "browser" : "script"),
				});
			if (url.pathname !== "/api/event") return route.fulfill({ status: 404 });
			const sent =
				(await req.allHeaders()).cookie?.includes(cookie + "=") ?? false;
			if (req.method() === "GET") {
				events.push({ type: "ids", sent, query: url.search });
				return route.fulfill({
					json: {
						ids: {
							visitor_id: randomUUID().replaceAll("-", ""),
							session_id: randomUUID(),
						},
					},
				});
			}
			const input = req.postDataJSON();
			events.push({ ...input, sent });
			const headers = {};
			if (input.persistence) {
				const clear = input.consent === false;
				if (!clear && delay) await delay;
				if (clear && delayClear) await delayClear;
				if (!sent || clear)
					headers["set-cookie"] =
						`${cookie}=${clear ? "" : randomUUID()}; Max-Age=${clear ? 0 : 8640000}; Secure; HttpOnly; SameSite=Lax; Path=/`;
			}
			return route.fulfill({ status: 204, headers });
		},
	);
	await page.goto(origin);
	return { events, count };
}
const consent = (page, yes) =>
	page.evaluate((value) => window.folkstats.consent(value), yes);
const track = (page) => page.evaluate(() => window.folkstats.track("signup"));

for (const module of [false, true])
	test(`#99 ${module ? "module" : "script"} waits for consent, carries one page nonce and clears on withdrawal`, async ({
		page,
	}) => {
		const { events, count } = await visit(page, { module });
		await track(page);
		expect(events).toHaveLength(0);
		expect(await count()).toBe(0);
		await consent(page, true);
		await expect.poll(() => events.length).toBe(1);
		expect(events[0].persistence).toMatch(/^[a-f0-9-]{36}$/);
		await expect.poll(count).toBe(1);
		expect(await page.evaluate(() => document.cookie)).toBe("");
		await track(page);
		await expect.poll(() => events.length).toBe(2);
		expect(events[1]).toMatchObject({
			type: "event",
			persistence: events[0].persistence,
			consent: true,
			sent: true,
		});
		await page.evaluate(() => window.folkstats.ids().then(Boolean));
		expect(events[2].sent).toBe(true);
		expect(events[2].query).not.toContain(events[0].persistence);
		await consent(page, false);
		await expect.poll(count).toBe(0);
		expect(events[3]).toMatchObject({
			type: "consent",
			consent: false,
			persistence: events[0].persistence,
		});
		await track(page);
		expect(await page.evaluate(() => window.folkstats.ids())).toBeNull();
		expect(events).toHaveLength(4);
		await consent(page, true);
		await track(page);
		await expect.poll(count).toBe(1);
		expect(events[4].reset).toBe(true);
		expect(events.at(-1).persistence).not.toBe(events[0].persistence);
	});

test("#99 consent upgrades an existing page and reset rotates the nonce", async ({
	page,
}) => {
	const { events } = await visit(page, { wait: false });
	await expect.poll(() => events.length).toBe(1);
	const first = events[0].persistence;
	expect(first).toBeTruthy();
	await consent(page, true);
	await expect.poll(() => events.length).toBe(2);
	expect(events[1]).toMatchObject({
		type: "consent",
		consent: true,
		persistence: first,
	});
	await page.evaluate(() => window.folkstats.reset());
	await track(page);
	await expect.poll(() => events.at(-1)?.type).toBe("event");
	expect(events.at(-1).persistence).not.toBe(first);
	expect(events.at(-1).reset).toBe(true);
	await consent(page, false);
	await track(page);
	await page.waitForTimeout(100);
	expect(events.at(-1)).toMatchObject({ type: "consent", consent: false });
});
for (const restriction of [
	"http",
	"cross",
	"gpc",
	"default",
	"falseTag",
	"noNonce",
])
	test(`#99 ${restriction} does not opt in`, async ({ page }) => {
		const { events, count } = await visit(page, {
			[restriction]: true,
			opt: restriction !== "default",
		});
		await consent(page, true);
		if (restriction !== "gpc") await expect.poll(() => events.length).toBe(1);
		await consent(page, false);
		await page.waitForTimeout(100);
		expect(events).toHaveLength(restriction === "gpc" ? 0 : 1);
		expect(events.some((e) => e.persistence)).toBe(false);
		expect(await count()).toBe(0);
	});

test("#99 a late page response cannot restore a revoked cookie", async ({
	page,
}) => {
	let release;
	const delay = new Promise((resolve) => {
		release = resolve;
	});
	const { events, count } = await visit(page, { delay });
	await consent(page, true);
	await expect.poll(() => events.length).toBe(1);
	await consent(page, false);
	try {
		await expect.poll(() => events.length, { timeout: 1500 }).toBe(2);
	} finally {
		release();
	}
	await page.waitForTimeout(150);
	expect(await count()).toBe(0);
});
test("#99 queued consent applies to the held page only once", async ({
	page,
}) => {
	const { events, count } = await visit(page, { queued: true });
	await expect.poll(count).toBe(1);
	await page.waitForTimeout(100);
	expect(events.map((e) => e.type)).toEqual(["pageview"]);
});
test("#99 a reset waits for deletion even when followed immediately by an event", async ({
	page,
}) => {
	let release;
	const delayClear = new Promise((resolve) => {
		release = resolve;
	});
	const { events, count } = await visit(page, { delayClear });
	await consent(page, true);
	await expect.poll(count).toBe(1);
	await page.evaluate(() => {
		window.folkstats.reset();
		window.folkstats.track("after");
	});
	await expect.poll(() => events.length).toBeGreaterThan(1);
	await page.waitForTimeout(100);
	release();
	await expect.poll(() => events.length).toBe(3);
	expect(events[2].sent).toBe(false);
});
test("#99 GPC on return and an explicit refusal never restart collection", async ({
	page,
}) => {
	const { events, count } = await visit(page);
	await consent(page, true);
	await expect.poll(count).toBe(1);
	await page.addInitScript(() =>
		Object.defineProperty(navigator, "globalPrivacyControl", { value: true }),
	);
	await page.reload();
	await consent(page, true);
	await track(page);
	await page.waitForTimeout(100);
	expect(events).toHaveLength(1);
});
test("#99 an identify held before withdrawal must not be sent on regrant", async ({
	page,
}) => {
	const { events, count } = await visit(page);
	await page.evaluate(() => window.folkstats.identify("fixture", "unverified"));
	await consent(page, false);
	await consent(page, true);
	await expect.poll(count).toBe(1);
	await page.waitForTimeout(100);
	expect(events.map((e) => e.type)).toEqual(["consent", "pageview"]);
});
test("#99 reset before consent does not reach the endpoint", async ({
	page,
}) => {
	const { events } = await visit(page);
	await page.evaluate(() => window.folkstats.reset());
	await page.waitForTimeout(100);
	expect(events).toHaveLength(0);
});
test("#99 returning from cache with GPC suppresses a previously granted tracker", async ({
	page,
}) => {
	const { events, count } = await visit(page);
	await consent(page, true);
	await expect.poll(count).toBe(1);
	await page.evaluate(() => {
		Object.defineProperty(navigator, "globalPrivacyControl", { value: true });
		window.dispatchEvent(
			new PageTransitionEvent("pageshow", { persisted: true }),
		);
		window.folkstats.consent(true);
		window.folkstats.track("declined");
	});
	await page.waitForTimeout(100);
	expect(events.map((e) => e.type)).toEqual(["pageview"]);
});
test("#99 identify follows the cookie-setting response and shares its page nonce", async ({
	page,
}) => {
	const { events } = await visit(page);
	await page.evaluate(() => {
		window.folkstats.identify("fixture", "unverified");
		window.folkstats.consent(true);
	});
	await expect.poll(() => events.length).toBe(2);
	expect(events[1]).toMatchObject({
		type: "identify",
		sent: true,
		persistence: events[0].persistence,
		consent: true,
	});
});
for (const manual of [true, false])
	test(`#99 restoring ${manual ? "manual" : "automatic"} mode cannot return cached IDs before renewal`, async ({
		page,
	}) => {
		const { events } = await visit(page, { manual, module: manual });
		await consent(page, true);
		if (manual) await page.evaluate(() => window.folkstats.page());
		const ids = () => page.evaluate(() => window.folkstats.ids().then(Boolean));
		expect(await ids()).toBe(true);
		await page.evaluate(() =>
			window.dispatchEvent(
				new PageTransitionEvent("pageshow", { persisted: true }),
			),
		);
		expect(await ids()).toBe(false);
		await track(page);
		await page.waitForTimeout(100);
		expect(events.map((e) => e.type)).toEqual(["pageview", "ids"]);
		await consent(page, true);
		if (manual) await page.evaluate(() => window.folkstats.page());
		expect(await ids()).toBe(true);
		expect(events.map((e) => e.type)).toEqual([
			"pageview",
			"ids",
			"pageview",
			"ids",
		]);
	});
