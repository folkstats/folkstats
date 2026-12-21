import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	addDays,
	funnelMark as benchmark,
	buildRequests,
} from "./requests.mjs";

const mark = JSON.parse(
	readFileSync(new URL("./mark.json", import.meta.url), "utf8"),
);
const site = { id: "11111111-1111-4111-8111-111111111111", channel: "direct" };
const built = buildRequests({
	siteId: site.id,
	from: "2026-09-02",
	to: "2026-11-30",
	filterChannel: site.channel,
});

describe("the request list and the mark", () => {
	it("has a line in the mark for every request that is sent", () => {
		const known = new Set([
			...mark.lines.map((line) => line.name),
			...mark.recorded,
		]);
		const sent = [...built.lines, ...built.recorded].map((r) => r.name);
		expect(sent.filter((name) => !known.has(name))).toEqual([]);
	});

	it("sends a request for every line of the mark and every recorded name", () => {
		const sent = new Set(
			[...built.lines, ...built.recorded].map((r) => r.name),
		);
		const wanted = [...mark.lines.map((line) => line.name), ...mark.recorded];
		expect(wanted.filter((name) => !sent.has(name))).toEqual([]);
	});

	it("sends the lines of the mark as the mark's kind says", () => {
		for (const line of mark.lines) {
			const request = built.lines.find((r) => r.name === line.name);
			expect(request?.kind).toBe(line.kind);
		}
	});

	it("has no name twice", () => {
		const names = [...built.lines, ...built.recorded].map((r) => r.name);
		expect(new Set(names).size).toBe(names.length);
	});
});

describe("the requests as the dashboard sends them", () => {
	const find = (name) => built.lines.find((r) => r.name === name);

	it("asks totals of the five headline metrics with compare", () => {
		const { request } = find("totals");
		expect(request.method).toBe("POST");
		expect(request.path).toBe(`/v1/sites/${site.id}/query/totals`);
		expect(request.body).toEqual({
			range: { from: "2026-09-02", to: "2026-11-30" },
			metrics: [
				"visitors",
				"sessions",
				"pageviews",
				"bounce_rate",
				"avg_session_duration",
			],
			filters: [],
			compare: true,
		});
	});

	it("asks visitors by day with compare and no interval", () => {
		const { body } = find("timeseries").request;
		expect(body.metrics).toEqual(["visitors"]);
		expect(body.compare).toBe(true);
		expect("interval" in body).toBe(false);
	});

	it("asks each breakdown for visitors, 10 rows, from the first", () => {
		const dimensions = {
			breakdown_channel: "channel",
			breakdown_source: "source",
			breakdown_utm_campaign: "utm_campaign",
			breakdown_page_path: "page_path",
			breakdown_landing_page: "landing_page",
			breakdown_exit_page: "exit_page",
		};
		for (const [name, dimension] of Object.entries(dimensions)) {
			const { request } = find(name);
			expect(request.path).toBe(`/v1/sites/${site.id}/query/breakdown`);
			expect(request.body).toMatchObject({
				dimension,
				metrics: ["visitors"],
				limit: 10,
				offset: 0,
			});
		}
	});

	it("asks the live count and the Sites summary with GET and no body", () => {
		expect(find("live").request).toMatchObject({
			method: "GET",
			path: `/v1/sites/${site.id}/query/live`,
		});
		expect(find("sites_summary").request).toMatchObject({
			method: "GET",
			path: "/v1/sites/summary",
		});
	});

	it("loads the Overview as totals first and then four requests, three at a time, in the page's order", () => {
		const group = find("overview_load");
		expect(group.first.path).toMatch(/\/query\/totals$/);
		expect(group.turns.limit).toBe(3);
		expect(group.turns.requests.map((r) => r.path.split("/").pop())).toEqual([
			"live",
			"timeseries",
			"breakdown",
			"breakdown",
		]);
		expect(group.turns.requests.slice(2).map((r) => r.body.dimension)).toEqual([
			"channel",
			"page_path",
		]);
	});

	it("recorded set: the last 30 days with the period before, which lies inside the seeded window", () => {
		// The mark's own range covers every seeded day, so its period before is
		// empty and `compare` costs nothing there. These three lines ask a range
		// whose period before holds data, so they show what a comparison costs.
		const names = built.recorded.map((r) => r.name);
		expect(names).toEqual(
			expect.arrayContaining([
				"totals_30d",
				"timeseries_30d",
				"overview_load_30d",
			]),
		);
		const totals = built.recorded.find((r) => r.name === "totals_30d");
		expect(totals.request.body.range).toEqual({
			from: "2026-11-01",
			to: "2026-11-30",
		});
		expect(totals.request.body.compare).toBe(true);
		const series = built.recorded.find((r) => r.name === "timeseries_30d");
		expect(series.request.body.range).toEqual(totals.request.body.range);
		expect(series.request.body.compare).toBe(true);
		const load = built.recorded.find((r) => r.name === "overview_load_30d");
		expect(load.kind).toBe("group");
		expect(load.first.body).toEqual(totals.request.body);
		// 30 days before 2026-11-01 is 2026-10-02, after the first seeded day.
		expect(addDays("2026-11-01", -30) >= "2026-09-02").toBe(true);
	});

	it("recorded set: 7 days ends on the last day, and the filtered load filters on one channel", () => {
		const week = built.recorded.find((r) => r.name === "totals_7d");
		expect(week.request.body.range).toEqual({
			from: "2026-11-24",
			to: "2026-11-30",
		});
		const filtered = built.recorded.find(
			(r) => r.name === "overview_load_filter_channel",
		);
		expect(filtered.first.body.filters).toEqual([
			{ dimension: "channel", operator: "eq", value: "direct" },
		]);
	});
});

