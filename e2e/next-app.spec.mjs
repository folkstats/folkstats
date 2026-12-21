// The npm module and the React component in a real Next.js app (#86), with
// no compose stack. The example app in packages/web/example is built and
// started on loopback, with the first-party proxy recipe's rewrites pointed at
// the loopback collector of lib.mjs, which stands in for the metrics server
// and serves the built script. Run with `pnpm test:e2e e2e/next-app.spec.mjs`.
//
// Next.js reads rewrites when it builds, so the app is built here, after the
// collector has its port. The build takes a minute or more.

import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { fakeStore } from "../apps/server/dist/test-helpers.js";
import { createVisitorResolver } from "../apps/server/dist/visitors.js";
import { runBench } from "./bot-bench.mjs";
import { expect, test } from "./fixtures.mjs";
import { startServers } from "./lib.mjs";
import { finished, freePort, next, nextBin, waitForApp } from "./next.mjs";

const example = fileURLToPath(
	new URL("../packages/web/example/", import.meta.url),
);
let s;
let app;
let site;
let destination;

test.beforeAll(async () => {
	test.setTimeout(600_000);
	s = await startServers({ delayMs: 50 });
	rmSync(new URL(".next/", `file://${example}`), {
		recursive: true,
		force: true,
	});
	destination = `${s.collector}/shop`;
	await finished(
		next(example, ["build"], {
			MM_EXAMPLE_METRICS_URL: s.collector,
			NEXT_PUBLIC_EXAMPLE_SHOP: destination,
		}),
	);
	const port = await freePort();
	site = `http://127.0.0.1:${port}`;
	app = next(example, ["start", "-H", "127.0.0.1", "-p", String(port)], {
		MM_EXAMPLE_METRICS_URL: s.collector,
		MM_EXAMPLE_ORIGIN: site,
		MM_EXAMPLE_INGEST_KEY: randomBytes(32).toString("hex"),
	});
	await waitForApp(site, app);
});

test.afterAll(async () => {
	app?.child.kill("SIGTERM");
	await s?.close();
});

test.afterEach(() => {
	s.clear();
});

const views = () =>
	s
		.events()
		.filter((e) => e.type === "pageview")
		.map((e) => [new URL(e.url).pathname + new URL(e.url).search, e.referrer]);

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

/**
 * Sends one more event after a flow, by the button of the example's layout,
 * and waits for it. A page view sent late, such as a duplicate, would have
 * left before it, so the list read after this is complete. No fixed sleep.
 */
async function settle(page) {
	await page.click("#marker");
	await s.waitFor((e) => e.name === "marker");
}

/** Every event in the order it arrived, the marker last. */
const arrived = () =>
	s
		.events()
		.map((e) =>
			e.type === "pageview"
				? ["pageview", new URL(e.url).pathname]
				: [e.type, e.name],
		);

test("the component sends a page view on load and on a change of the path, and none on a change of only the search parameters", async ({
	page,
}) => {
	await page.goto(`${site}/`);
	await s.waitFor((e) => e.type === "pageview");
	await page.click("#to-pricing");
	await page.waitForSelector("#pricing");
	await s.waitFor((e) => e.type === "pageview", 2);
	await page.click("#to-plan");
	await page.waitForURL(/\?plan=pro$/);
	await page.click("#to-home");
	await page.waitForSelector("#home");
	await s.waitFor((e) => e.type === "pageview", 3);
	// The back button goes to /pricing?plan=pro, a new path, so one page view.
	// `plan` is not an allowed parameter, so it does not leave the page.
	await page.goBack();
	await page.waitForSelector("#pricing");
	await s.waitFor((e) => e.type === "pageview", 4);
	await settle(page);
	expect(arrived()).toEqual([
		["pageview", "/"],
		["pageview", "/pricing"],
		["pageview", "/"],
		["pageview", "/pricing"],
		["event", "marker"],
	]);
	// Each went through the site's own origin and the rewrite.
	expect(views()).toEqual([
		["/", undefined],
		["/pricing", `${site}/`],
		["/", `${site}/pricing`],
		["/pricing", `${site}/`],
	]);
	for (const r of s.received) expect(r.forwardedHost).toBe(new URL(site).host);
});

