import { randomUUID } from "node:crypto";
import config from "../examples/recipes/metrics.config.json" with {
	type: "json",
};
import { run } from "../packages/cli/dist/run.js";
import { expect, test } from "./fixtures.mjs";
import { nonceOf, watchPolicy } from "./policy.mjs";
import { startRecipe } from "./recipe-apps.mjs";

async function provision(stack, recipe) {
	const slug = `recipe-${randomUUID().slice(0, 8)}`;
	async function api(path, body, method = "POST") {
		const response = await fetch(stack.origin + path, {
			method,
			headers: {
				...(await stack.headers()),
				"content-type": "application/json",
			},
			body: JSON.stringify(body),
		});
		expect(response.ok, `${path} ${response.status}`).toBe(true);
		if (response.status !== 204) return response.json();
	}
	const site = await api("/v1/sites", {
		slug,
		name: "Recipe",
		hostnames: ["localhost"],
		settings: {
			...config.site.settings,
			analytics_mode: config.privacy.mode,
			require_consent: config.privacy.require_consent,
			respect_gpc: config.privacy.respect_gpc,
		},
	});
	const path = `/v1/sites/${site.id}`;
	const grant = (scope) =>
		api("/v1/keys", {
			site_id: site.id,
			name: `Recipe ${scope}`,
			scopes: [scope],
		});
	const reader = await grant("read");
	const writer = recipe === "next" ? await grant("ingest") : undefined;
	return {
		site: site.site_key,
		ingest: writer?.key,
		async doctor() {
			let output = "";
			await run(["doctor", "--site", slug, "--json"], {
				env: { METRICS_URL: stack.origin, METRICS_API_KEY: reader.key },
				input: async () => "",
				out: (text) => {
					output += text;
				},
				err: () => {},
			});
			return JSON.parse(output).find((row) => row.id === "hostnames")?.status;
		},
		async counts() {
			const answer = await api(`${path}/query/breakdown`, {
				range: { preset: "7d" },
				dimension: "page_path",
				metrics: ["pageviews"],
				filters: [
					{
						dimension: "kind",
						operator: "in",
						values: ["person", "bot", "agent", "crawler"],
					},
				],
			});
			return Object.fromEntries(
				answer.rows.map((row) => [row.value, row.metrics.pageviews]),
			);
		},
		async close() {
			await api(path, { hostnames: [`${slug}.test`] }, "PATCH");
			await api(path, { archived: true }, "PATCH");
			for (const made of [reader, writer])
				if (made) await api(`/v1/keys/${made.id}`, undefined, "DELETE");
		},
	};
}

function browserEvents(page) {
	const events = [];
	page.on("request", (r) => {
		if (r.method() === "POST") {
			const { type, url, consent } = r.postDataJSON();
			events.push([r.url(), type, new URL(url).pathname, consent]);
		}
	});
	return events;
}

