// The walking skeleton, end to end, on the seeded stack. A test page is served
// from a second loopback server, so the page and the script are on different
// origins as a real site is. The dashboard's page view count is read, the test
// page is opened, and the count is one more. The count is read before and
// after and not assumed, because the demo data is already in the database.
// The home page is the Sites page. Its totals line counts the page views of
// the last 24 hours over every site, and the test page has a site of its own
// that the test makes, with host names that no demo site has. Ingest stores
// only an event whose page is on one of its site's host names (#66), so the
// page is served as `localhost` and the site lists `localhost`. The request is
// a simple cross-origin one. The test then reads the server's log and sees
// that no preflight (an OPTIONS request) was ever made.
//

import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { expect, test } from "./fixtures.mjs";
import { serverLogs } from "./stack.mjs";

let pages;
let pagesPort;
let siteKey;
let siteId;

test.beforeAll(async ({ stack }) => {
	test.setTimeout(900_000);
	// A site first. Its public key goes on the script tag, as a real site's does.
	// The slug and the host name are not any demo site's.
	const id = randomBytes(4).toString("hex");
	const made = await fetch(`${stack.origin}/v1/sites`, {
		method: "POST",
		headers: { ...(await stack.headers()), "content-type": "application/json" },
		body: JSON.stringify({
			settings: { analytics_mode: "extended" },
			name: "E2E site",
			slug: `e2e-${id}`,
			// The test page's host. Ingest drops an event from any other (#66).
			hostnames: [`e2e-${id}.example.test`, "localhost"],
		}),
	});
	if (made.status !== 201) throw new Error(`site create gave ${made.status}`);
	const site = await made.json();
	siteKey = site.site_key;
	siteId = site.id;

	// The test page lives on another port, so on another origin. Its script tag
	// names the server's address, which is where a real site's tag points.
	pages = createServer((_req, res) => {
		res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		res.end(
			`<!doctype html><html><body><p>A test page</p><script data-site="${siteKey}" src="${stack.origin}/script.js"></script></body></html>`,
		);
	});
	await new Promise((resolve) => pages.listen(0, "127.0.0.1", resolve));
	pagesPort = pages.address().port;
});

test.afterAll(async () => {
	if (pages) await new Promise((resolve) => pages.close(resolve));
});

test("a page view on another origin shows up on the dashboard", async ({
	browser,
	stack,
}) => {
	const origin = stack.origin;
	expect(pagesPort).not.toBe(Number(stack.port));

	const dashboard = await browser.newPage();
	await stack.signIn(dashboard.context());
	await dashboard.goto(`${origin}/`);
	const total = dashboard.getByTestId("pageviews");
	const before = Number((await total.textContent()).replaceAll(/\D/g, ""));
	// The seeded events are days old, so the page views of the last 24 hours
	// may be none. The count is read and not assumed.
	expect(Number.isNaN(before)).toBe(false);

	const visitor = await browser.newPage();
	await visitor.goto(`http://localhost:${pagesPort}/`);
	await expect(visitor.getByText("A test page")).toBeVisible();

	// The beacon is sent after load, so look again until it has landed.
	await expect
		.poll(
			async () => {
				await dashboard.reload();
				const text = await total
					.textContent({ timeout: 2_000 })
					.catch(() => "");
				return Number(text.replaceAll(/\D/g, ""));
			},
			{ timeout: 30_000, intervals: [500, 1_000, 2_000] },
		)
		.toBe(before + 1);

	// The journey is read five seconds behind the server. Wait for
	// this actual Playwright session, then check the evidence (#112).
	const query = async (kind, body) => {
		const res = await fetch(`${origin}/v1/sites/${siteId}/query/${kind}`, {
			method: "POST",
			headers: {
				...(await stack.headers()),
				"content-type": "application/json",
			},
			body: JSON.stringify(body),
		});
		expect(res.status).toBe(200);
		return res.json();
	};
	let session;
	await expect
		.poll(
			async () => {
				const { rows } = await query("actors", { range: { preset: "today" } });
				if (!rows.length) return false;
				const { items } = await query("journey", {
					type: "visitor",
					actor: rows[0].actor,
				});
				session = items.find((item) => item.kind === "session");
				return Boolean(session);
			},
			{ timeout: 30000, intervals: [500, 1000, 2000] },
		)
		.toBe(true);
	expect(await visitor.evaluate(() => navigator.webdriver)).toBe(true);
	expect(session.automation).toContain("webdriver");
	// Synthetic visits only (#113). The flags on their own did nothing.
	// A burst of unique paths adds a second signal to this same session.
	expect(session.actor_kind).toBe("person");
	await visitor.evaluate(() => {
		for (let i = 0; i < 36; i++) history.pushState(null, "", "/synthetic-" + i);
	});
	const bots = { dimension: "kind", operator: "eq", value: "bot" };
	await expect
		.poll(
			async () => {
				const { rows } = await query("actors", {
					range: { preset: "7d" },
					filters: [bots],
				});
				return rows[0]?.bot_reasons;
			},
			{ timeout: 30000 },
		)
		.toEqual(
			expect.arrayContaining([
				"The browser reported automation or named HeadlessChrome.",
				"The visitor opened many different paths in fifteen seconds without revisiting one.",
			]),
		);
	const { items } = await query("journey", {
		type: "visitor",
		actor: (await query("actors", { range: { preset: "7d" }, filters: [bots] }))
			.rows[0].actor,
	});
	expect(items[0]).toMatchObject({
		actor_kind: "bot",
		bot_rules_version: 1,
		bot_reasons: expect.arrayContaining([
			"The browser reported automation or named HeadlessChrome.",
		]),
	});
	expect(
		(await query("actors", { range: { preset: "7d" } })).rows,
	).toHaveLength(0);
	// The beacons were simple requests. The server's log has POSTs to the
	// event route and no OPTIONS request of any kind.
	const requests = serverLogs().filter((entry) => entry.event === "request");
	expect(requests.filter((r) => r.method === "OPTIONS")).toEqual([]);
	expect(
		requests.filter((r) => r.method === "POST" && r.route === "/api/event")
			.length,
	).toBeGreaterThanOrEqual(1);
});

test("the dashboard makes no request to another origin, in either colour scheme", async ({
	browser,
	stack,
}) => {
	const origin = stack.origin;
	for (const colorScheme of ["light", "dark"]) {
		const context = await browser.newContext({ colorScheme });
		await stack.signIn(context);
		const page = await context.newPage();
		const outside = [];
		page.on("request", (request) => {
			const url = request.url();
			if (url.startsWith("data:") || url.startsWith("blob:")) return;
			if (new URL(url).origin !== origin) outside.push(url);
		});
		for (const path of ["/", "/s/no-such-site"]) {
			await page.goto(`${origin}${path}`, { waitUntil: "networkidle" });
		}
		// The theme follows the system with no stored choice.
		const background = await page.evaluate(
			() => getComputedStyle(document.body).backgroundColor,
		);
		// Chromium serializes the Molted hex backgrounds as sRGB.
		expect(background).toBe(
			colorScheme === "dark" ? "rgb(15, 15, 18)" : "rgb(252, 252, 253)",
		);
		expect(outside, colorScheme).toEqual([]);
		await context.close();
	}
});