test("the component and proxy send nothing on an excluded path, and the next page has no referrer", async ({
	page,
}) => {
	await page.setExtraHTTPHeaders(front);
	await page.goto(`${site}/`);
	await s.waitFor((e) => e.type === "pageview");
	await page.click("#to-private");
	await page.waitForSelector("#private");
	await page.click("#to-home");
	await page.waitForSelector("#home");
	await s.waitFor((e) => e.type === "pageview", 2);
	await settle(page);
	expect(arrived()).toEqual([
		["pageview", "/"],
		["pageview", "/"],
		["event", "marker"],
	]);
	expect(views()).toEqual([
		["/", undefined],
		["/", undefined],
	]);
	for (const r of s.received) expect(r.text).not.toContain("private");
	expect(s.reports.length).toBeGreaterThan(0);
	for (const { body } of s.reports)
		expect(JSON.stringify(body)).not.toContain("private");
});

test("a full visit through the module leaves cookies, local storage, session storage and IndexedDB empty", async ({
	page,
	context,
}) => {
	await page.goto(`${site}/`);
	await page.click("#to-pricing");
	await page.waitForSelector("#pricing");
	await page.click("#to-plan");
	await page.waitForURL(/\?plan=pro$/);
	await s.waitFor((e) => e.type === "pageview", 2);
	expect(await storage(page, context)).toEqual(EMPTY);
	for (const r of s.received) expect(r.cookie).toBe("");
});

test("with consent required and not given, the module sends nothing and leaves storage empty, and consent(true) from a plain import lets the held page view out", async ({
	page,
	context,
}) => {
	await page.setExtraHTTPHeaders(front);
	const asked = [];
	context.on("request", (request) => {
		if (new URL(request.url()).pathname === "/api/event") {
			asked.push(request.url());
		}
	});
	await page.goto(`${site}/consent`);
	await page.click("#track");
	await page.click("#to-next");
	await page.waitForSelector("#consent-next");
	await page.click("#track");
	await page.waitForTimeout(500);
	expect(asked).toEqual([]);
	expect(s.reports.map((r) => r.body.url)).toEqual([]);
	expect(s.received).toEqual([]);
	expect(await storage(page, context)).toEqual(EMPTY);

	await page.click("#give");
	await s.waitFor((e) => e.type === "pageview");
	await page.click("#track");
	await s.waitFor((e) => e.name === "clicked");
	expect(
		s.events().map((e) => [e.type, new URL(e.url).pathname, e.consent]),
	).toEqual([
		["pageview", "/consent/next", true],
		["event", "/consent/next", true],
	]);
	expect(s.reports.map((r) => r.body.url)).toEqual([]);
	expect(await storage(page, context)).toEqual(EMPTY);
});

test("the script tag loads through the rewrite and sends to the site's own origin", async ({
	page,
}) => {
	const posted = [];
	page.on("request", (request) => {
		if (request.method() === "POST") posted.push(request.url());
	});
	await page.goto(`${site}/tag`);
	await s.waitFor((e) => e.type === "pageview");
	expect(s.scripts).toHaveLength(1);
	expect(posted).toEqual([`${site}/api/event`]);
	expect(views()).toEqual([["/tag", undefined]]);
});

test("ids() of the script tag asks through the same rewrite, as a GET from the site's own origin with Sec-Fetch-Site same-origin and the site's host in X-Forwarded-Host (#54)", async ({
	page,
}) => {
	s.setIds({
		ids: {
			visitor_id: "00112233445566778899aabbccddeeff",
			session_id: "0b7c1c4e-8d0e-4f5c-9a3b-2c1d0e9f8a7b",
		},
	});
	await page.goto(`${site}/tag`);
	await s.waitFor((e) => e.type === "pageview");
	const given = await page.evaluate(() => window.folkstats.ids());
	expect(given?.ref).toBe(
		"mm1_00112233445566778899aabbccddeeff_0b7c1c4e-8d0e-4f5c-9a3b-2c1d0e9f8a7b",
	);
	// The metrics server answers a request with no Origin only when
	// Sec-Fetch-Site is absent or same-origin, so the rewrite must pass it on.
	// It also needs X-Forwarded-Host to be the host the browser asked for.
	expect(
		s.idsAsked.map((a) => [
			a.path,
			a.origin,
			a.fetchSite,
			a.cookie,
			a.forwardedHost,
		]),
	).toEqual([
		[
			"/api/event?site=mm_e2e_site",
			null,
			"same-origin",
			"",
			new URL(site).host,
		],
	]);
	// One the visitor wrote is replaced by the rewrite, not passed on.
	s.clear();
	const res = await fetch(`${site}/api/event?site=mm_e2e_site`, {
		headers: { "x-forwarded-host": "other.test" },
	});
	expect(res.status).toBe(200);
	expect(s.idsAsked.map((a) => a.forwardedHost)).toEqual([new URL(site).host]);
});

