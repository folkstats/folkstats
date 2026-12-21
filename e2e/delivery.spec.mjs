// Delivery in a real browser, with no compose stack. An event fired just
// before the page navigates, submits or closes is the one a plain request
// loses, so each case here fires one at exactly that moment, against a
// collector that works on each request for two seconds and counts it only
// when it can still answer at the end. A request the browser abandoned when
// the page went away is read and then lost, as a slow server's work is.
// "Arrives" means the exchange completed. Run with `pnpm test:e2e`, or alone with
// `pnpm test:e2e e2e/delivery.spec.mjs`. It needs a Chromium and the built
// script. Firefox and WebKit are not run.
// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: this test does not run under turbo

import { expect, test } from "./fixtures.mjs";
import { shell, startServers } from "./lib.mjs";

let s;

test.beforeAll(async () => {
	s = await startServers({ delayMs: 2000 });
	const tag = s.tag("data-manual");
	s.route(
		"/same",
		shell(
			`${tag}<a id="go" href="/landing">to the same site</a>
<script>document.getElementById("go").addEventListener("click", () => folkstats.track("same_link", { plan: "pro" }));</script>`,
		),
	);
	s.route(
		"/other",
		shell(
			`${tag}<a id="go" href="${s.elsewhere}/">to another site</a>
<script>document.getElementById("go").addEventListener("click", () => folkstats.track("other_link"));</script>`,
		),
	);
	s.route(
		"/form",
		shell(
			`${tag}<form id="f" action="/landing" method="get"><input name="a" value="1"><button id="go">send</button></form>
<script>document.getElementById("f").addEventListener("submit", () => folkstats.track("form_submit"));</script>`,
		),
	);
	s.route(
		"/hide",
		shell(
			`${tag}<script>document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") folkstats.track("hidden"); });</script>`,
		),
	);
	s.route("/cap", shell(`${tag}<p id="ready">ready</p>`));
});

test.afterAll(async () => {
	await s?.close();
});

test.afterEach(() => {
	// No request needed a preflight, and every body went as text/plain.
	expect(s.received.filter((r) => r.method !== "POST")).toEqual([]);
	for (const r of s.received) {
		expect(r.contentType).toMatch(/^text\/plain/);
		expect(r.cookie).toBe("");
	}
	s.clear();
});

const named = (name) => (event) => event.name === name;

test("an event in a click handler on a link to the same site arrives", async ({
	page,
}) => {
	await page.goto(`${s.pages}/same`);
	await page.click("#go");
	await page.waitForURL("**/landing");
	const [event] = await s.waitFor(named("same_link"));
	expect(event.properties).toEqual({ plan: "pro" });
});

test("an event in a click handler on a link to another origin arrives", async ({
	page,
}) => {
	await page.goto(`${s.pages}/other`);
	await page.click("#go");
	await expect(page.locator("#elsewhere")).toBeVisible();
	await s.waitFor(named("other_link"));
});

test("an event in a form's submit handler arrives", async ({ page }) => {
	await page.goto(`${s.pages}/form`);
	await page.click("#go");
	await page.waitForURL("**/landing?a=1");
	await s.waitFor(named("form_submit"));
});

test("an event fired as the page is hidden and then closed arrives", async ({
	page,
}) => {
	await page.goto(`${s.pages}/hide`);
	// Simulated hiding. A headless Chromium has no tab switcher, so the test
	// sets the state and dispatches the event the browser would.
	await page.evaluate(() => {
		Object.defineProperty(document, "visibilityState", {
			value: "hidden",
			configurable: true,
		});
		document.dispatchEvent(new Event("visibilitychange"));
	});
	await page.close();
	await s.waitFor(named("hidden"));
});

test("an event with a body at the payload cap arrives, and one byte more is not sent", async ({
	page,
}) => {
	await page.goto(`${s.pages}/cap`);
	// The body with no filler, built the way the script builds it.
	const base = await page.evaluate(() => {
		const props = {};
		for (let i = 0; i < 15; i++) props[`k${i}`] = "x".repeat(500);
		props.last = "";
		const probe = JSON.stringify({
			site: "mm_e2e_site",
			type: "event",
			name: "at_cap",
			url: `${location.origin}${location.pathname}`,
			properties: props,
		});
		return new TextEncoder().encode(probe).length;
	});
	expect(base).toBeLessThan(8192);
	await page.evaluate((filler) => {
		const props = {};
		for (let i = 0; i < 15; i++) props[`k${i}`] = "x".repeat(500);
		props.last = "y".repeat(filler);
		folkstats.track("at_cap", props);
		props.last = "y".repeat(filler + 1);
		folkstats.track("over_cap", props);
	}, 8192 - base);
	const [event] = await s.waitFor(named("at_cap"));
	const record = s.received.find((r) => r.text.includes('"at_cap"'));
	expect(record.bytes).toBe(8192);
	expect(event.properties.last.length).toBe(8192 - base);
	// Give the over-cap one the time it would need, then look.
	await page.waitForTimeout(500);
	expect(s.events().filter(named("over_cap"))).toEqual([]);
});
