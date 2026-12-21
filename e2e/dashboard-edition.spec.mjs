import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { expect, test } from "./fixtures.mjs";
import { freePort, next, waitForApp } from "./next.mjs";

// Exercise the built renderer directly. A reverse proxy might remove
// presentation headers before the renderer sees them. No Cloud service.
test("standalone ignores a forged renderer cookie and private presentation headers", async ({
	page,
}) => {
	const sites = [];
	const api = createServer((req, res) => {
		const path = req.url.split("?")[0];
		res.setHeader("content-type", "application/json");
		if (path === "/v1/auth/session")
			return res.end(JSON.stringify({ csrf_token: "fixture" }));
		if (path === "/v1/sites/summary")
			return res.end(
				JSON.stringify({
					sites,
					totals: { pageviews: 0, previous_pageviews: 0 },
				}),
			);
		if (path === "/v1/sites") return res.end(JSON.stringify({ sites: [] }));
		res.writeHead(404);
		res.end();
	});
	api.listen(0, "127.0.0.1");
	await once(api, "listening");
	const port = await freePort();
	const origin = `http://127.0.0.1:${port}`;
	const app = next(
		"apps/dashboard",
		["start", "--hostname", "127.0.0.1", "--port", String(port)],
		{ METRICS_API_URL: `http://127.0.0.1:${api.address().port}` },
	);
	try {
		await waitForApp(origin, app, "/sign-in");
		await page.context().addCookies([
			{
				name: "mm_render",
				value: randomBytes(32).toString("base64url"),
				url: origin,
			},
		]);
		await page.setExtraHTTPHeaders({
			"x-folkstats-cloud": "1",
			"x-folkstats-billing": "paused",
			"x-folkstats-search": "https://callback.test",
		});
		await page.goto(origin);
		await expect(page.getByText("No sites yet")).toBeVisible();
		await expect(
			page.getByRole("link", { name: "Billing and usage" }),
		).toHaveCount(0);
		await expect(page.locator('a[href="/onboarding"]')).toHaveCount(0);
		await page.getByRole("button", { name: "Add site" }).click();
		await expect(page.getByRole("dialog", { name: "Add site" })).toBeVisible();

		// With the same forged metadata, the first active site still redirects.
		sites.push({ slug: "studio", archived_at: null });
		await page.route(`${origin}/s/studio`, (route) =>
			route.fulfill({ contentType: "text/plain", body: "Overview" }),
		);
		await page.goto(origin);
		await expect(page).toHaveURL(`${origin}/s/studio`);
	} finally {
		if (app.child.exitCode === null) {
			const stopped = once(app.child, "exit");
			app.child.kill("SIGTERM");
			await stopped;
		}
		api.closeAllConnections();
		await new Promise((resolve) => api.close(resolve));
	}
});