test("the rewrite adds no X-Forwarded-For, passes on one the visitor wrote, and passes the user agent and Sec-GPC on", async () => {
	const body = JSON.stringify({
		site: "mm_e2e_site",
		type: "pageview",
		url: `${site}/proxy-check`,
	});
	const post = (headers) =>
		fetch(`${site}/api/event`, {
			method: "POST",
			headers: { "content-type": "text/plain", ...headers },
			body,
		});
	expect((await post({ "user-agent": "mm-agent-one" })).status).toBe(202);
	expect(
		(
			await post({
				"user-agent": "mm-agent-two",
				"sec-gpc": "1",
				"x-forwarded-for": "203.0.113.9",
			})
		).status,
	).toBe(202);
	await s.waitFor((e) => e.url === `${site}/proxy-check`, 2);
	expect(s.received.map((r) => r.forwardedFor)).toEqual([null, "203.0.113.9"]);
	// The user agent and Global Privacy Control pass on as they came.
	expect(s.received.map((r) => [r.userAgent, r.gpc])).toEqual([
		["mm-agent-one", null],
		["mm-agent-two", "1"],
	]);
	// Next.js adds the host the visitor asked for, and nothing else of its own.
	expect(s.received.map((r) => r.forwardedHost)).toEqual([
		new URL(site).host,
		new URL(site).host,
	]);
});

// Simulate one trusted front proxy setting both headers to the same address.
const front = { "x-forwarded-for": "203.0.113.8", "x-real-ip": "203.0.113.8" };

test("the proxy reports the page without holding its response and the script and report count once (#251)", async ({
	page,
}) => {
	await page.setExtraHTTPHeaders(front);
	const url = `${site}/tag`;
	const answer = await page.goto(url);
	expect(answer.status()).toBe(200);
	await s.waitFor((e) => e.type === "pageview");
	await expect.poll(() => s.reports.length).toBe(1);
	const { body, response } = s.reports[0];
	expect(response.destroyed).toBe(false);
	expect(body).toMatchObject({
		site: "mm_e2e_site",
		url,
		address: front["x-real-ip"],
		user_agent: await page.evaluate(() => navigator.userAgent),
	});
	const [event] = s.events();
	const [wire] = s.received;
	const visitors = createVisitorResolver({ store: fakeStore() });
	const report = await visitors.identify({
		siteId: body.site,
		type: "pageview",
		origin: "request",
		client: { address: body.address, userAgent: body.user_agent },
		url: body.url,
		at: new Date(),
	});
	const browser = await visitors.identify({
		siteId: event.site,
		type: event.type,
		origin: "browser",
		socketAddress: wire.forwardedFor,
		headers: new Headers({ "user-agent": wire.userAgent }),
		url: event.url,
		at: new Date(),
	});
	expect(browser.session.id).toBe(report.session.id);
	expect(browser.duplicate).toBe(true);
	expect(browser.session.pageviews).toBe(1);
	expect(browser.replacesRequestAt).not.toBeNull();
});

test("the proxy skips public files, the API, link prefetches and HEAD (#251)", async ({
	page,
}) => {
	await page.setExtraHTTPHeaders(front);
	const prefetch = page.waitForResponse(
		(response) =>
			new URL(response.url()).pathname === "/pricing" &&
			response.request().headers()["next-router-prefetch"] === "1",
		{ timeout: 5000 },
	);
	await page.goto(site);
	expect((await prefetch).ok()).toBe(true);
	await s.waitFor((e) => e.type === "pageview");
	for (const [path, headers, method] of [
		["/sample.txt"],
		["/api/event?site=mm_e2e_site"],
		["/pricing", { "next-router-prefetch": "1" }],
		["/pricing", { purpose: "prefetch" }],
		["/pricing", { "sec-purpose": "prefetch" }],
		["/pricing", {}, "HEAD"],
		["/pricing?plan=pro"],
	]) {
		const res = await fetch(site + path, {
			headers: { "x-real-ip": front["x-real-ip"], ...headers },
			method,
		});
		expect(res.status, path).toBe(200);
		await res.arrayBuffer();
	}
	await expect
		.poll(() => s.reports.map((r) => r.body.url))
		.toEqual([`${site}/`, `${site}/pricing?plan=pro`]);
});