for (const recipe of ["tag", "spa", "next"]) {
	test(`recipe ${recipe} counts only consented public pages under CSP (#103)`, async ({
		page,
		stack,
		browser,
		screenshots,
	}) => {
		test.setTimeout(300_000);
		const site = await provision(stack, recipe);
		let app;
		try {
			app = await startRecipe(recipe, stack.origin, site);
			const { origin } = app;
			const policy = await watchPolicy(page);
			const events = browserEvents(page);
			if (recipe === "next") {
				await page
					.context()
					.addCookies([
						{ url: origin, name: "app_preference", value: "private" },
					]);
				await page.setExtraHTTPHeaders({ "x-real-ip": "203.0.113.4" });
			}
			const target = `${recipe === "next" ? origin : stack.origin}/api/event`;
			const view = (path) => [target, "pageview", path, true];
			expect(await site.doctor()).toBe("fail");
			await page.goto(`${origin}/start`);
			await page.click("#deny");
			expect(events).toEqual([]);
			await page.click("#give");
			await expect.poll(() => events).toEqual([view("/start")]);
			await page.evaluate(() => {
				window.__loaded = true;
			});
			if (recipe === "tag")
				await page.evaluate(() => history.pushState(null, "", "/private/area"));
			else await page.click("#private");
			await page.waitForURL(`${origin}/private/area`);
			await page.click("#give");
			expect(events).toEqual([view("/start")]);
			if (recipe === "tag")
				await page.evaluate(() => history.pushState(null, "", "/finish"));
			else await page.click("#finish");
			await page.waitForURL(`${origin}/finish`);
			expect(await page.evaluate(() => window.__loaded)).toBe(true);
			await expect
				.poll(() => events)
				.toEqual([view("/start"), view("/finish")]);
			await page.click("#deny");
			await page.goBack();
			await page.goBack();
			await page.waitForURL(`${origin}/start`);
			await page.goto(`${origin}/private/area`);
			await page.click("#give");
			await page.addInitScript(() =>
				Object.defineProperty(navigator, "globalPrivacyControl", {
					value: true,
				}),
			);
			await page.setExtraHTTPHeaders({ "sec-gpc": "1" });
			await page.goto(`${origin}/start`);
			await page.click("#give");
			await page.goto("about:blank");
			expect(events).toEqual([view("/start"), view("/finish")]);
			const totals = { "/start": 1, "/finish": 1 };
			await expect.poll(site.counts, { timeout: 15000 }).toEqual(totals);
			expect(await site.doctor()).toBe("pass");
			expect(policy.violations).toEqual([]);
			const policies = policy.documents.map((d) => d.policy);
			expect(policies).toHaveLength(3);
			for (const header of policies) {
				expect(header).toContain("default-src 'none'");
				expect(header).toContain("script-src 'self'");
				expect(header).toContain(
					`connect-src ${recipe === "next" ? "'self'" : stack.origin}`,
				);
				expect(header).not.toContain("unsafe-");
			}
			if (recipe === "next") {
				const nonces = policies.map(nonceOf);
				expect(nonces).not.toContain(null);
				expect(new Set(nonces).size).toBe(3);
				const post = async (headers, body = "{}") =>
					(await fetch(target, { method: "POST", headers, body })).status;
				const front = { "x-real-ip": "203.0.113.4" };
				const refused = [
					{},
					{ "x-real-ip": "invalid" },
					{ "x-real-ip": "203.0.113.4, 192.0.2.1" },
					{ ...front, "sec-gpc": "1" },
					{ ...front, "sec-gpc": "1, 1" },
				];
				expect(await post({ ...front, origin: "https://other.test" })).toBe(
					403,
				);
				for (const headers of refused)
					expect.soft(await post({ origin, ...headers })).toBe(403);
				expect(await post({ ...front, origin }, "x".repeat(8193))).toBe(413);
				const reader = await browser.newPage({ javaScriptEnabled: false });
				const sent = browserEvents(reader);
				try {
					await reader.setExtraHTTPHeaders(front);
					await reader.goto(`${origin}/text`);
					const grant = { ...front, "x-site-analytics": "yes" };
					for (const headers of refused) {
						await reader.setExtraHTTPHeaders({
							...headers,
							"x-site-analytics": "yes",
						});
						await reader.goto(`${origin}/text`);
					}
					await reader.setExtraHTTPHeaders({ ...grant, purpose: "prefetch" });
					await reader.goto(`${origin}/text`);
					await reader.setExtraHTTPHeaders(grant);
					await reader.goto(`${origin}/private/area`);
					await reader.goto(`${origin}/text`);
					await expect
						.poll(site.counts, { timeout: 15000 })
						.toEqual({ ...totals, "/text": 1 });
					expect(sent).toEqual([]);
					expect(app.calls).toEqual([
						{ path: "/api/event", leak: false },
						{ path: "/api/event", leak: false },
						{ path: "/v1/page-requests", leak: false },
					]);
				} finally {
					await reader.close();
				}
			}
			await page.goto(`${origin}/start`);
			await screenshots(page, `recipe-${recipe}`);
			expect(events).toEqual([view("/start"), view("/finish")]);
			expect(policy.violations).toEqual([]);
		} finally {
			await app?.close();
			await site.close();
		}
	});
}
