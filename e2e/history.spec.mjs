import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { run } from "../packages/cli/dist/run.js";
import { expect, test } from "./fixtures.mjs";
import { advanced, showAdvanced } from "./overview-controls.mjs";
import { watchPolicy } from "./policy.mjs";

const date = (n) => `2026-10-0${n}`;
const domain = "archive.test";
async function fixture(stack) {
	const slug = `archive-${randomUUID().slice(0, 8)}`;
	async function create(path, body) {
		const response = await fetch(stack.origin + path, {
			method: "POST",
			headers: {
				...(await stack.headers()),
				"content-type": "application/json",
			},
			body: JSON.stringify(body),
		});
		expect(response.ok, path).toBe(true);
		return response.json();
	}
	const site = await create("/v1/sites", {
		slug,
		name: "Archive",
		hostnames: [`${slug}.test`],
		time_zone: "UTC",
		settings: { analytics_mode: "extended" },
	});
	const access = await create("/v1/keys", {
		site_id: site.id,
		name: "Coverage",
		scopes: ["read", "manage"],
	});
	const env = {
		METRICS_URL: stack.origin,
		METRICS_API_KEY: access.key,
		PLAUSIBLE_API_KEY: randomUUID(),
	};
	async function command(args) {
		let output = "";
		const code = await run([...args, "--json"], {
			env,
			input: async () => "",
			out: (t) => {
				output += t;
			},
			err: () => {},
		});
		expect(code, args[2]).toBe(0);
		return JSON.parse(output);
	}
	// The missing second day and observed zero fourth day are intentional.
	// An exact period total is independent of the daily buckets.
	const source = createServer(async (req, res) => {
		const send = (data) => {
			res
				.writeHead(200, { "content-type": "application/json" })
				.end(JSON.stringify(data));
		};
		if (req.url.startsWith("/api/v1/sites/goals"))
			return send({ goals: [], meta: { before: null, after: null } });
		if (req.url === `/api/v1/sites/${domain}`)
			return send({ domain, timezone: "UTC" });
		if (req.url !== "/api/v2/query") {
			res.writeHead(404).end();
			return;
		}
		let raw = "";
		for await (const part of req) raw += part;
		const query = JSON.parse(raw);
		const fields = {
			"event:page": "/guides",
			"visit:source": "Newsletter",
			"visit:device": "Desktop",
			"visit:country": "SE",
			"visit:utm_campaign": "Autumn",
		};
		const results = query.dimensions.length
			? [
					[1, 7, 10],
					[3, 5, 8],
					[4, 0, 0],
					[5, 12, 23],
				].map(([day, visitors, views]) => ({
					dimensions: [
						date(day),
						...query.dimensions.slice(1).map((d) => fields[d]),
					],
					metrics: [visitors, visitors, views],
				}))
			: [{ dimensions: [], metrics: [20, 24, 41] }];
		return send({
			query,
			results,
			meta: { total_rows: results.length, imports_included: false },
		});
	});
	await new Promise((resolve) => source.listen(0, "127.0.0.1", resolve));
	try {
		const call = (cmd, opts = []) =>
			command([
				"migrate",
				"plausible",
				cmd,
				"--base",
				`http://127.0.0.1:${source.address().port}`,
				"--site",
				domain,
				"--target",
				slug,
				"--time-zone",
				"UTC",
				"--from",
				date(1),
				"--to",
				date(5),
				"--cutoff",
				date(6),
				"--imports",
				"exclude",
				...opts,
			]);
		const plan = await call("plan");
		const write = [
			"--target-id",
			site.id,
			"--plan",
			plan.fingerprint,
			"--confirm",
		];
		const applied = await call("apply", write);
		await call("activate", [...write, "--import-id", applied.id]);
	} finally {
		await new Promise((resolve) => source.close(resolve));
	}
	return {
		view: (from, to, extra = "") =>
			`${stack.origin}/s/${slug}?from=${date(from)}&to=${date(to)}${extra}`,
		query: (...args) =>
			command([
				"query",
				"overview",
				site.id,
				"--from",
				date(1),
				"--to",
				date(7),
				"--interval",
				"day",
				"--compare",
				...args,
			]),
		close: async () => {
			const r = await fetch(`${stack.origin}/v1/keys/${access.id}`, {
				method: "DELETE",
				headers: await stack.headers(),
			});
			expect(r.ok).toBe(true);
			// This site has no native events. Keep the Sites sort fixture isolated.
			const archived = await fetch(`${stack.origin}/v1/sites/${site.id}`, {
				method: "PATCH",
				headers: {
					...(await stack.headers()),
					"content-type": "application/json",
				},
				body: JSON.stringify({ archived: true }),
			});
			expect(archived.ok).toBe(true);
		},
	};
}