describe("eight-step funnel benchmark (#87)", () => {
	it("creates the definition once and measures the last 30 days against the fixed mark", async () => {
		const { setup, lines, recorded } = buildRequests({
			siteId: site.id,
			to: "2026-11-30",
			funnel: true,
		});
		expect(setup?.path).toBe(`/v1/sites/${site.id}/funnels`);
		expect(setup.body.steps).toEqual([
			{ path: "/" },
			{ path: "/*" },
			{ path: "/*" },
			{ path: "/pricing" },
			{ path: "/signup" },
			{ event: "signup_started" },
			{ event: "signup_completed" },
			{ path: "/welcome" },
		]);
		expect(lines).toEqual([
			{
				name: "funnel",
				kind: "single",
				request: {
					method: "POST",
					path: `/v1/sites/${site.id}/query/funnel`,
					body: {
						slug: setup.body.slug,
						range: { from: "2026-11-01", to: "2026-11-30" },
					},
				},
			},
		]);
		expect(recorded).toEqual([]);
		expect(benchmark.lines).toEqual([
			{ name: "funnel", kind: "single", limit_ms: 2000 },
		]);
		expect(benchmark.cold_limit_ms).toBeNull();
		const { judge } = await import("./judge.mjs");
		const warm = Array.from({ length: 10 }, () => ({ ms: 1999, status: 200 }));
		const results = {
			warm: { funnel: warm },
			cold: { funnel: { ms: 10100, status: 504 } },
		};
		const check = () => judge({ ...mark, ...benchmark }, results).overall;
		expect(check()).toBe("pass");
		warm[0].ms = 2000;
		expect(check()).toBe("miss");
		warm[0] = { ms: 9, status: 403 };
		expect(check()).toBe("miss");
	});
	it("refuses a run with no progression, a missing step or growing counts", () => {
		const { check } = buildRequests({
			siteId: site.id,
			to: "2026-11-30",
			funnel: true,
		});
		expect(typeof check).toBe("function");
		const test = (counts) =>
			check({ steps: counts.map((actors) => ({ actors })) });
		expect(test([9, 7, 5, 4, 3, 3, 2, 2])).toEqual([9, 7, 5, 4, 3, 3, 2, 2]);
		for (const bad of [
			[0, 0, 0, 0, 0, 0, 0, 0],
			[1, 0, 0, 0, 0, 0, 0, 0],
			[10, 9, 0, 0, 0, 0, 0, 0],
			[8, 8, 8, 8, 8, 8, 8, 8],
			[10, 9, 7],
			[10, 8, 7, 8, 4, 4, 2, 1],
		])
			expect(test(bad)).toBeNull();
	});
});