// Run before the matcher test loads Next server globals into the worker.
test("bot bench (#115)", async ({ page, browser }) => {
	// biome-ignore lint/suspicious/noUndeclaredEnvVars: this flow runs outside turbo
	const full = process.env.MM_BOT_BENCH === "full";
	const expected = {
		"HTTP sample": "missed",
		"steady HTTP crawl": "caught",
		"headless Chromium": "caught",
		"synthetic navigation": "clear",
		"synthetic refresh": "clear",
		...(full ? { "slow Chromium": "missed", "no flag replay": "missed" } : {}),
	};

	const rows = await runBench({ site, page, browser, collector: s, full });
	const recorded = rows.filter((r) => r.type === "recorded");
	expect(
		recorded.length,
		"At least one consented human session",
	).toBeGreaterThan(0);
	for (const row of recorded) expect(row.outcome, row.name).toBe("clear");
	expect(
		Object.fromEntries(
			rows.filter((r) => r.type !== "recorded").map((r) => [r.name, r.outcome]),
		),
	).toEqual(expected);
});

// The SDK also skips prefetches. Check that Next itself skips the proxy,
// even when removing a matcher would still leave the collector empty.
test("Next excludes assets, the API and prefetches before the proxy runs (#251)", async () => {
	const { config, proxy } = await import("../packages/web/example/proxy.ts");
	const { unstable_doesMiddlewareMatch: matches } = createRequire(nextBin)(
		"next/experimental/testing/server",
	);
	// Neither after() nor waitUntil() should be reached for these methods.
	for (const method of ["HEAD", "POST"]) {
		expect(proxy({ method }, {})).toBeUndefined();
	}
	for (const url of [
		"/private/area",
		"/consent",
		"/consent/next",
		"/_next/static/chunks/app.js",
		"/_next/image?url=test",
		"/sample.txt",
		"/script.js",
		"/favicon.ico",
		"/api/event",
	]) {
		expect(matches({ config, url }), url).toBe(false);
	}
	const url = "/pricing";
	expect(matches({ config, url })).toBe(true);
	for (const headers of [
		{ "sec-gpc": "1" },
		{ "next-router-prefetch": "1" },
		{ purpose: "prefetch" },
		{ "sec-purpose": "prefetch" },
	]) {
		expect(matches({ config, url, headers }), JSON.stringify(headers)).toBe(
			false,
		);
	}
});

for (const path of ["/private/area", "/consent/next"]) {
	test(`neither collector learns ${path} on a full load or as a referrer (#251)`, async ({
		page,
	}) => {
		await page.setExtraHTTPHeaders(front);
		await page.goto(site + path);
		await page.evaluate(() => location.assign("/tag"));
		await page.waitForSelector("#tag");
		await s.waitFor(
			(e) => e.type === "pageview" && new URL(e.url).pathname === "/tag",
		);
		await expect
			.poll(() => s.reports.map((r) => [r.body.url, r.body.referrer]))
			.toEqual([[`${site}/tag`, undefined]]);
		expect(views()).toEqual([["/tag", undefined]]);
	});
}

test("neither collector receives a page with Global Privacy Control (#251)", async ({
	page,
}) => {
	await page.setExtraHTTPHeaders({ ...front, "sec-gpc": "1" });
	await page.addInitScript(() =>
		Object.defineProperty(Navigator.prototype, "globalPrivacyControl", {
			get: () => true,
		}),
	);
	await page.goto(`${site}/tag`);
	await page.waitForTimeout(500);
	expect(s.received).toEqual([]);
	expect(s.reports.map((r) => r.body.url)).toEqual([]);
});

test("the proxy omits an excluded referrer supplied on an eligible request (#251)", async () => {
	for (const path of ["/private/area", "/consent/next"]) {
		const response = await fetch(`${site}/pricing`, {
			headers: { ...front, referer: site + path },
		});
		expect(response.ok).toBe(true);
		await response.arrayBuffer();
	}
	await expect.poll(() => s.reports.length).toBe(2);
	expect(s.reports.map((r) => r.body.referrer)).toEqual([undefined, undefined]);
	const normal = `${site}/pricing`;
	const response = await fetch(site, {
		headers: { ...front, referer: normal },
	});
	await response.arrayBuffer();
	await expect.poll(() => s.reports[2]?.body.referrer).toBe(normal);
});