test("Overview retains daily evidence after Plausible disconnects without a freshness row (#401)", async ({
	page,
	stack,
	screenshots,
}) => {
	test.setTimeout(300_000);
	await stack.signIn(page.context());
	const watch = await watchPolicy(page);
	const x = await fixture(stack);
	try {
		const mixed = await x.query("--history", "combined");
		expect(mixed.history.days.map((d) => d.coverage)).toEqual([
			"complete",
			"missing",
			"complete",
			"complete",
			"complete",
			"native",
			"native",
		]);
		expect(mixed.points.map((p) => p.metrics.visitors)).toEqual([
			7,
			null,
			5,
			0,
			12,
			0,
			0,
		]);
		expect(mixed.history.cutoff).toBe(date(6));
		expect(JSON.stringify(mixed)).not.toContain(domain);
		expect(
			mixed.comparison.history.days.every((d) => d.coverage === "missing"),
		).toBe(true);
		const native = await x.query();
		expect(native.history.mode).toBe("native");
		expect(native.points.every((p) => p.metrics.visitors === 0)).toBe(true);
		await page.goto(x.view(1, 7, "&compare=1"));
		await expect(page.locator("[data-freshness]")).toHaveCount(0);
		await showAdvanced(page);
		const mode = (name) =>
			page
				.getByRole("navigation", { name: "Data source" })
				.getByRole("link", { name, exact: true });
		await expect(mode("Native")).toHaveAttribute("aria-current", "true");
		const explicit = await x.query(
			"--history",
			"combined",
			"--include-untrusted",
		);
		expect(explicit.history.source).toEqual({ untrusted: true, value: domain });
		expect(explicit.comparison.history.source).toEqual({
			untrusted: true,
			value: domain,
		});
		await mode("Combined").click();
		await expect(page.getByTestId("history-coverage")).toContainText(domain);
		await showAdvanced(page);
		await page.getByRole("button", { name: "About Data source" }).click();
		await expect(page.getByRole("tooltip")).toContainText(
			"Imported days follow Plausible",
		);
		await page.keyboard.press("Escape");
		await expect(page.locator("[data-freshness]")).toHaveCount(0);
		await expect(page.getByTestId("history-coverage")).toContainText(
			"1 missing day",
		);
		await expect(page.getByTestId("reason-visitors")).toContainText(
			"cannot be added",
		);
		await expect(page.getByTestId("headline-pageviews")).toHaveText("41");
		await expect(page.getByTestId("change-pageviews")).toContainText(
			"Comparison unavailable",
		);
		await expect(page.locator('[data-card="pages"]')).toContainText("missing");
		await expect(page.locator('[data-card="chart"]')).toContainText(
			"Native from 2026-10-06",
		);
		await expect(page.locator('[data-card="chart"]')).toContainText(
			"Previous period",
		);
		await expect(page.locator(".recharts-reference-line")).toHaveCount(1);
		const chart = page.locator('[data-card="chart"]');
		await expect(chart.locator("summary")).toHaveCount(0);
		await expect(chart.getByRole("table")).toHaveCount(1);
		await expect(
			chart.getByRole("table").locator("button, a, [tabindex]"),
		).toHaveCount(0);
		const row = (n) => chart.getByRole("row").filter({ hasText: date(n) });
		await expect(row(1)).toContainText("Imported");
		await expect(row(2)).toContainText("Missing");
		await expect(row(2)).toContainText("No value");
		await expect(row(4).locator("td").nth(1)).toHaveText("0");
		await expect(row(6)).toContainText("Native");
		const plot = chart.locator(".recharts-wrapper");
		const width = (await plot.boundingBox()).width;
		await plot.hover({ position: { x: 55, y: 80 } });
		await expect(chart.locator('[data-slot="chart-tooltip"]')).toContainText(
			"Imported",
		);
		await plot.hover({ position: { x: width - 26, y: 80 } });
		await expect(chart.locator('[data-slot="chart-tooltip"]')).toContainText(
			"Native",
		);
		await page.mouse.move(0, 0);
		await screenshots(page, "history-mixed");
		expect(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
		).toBe(true);
		await page.goto(x.view(1, 5, "&history=imported"));
		await expect(page.getByTestId("headline-visitors")).toHaveText("20");
		await expect(page.locator(".recharts-reference-line")).toHaveCount(0);
		await page.goto(x.view(4, 4, "&history=imported"));
		await expect(page.getByTestId("headline-visitors")).toHaveText("0");
		await expect(page.getByTestId("headline-pageviews")).toHaveText("0");
		await page.goto(x.view(3, 7, "&history=combined"));
		await expect(page.getByTestId("headline-pageviews")).toHaveText("31");
		await expect(page.getByTestId("change-pageviews")).toHaveCount(0);
		await expect(chart).not.toContainText(
			/Previous period|Previous day and source/,
		);
		await expect(page.locator('[data-card="pages"]')).toContainText("/guides");
		await expect(page.locator('[data-card="pages"]')).toContainText(
			"Page views",
		);
		await page.goto(x.view(3, 7, "&history=combined&filter=channel:eq:search"));
		await expect(page.getByTestId("reason-pageviews")).toContainText("filter");
		await page.goto(x.view(3, 7, "&history=combined&kinds=person"));
		await expect(page.getByTestId("reason-pageviews")).toContainText("kind");
		await expect(advanced(page)).toHaveAttribute("aria-expanded", "false");
		await expect(page.getByTestId("advanced-count")).toBeVisible();
		await showAdvanced(page);
		await page.getByRole("link", { name: "Use source defaults" }).click();
		await expect(page.getByTestId("headline-pageviews")).toHaveText("31");
		await showAdvanced(page);
		await mode("Native").click();
		await expect(page.getByText("Set up", { exact: true })).toBeVisible();
		expect(watch.violations).toEqual([]);
	} finally {
		await x.close();
	}
});