test("the proxy skips escaped versions of excluded paths (#251)", async () => {
	for (const path of ["/%70rivate/area", "/consent%2fnext", "/pricing"]) {
		const response = await fetch(site + path, { headers: front });
		await response.arrayBuffer();
	}
	await expect
		.poll(() => s.reports.map((r) => r.body.url))
		.toEqual([`${site}/pricing`]);
});

test("resource views follow the rendered path through consent, history and a rename (#389)", async ({
	page,
}) => {
	await page.setExtraHTTPHeaders(front);
	await page.goto(`${site}/profiles/fern`);
	await page.waitForSelector("#give");
	await page.evaluate(() => {
		window.__visit = true;
	});
	await page.click("#to-moss");
	await page.waitForSelector('[data-profile="moss"]');
	await page.click("#give");
	const view = (n) => s.waitFor((e) => e.type === "pageview", n);
	await view(1);
	await page.click("#query");
	await page.waitForURL(/\?tab=about$/);
	await page.click("#to-fern");
	await view(2);
	await page.goBack();
	await view(3);
	await page.goForward();
	await view(4);
	await page.click("#to-fern-renamed");
	await view(5);
	await page.click("#to-preview");
	await page.waitForSelector('[data-profile="preview"]');
	await page.click("#to-fern");
	await view(6);
	await page.click("#withdraw");
	await page.click("#to-moss");
	await page.waitForSelector('[data-profile="moss"]');
	await page.click("#to-fern-renamed");
	await page.waitForSelector('[data-profile="fern-renamed"]');
	await page.click("#give");
	await view(7);
	await settle(page);
	expect(await page.evaluate(() => window.__visit)).toBe(true);
	expect(
		s
			.events()
			.filter((e) => e.type === "pageview")
			.map((e) => [new URL(e.url).pathname, e.properties, e.consent]),
	).toEqual(
		[
			["moss", "p_02"],
			["fern", "p_01"],
			["moss", "p_02"],
			["fern", "p_01"],
			["fern-renamed", "p_01"],
			["fern", "p_01"],
			["fern-renamed", "p_01"],
		].map(([slug, page_id]) => [`/profiles/${slug}`, { page_id }, true]),
	);
	expect(s.reports).toHaveLength(0);
});

test("resource views respect GPC after consent (#389)", async ({ page }) => {
	await page.addInitScript(() =>
		Object.defineProperty(Navigator.prototype, "globalPrivacyControl", {
			get: () => true,
		}),
	);
	await page.goto(`${site}/profiles/fern`);
	await page.click("#give");
	await page.click("#to-moss");
	await page.waitForSelector('[data-profile="moss"]');
	await page.click("#marker");
	await page.goto(`${site}/tag`);
	expect(s.events()).toEqual([]);
	expect(s.reports).toHaveLength(0);
});

test("prerendered resource sends just the visible path and its ID on activation (#389)", async ({
	page,
}) => {
	await page.addInitScript(() =>
		Object.defineProperty(document, "prerendering", {
			value: true,
			configurable: true,
		}),
	);
	await page.goto(`${site}/profiles/fern`);
	await page.click("#give");
	await page.click("#to-moss");
	await page.waitForSelector('[data-profile="moss"]');
	expect(s.events()).toEqual([]);
	await page.evaluate(() => {
		Object.defineProperty(document, "prerendering", {
			value: false,
			configurable: true,
		});
		document.dispatchEvent(new Event("prerenderingchange"));
	});
	await s.waitFor((e) => e.type === "pageview");
	await settle(page);
	expect(s.events().filter((e) => e.type === "pageview")).toMatchObject([
		{ url: `${site}/profiles/moss`, properties: { page_id: "p_02" } },
	]);
});

const clicks = () => s.events().filter((e) => e.name === "outbound_click");
async function profileLinks(page, path = "fern") {
	await page
		.context()
		.route(destination, (route) =>
			route.fulfill({ contentType: "text/html", body: "<h1>Destination</h1>" }),
		);
	await page.goto(`${site}/profiles/${path}`);
	await expect(page.locator("#primary")).toBeVisible();
}
async function newTab(page, activate = () => page.click("#secondary")) {
	const [tab] = await Promise.all([
		page.context().waitForEvent("page"),
		activate(),
	]);
	await tab.waitForURL(destination);
	await tab.close();
}

test("shop links have separate lines on narrow and desktop screens (#391)", async ({
	page,
	screenshots,
}) => {
	await profileLinks(page);
	for (const width of [390, 1280]) {
		await page.setViewportSize({ width, height: 800 });
		const first = await page.locator("#primary").boundingBox();
		const second = await page.locator("#secondary").boundingBox();
		expect(second.y).toBeGreaterThan(first.y + first.height);
	}
	await screenshots(page, "profile-links");
});

test("outbound icon follows a native anchor and sends only placement data (#391)", async ({
	page,
}) => {
	await profileLinks(page, "fern?private=hidden");
	await page.click("#give");
	await page.click("#primary svg");
	await page.waitForURL(destination);
	await s.waitFor((e) => e.name === "outbound_click");
	expect(clicks()).toEqual([
		{
			site: "mm_e2e_site",
			type: "event",
			name: "outbound_click",
			consent: true,
			url: `${site}/profiles/fern`,
			properties: { page_id: "p_01", link_id: "l_01", link_type: "primary" },
		},
	]);
});

test("outbound keyboard, new tab and middle button use the current placement once (#391)", async ({
	page,
}) => {
	await profileLinks(page);
	await page.click("#give");
	await page.click("#secondary", { button: "right" });
	await page.keyboard.press("Escape");
	await page.focus("#secondary");
	await newTab(page, () => page.keyboard.press("Enter"));
	await page.click("#to-moss");
	await page.waitForSelector('[data-profile="moss"]');
	await newTab(page);
	await newTab(page, () => page.click("#primary", { button: "middle" }));
	await page.click("#to-fern-renamed");
	await page.waitForSelector('[data-profile="fern-renamed"]');
	await newTab(page);
	await settle(page);
	expect(clicks().map((e) => [new URL(e.url).pathname, e.properties])).toEqual([
		[
			"/profiles/fern",
			{ page_id: "p_01", link_id: "l_02", link_type: "secondary" },
		],
		[
			"/profiles/moss",
			{ page_id: "p_02", link_id: "l_04", link_type: "secondary" },
		],
		[
			"/profiles/moss",
			{ page_id: "p_02", link_id: "l_03", link_type: "primary" },
		],
		[
			"/profiles/fern-renamed",
			{ page_id: "p_01", link_id: "l_02", link_type: "secondary" },
		],
	]);
});

test("outbound tracking skips denied, preview, internal and excluded links (#391)", async ({
	page,
}) => {
	await profileLinks(page, "fern?preview=1");
	await page.click("#give");
	await newTab(page);
	await page.click("#to-preview");
	await page.waitForSelector('[data-profile="preview"]');
	await newTab(page);
	await page.click("#to-fern");
	await page.waitForSelector('[data-profile="fern"]');
	await page.click("#withdraw");
	await newTab(page);
	await page.click("#give");
	await settle(page);
	expect(clicks()).toEqual([]);
});

test("GPC blocks outbound collection without blocking navigation (#391)", async ({
	page,
}) => {
	await page.addInitScript(() =>
		Object.defineProperty(Navigator.prototype, "globalPrivacyControl", {
			get: () => true,
		}),
	);
	await profileLinks(page);
	await page.click("#give");
	await page.click("#primary");
	await page.waitForURL(destination);
	expect(s.events()).toEqual([]);
});

test("links navigate while the collector is unreachable (#391)", async ({
	page,
}) => {
	await page.route("**/api/event", (route) => route.abort());
	await profileLinks(page);
	await page.click("#give");
	await page.click("#primary");
	await page.waitForURL(destination);
	expect(s.events()).toEqual([]);
});

test("outbound handlers ignore a stale route and cancelled activations (#391)", async ({
	page,
}) => {
	await profileLinks(page);
	await page.click("#give");
	await page.evaluate(() => {
		const link = document.querySelector("#secondary");
		link.addEventListener("click", (event) => event.preventDefault(), {
			once: true,
		});
		link.click();
		// During a transition the URL can precede the new React tree.
		history.replaceState(null, "", "/profiles/moss");
		link.click();
	});
	await settle(page);
	expect(clicks()).toEqual([]);
});

test("outbound navigation works before the tracker loads (#391)", async ({
	browser,
}) => {
	const page = await browser.newPage({ javaScriptEnabled: false });
	try {
		await profileLinks(page);
		await page.click("#primary");
		await page.waitForURL(destination);
		expect(s.events()).toEqual([]);
	} finally {
		await page.close();
	}
});
