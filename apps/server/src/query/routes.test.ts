import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { buildOpenApiDocument } from "../openapi.js";
import {
	fakeOwnerStore,
	fakeSiteStore,
	fakeStore,
	fakeTrackingPlanStore,
	get,
	ownerSession,
	serveApp,
	testOptions,
} from "../test-helpers.js";

/**
 * The query routes against a store that records what it is asked. No
 * database. What the numbers are is the integration test's job. This file
 * holds what the route decides before and after the store: which local dates
 * a preset becomes in a site's zone, the comparison range, the defaults, the
 * table of allowed pairs and the shape of the OpenAPI document.
 */

interface Seen {
	// biome-ignore lint/suspicious/noExplicitAny: records whatever the route passed
	series: any[];
	// biome-ignore lint/suspicious/noExplicitAny: records whatever the route passed
	breakdown: any[];
}

async function boot(timeZone: string, now: string, countryMonth?: string) {
	const store = fakeStore();
	const names: (string | null)[] = [];
	const seen: Seen = { series: [], breakdown: [] };
	// biome-ignore lint/suspicious/noExplicitAny: a test double of the new forms
	const one = async (query: any) => {
		seen.series.push(query);
		return {
			from: new Date("2026-01-01T00:00:00Z"),
			to: new Date("2026-01-02T00:00:00Z"),
			points: [
				{
					start: new Date("2026-01-01T00:00:00Z"),
					end: new Date("2026-01-02T00:00:00Z"),
					label: "2026-01-01",
					values: Object.fromEntries(query.metrics.map((m: string) => [m, 0])),
				},
			],
			lastEventAt: null,
			lastEventAtByKind: { browser: null, server: null, request: null },
		};
	};
	// biome-ignore lint/suspicious/noExplicitAny: a test double of the new forms
	(store as any).timeSeries = one;
	// biome-ignore lint/suspicious/noExplicitAny: a test double of the new forms
	(store as any).timeSeriesMany = async (queries: any[]) => {
		const out = [];
		for (const query of queries) out.push(await one(query));
		return out;
	};
	// biome-ignore lint/suspicious/noExplicitAny: a test double of the new forms
	(store as any).breakdown = async (query: any) => {
		seen.breakdown.push(query);
		return {
			from: new Date("2026-01-01T00:00:00Z"),
			to: new Date("2026-01-02T00:00:00Z"),
			rows: names.map((value) => ({ value, values: { events: 1 } })),
			hasMore: false,
			lastEventAt: null,
			lastEventAtByKind: { browser: null, server: null, request: null },
		};
	};
	const sites = fakeSiteStore("extended");
	const site = await sites.create({
		slug: "s",
		name: "S",
		hostnames: ["s.test"],
		timeZone,
		baseCurrency: "USD",
		settings: {},
	});
	const planStore = fakeTrackingPlanStore(sites);
	const owners = fakeOwnerStore();
	const session = await ownerSession(owners);
	const served = await serveApp(
		createApp(
			testOptions({
				...(countryMonth && { countryMonth }),
				dashboardOrigin: "http://127.0.0.1:9",
				store,
				planStore,
				sites,
				owners,
				now: () => new Date(now),
			}),
		),
	);
	const call = async (kind: string, body: unknown) => {
		const payload = JSON.stringify(body);
		const res = await get(served.port, `/v1/sites/${site.id}/query/${kind}`, {
			method: "POST",
			headers: {
				...session.headers,
				"content-type": "application/json",
				"content-length": String(Buffer.byteLength(payload)),
			},
			body: payload,
		});
		return {
			status: res.status,
			json: JSON.parse(res.body.toString()),
		};
	};
	return { seen, call, site, names, planStore, close: served.close };
}

it("marks only exact event declarations, never inherited names or other dimensions (#100)", async () => {
	const ctx = await boot("UTC", "2026-10-28T10:00:00Z");
	try {
		ctx.names.push(
			"join",
			"Join",
			"toString",
			"constructor",
			"__proto__",
			null,
		);
		const query = async (dimension: string) => {
			const reply = await ctx.call("breakdown", {
				range: { preset: "7d" },
				dimension,
				metrics: ["events"],
			});
			expect(reply.status).toBe(200);
			return reply.json.rows;
		};
		const expected = (declared: string[]) =>
			ctx.names.map((value) => ({
				value,
				declared: value !== null && declared.includes(value),
				metrics: { events: 1 },
			}));
		expect(await query("event_name")).toEqual(expected([]));
		await ctx.planStore.replace(ctx.site.id, {
			events: {
				join: { description: "Join", properties: {}, conversion: false },
			},
			page_properties: {},
		});
		expect(await query("event_name")).toEqual(expected(["join"]));
		expect(await query("source")).toEqual(
			expected([]).map(({ value, metrics }) => ({ value, metrics })),
		);
	} finally {
		await ctx.close();
	}
});
describe("kind breakdown (#113)", () => {
	it("selects all kinds when none are named", async () => {
		const ctx = await boot("UTC", "2026-06-15T12:30:00Z");
		const reply = await ctx.call("breakdown", {
			metrics: ["events"],
			dimension: "kind",
			range: { preset: "7d" },
		});
		expect(reply.status).toBe(200);
		expect(ctx.seen.breakdown[0].kinds).toEqual([
			"person",
			"agent",
			"bot",
			"crawler",
		]);
		const filtered = await ctx.call("breakdown", {
			metrics: ["sessions"],
			dimension: "kind",
			range: { preset: "7d" },
			filters: [
				{ dimension: "kind", operator: "in", values: ["agent", "bot"] },
			],
		});
		expect(filtered.status).toBe(200);
		expect(ctx.seen.breakdown[1].kinds).toEqual(["agent", "bot"]);
		await ctx.close();
	});
});
describe("the range a preset becomes, in the site's zone", () => {
	it("is the site's date and not the server's", async () => {
		// 12:30Z on Jun 15. Auckland is UTC+12 in June, so it is 00:30 on Jun 16
		// there. Los Angeles is UTC-7, so it is 05:30 on Jun 15.
		const auckland = await boot("Pacific/Auckland", "2026-06-15T12:30:00Z");
		await auckland.call("totals", {
			range: { preset: "today" },
			metrics: ["pageviews"],
		});
		expect(auckland.seen.series[0].range).toEqual({
			startDate: "2026-06-16",
			endDate: "2026-06-17",
		});
		expect(auckland.seen.series[0].timeZone).toBe("Pacific/Auckland");
		expect(auckland.seen.series[0].siteId).toBe(auckland.site.id);
		await auckland.close();
		const la = await boot("America/Los_Angeles", "2026-06-15T12:30:00Z");
		await la.call("totals", {
			range: { preset: "today" },
			metrics: ["pageviews"],
		});
		expect(la.seen.series[0].range).toEqual({
			startDate: "2026-06-15",
			endDate: "2026-06-16",
		});
		await la.close();
	});

	it("covers today, yesterday, and the last 7, 30 and 90 days including today", async () => {
		const ctx = await boot("UTC", "2026-06-15T12:30:00Z");
		const ranges: Record<string, [string, string]> = {
			today: ["2026-06-15", "2026-06-16"],
			yesterday: ["2026-06-14", "2026-06-15"],
			"7d": ["2026-06-09", "2026-06-16"],
			"30d": ["2026-05-17", "2026-06-16"],
			"90d": ["2026-03-18", "2026-06-16"],
		};
		for (const [preset, [startDate, endDate]] of Object.entries(ranges)) {
			ctx.seen.series.length = 0;
			await ctx.call("totals", { range: { preset }, metrics: ["pageviews"] });
			expect(ctx.seen.series[0].range, preset).toEqual({ startDate, endDate });
		}
		await ctx.close();
	});

	it("asks for the comparison with the days just before, of the same length", async () => {
		const ctx = await boot("UTC", "2026-06-15T12:30:00Z");
		await ctx.call("totals", {
			range: { preset: "7d" },
			metrics: ["pageviews"],
			compare: true,
		});
		expect(ctx.seen.series.map((q) => q.range)).toEqual([
			{ startDate: "2026-06-09", endDate: "2026-06-16" },
			{ startDate: "2026-06-02", endDate: "2026-06-09" },
		]);
		ctx.seen.series.length = 0;
		await ctx.call("totals", {
			range: { from: "2026-10-24", to: "2026-10-26" },
			metrics: ["pageviews"],
			compare: true,
		});
		expect(ctx.seen.series.map((q) => q.range)).toEqual([
			{ startDate: "2026-10-24", endDate: "2026-10-27" },
			{ startDate: "2026-10-21", endDate: "2026-10-24" },
		]);
		// Across a month and a year end.
		ctx.seen.series.length = 0;
		await ctx.call("totals", {
			range: { from: "2026-01-01", to: "2026-01-03" },
			metrics: ["pageviews"],
			compare: true,
		});
		expect(ctx.seen.series[1].range).toEqual({
			startDate: "2025-12-29",
			endDate: "2026-01-01",
		});
		await ctx.close();
	});

	it("asks for one bucket for totals and chooses the interval for a series", async () => {
		const ctx = await boot("UTC", "2026-06-15T12:30:00Z");
		await ctx.call("totals", {
			range: { preset: "7d" },
			metrics: ["pageviews"],
		});
		expect(ctx.seen.series[0].interval).toBe("all");
		ctx.seen.series.length = 0;
		await ctx.call("timeseries", {
			range: { preset: "today" },
			metrics: ["pageviews"],
		});
		await ctx.call("timeseries", {
			range: { preset: "yesterday" },
			metrics: ["pageviews"],
		});
		await ctx.call("timeseries", {
			range: { from: "2026-06-01", to: "2026-06-02" },
			metrics: ["pageviews"],
		});
		await ctx.call("timeseries", {
			range: { from: "2026-06-01", to: "2026-06-03" },
			metrics: ["pageviews"],
		});
		await ctx.call("timeseries", {
			range: { preset: "7d" },
			metrics: ["pageviews"],
			interval: "hour",
		});
		expect(ctx.seen.series.map((q) => q.interval)).toEqual([
			"hour",
			"hour",
			"hour",
			"day",
			"hour",
		]);
		await ctx.close();
	});
});

describe("what the route hands the store", () => {
	it("gives a breakdown its defaults", async () => {
		const ctx = await boot("UTC", "2026-06-15T12:30:00Z");
		await ctx.call("breakdown", {
			range: { preset: "7d" },
			dimension: "page_path",
			metrics: ["pageviews", "visitors"],
		});
		expect(ctx.seen.breakdown[0]).toEqual({
			siteId: ctx.site.id,
			timeZone: "UTC",
			range: { startDate: "2026-06-09", endDate: "2026-06-16" },
			dimension: "page_path",
			propertyKey: null,
			metrics: ["pageviews", "visitors"],
			filters: [],
			kinds: ["person"],
			sortBy: "pageviews",
			direction: "desc",
			limit: 25,
			offset: 0,
		});
		await ctx.close();
	});

	it("hands over filters as typed values, with the property key beside its filter", async () => {
		const ctx = await boot("UTC", "2026-06-15T12:30:00Z");
		await ctx.call("totals", {
			range: { preset: "7d" },
			metrics: ["events"],
			filters: [
				{ dimension: "channel", operator: "in", values: ["search", "paid"] },
				{
					dimension: "event_property",
					property_key: "plan",
					operator: "contains",
					value: "pr",
				},
			],
		});
		expect(ctx.seen.series[0].filters).toEqual([
			{
				dimension: "channel",
				propertyKey: null,
				operator: "in",
				values: ["search", "paid"],
			},
			{
				dimension: "event_property",
				propertyKey: "plan",
				operator: "contains",
				values: ["pr"],
			},
		]);
		await ctx.close();
	});

	it("does not ask the store when the request is refused", async () => {
		const ctx = await boot("UTC", "2026-06-15T12:30:00Z");
		await ctx.call("totals", {
			range: { preset: "7d" },
			metrics: ["bounce_rate"],
			filters: [{ dimension: "page_path", operator: "eq", value: "/" }],
		});
		await ctx.call("breakdown", {
			range: { preset: "7d" },
			dimension: "event_name",
			metrics: ["sessions"],
		});
		expect(ctx.seen.series).toEqual([]);
		expect(ctx.seen.breakdown).toEqual([]);
		await ctx.close();
	});
});

describe("the kind of actor (#249)", () => {
	it("hands the store people only with no filter on kind, and the kinds a filter on kind leaves", async () => {
		const ctx = await boot("UTC", "2026-06-15T12:30:00Z");
		await ctx.call("totals", {
			range: { preset: "7d" },
			metrics: ["visitors"],
		});
		await ctx.call("timeseries", {
			range: { preset: "7d" },
			metrics: ["sessions"],
			filters: [
				{ dimension: "kind", operator: "in", values: ["crawler", "bot"] },
				{ dimension: "channel", operator: "eq", value: "search" },
			],
		});
		await ctx.call("breakdown", {
			range: { preset: "7d" },
			dimension: "page_path",
			metrics: ["pageviews"],
			filters: [{ dimension: "kind", operator: "neq", value: "person" }],
		});
		expect(ctx.seen.series[0].kinds).toEqual(["person"]);
		expect(ctx.seen.series[0].filters).toEqual([]);
		expect(ctx.seen.series[1].kinds).toEqual(["bot", "crawler"]);
		expect(
			ctx.seen.series[1].filters.map((f: { dimension: string }) => f.dimension),
		).toEqual(["channel"]);
		expect(ctx.seen.breakdown[0].kinds).toEqual(["agent", "bot", "crawler"]);
		expect(ctx.seen.breakdown[0].filters).toEqual([]);
		await ctx.close();
	});

	it("takes a filter on kind with every metric", async () => {
		const ctx = await boot("UTC", "2026-06-15T12:30:00Z");
		for (const metric of [
			"visitors",
			"sessions",
			"pageviews",
			"events",
			"bounce_rate",
			"avg_session_duration",
			"views_per_session",
		]) {
			const res = await ctx.call("totals", {
				range: { preset: "7d" },
				metrics: [metric],
				filters: [{ dimension: "kind", operator: "eq", value: "bot" }],
			});
			expect(res.status, metric).toBe(200);
		}
		await ctx.close();
	});

	it("refuses unknown kinds and contains on kind, naming fields only", async () => {
		const ctx = await boot("UTC", "2026-06-15T12:30:00Z");
		for (const [filter, field] of [
			[
				{ dimension: "kind", operator: "eq", value: "<b>robot</b>" },
				"filters[].value",
			],
			[
				{ dimension: "kind", operator: "in", values: ["bots"] },
				"filters[].values",
			],
			[
				{ dimension: "kind", operator: "contains", value: "bot" },
				"filters[].operator",
			],
		] as const) {
			const res = await ctx.call("totals", {
				range: { preset: "7d" },
				metrics: ["visitors"],
				filters: [filter],
			});
			expect(res.status).toBe(400);
			const error = (
				res.json as { error: { message: string; fields: string[] } }
			).error;
			expect(error.message).toBe(
				"A filter on kind takes person, agent, bot or crawler, with eq, neq or in.",
			);
			expect(error.fields).toEqual([field]);
			expect(JSON.stringify(res.json)).not.toContain("robot");
		}
		expect(ctx.seen.series).toEqual([]);
		expect(ctx.seen.breakdown).toEqual([]);
		await ctx.close();
	});
});

describe("dates at the edge of the years the API accepts", () => {
	// A range that ends on the last day of 2100, or a comparison that reaches
	// back before 2000, is a plain request. It is answered or it is refused
	// with a 400. It never ends in a 500.
	it("answers the last day of 2100 and the compare of the first days of 2000", async () => {
		const ctx = await boot("UTC", "2026-06-15T12:30:00Z");
		for (const kind of ["totals", "timeseries"]) {
			const last = await ctx.call(kind, {
				range: { from: "2100-12-31", to: "2100-12-31" },
				metrics: ["pageviews"],
				...(kind === "timeseries" ? { interval: "day" } : {}),
			});
			expect(last.status, JSON.stringify(last.json)).toBe(200);
			const first = await ctx.call(kind, {
				range: { from: "2000-01-01", to: "2000-01-02" },
				metrics: ["pageviews"],
				compare: true,
				...(kind === "timeseries" ? { interval: "day" } : {}),
			});
			expect(first.status, JSON.stringify(first.json)).toBe(200);
		}
		expect(ctx.seen.series[0].range).toEqual({
			startDate: "2100-12-31",
			endDate: "2101-01-01",
		});
		await ctx.close();
	});
});

describe("the table of allowed pairs", () => {
	// Written by hand, once, from docs/architecture.md. Event metrics count
	// events by the time received, session metrics count sessions by their
	// start. A session dimension is on the session. An event dimension is on
	// the event.
	const SESSION_DIMENSIONS = [
		"channel",
		"source",
		"referrer_host",
		"utm_source",
		"utm_medium",
		"utm_campaign",
		"utm_term",
		"utm_content",
		"landing_page",
		"exit_page",
		"device",
		"browser",
		"os",
		"country",
	];
	const ALLOWED: Record<string, string[]> = {
		visitors: [
			...SESSION_DIMENSIONS,
			"page_path",
			"event_name",
			"event_property",
		],
		pageviews: [...SESSION_DIMENSIONS, "page_path", "event_property"],
		events: [
			...SESSION_DIMENSIONS,
			"page_path",
			"event_name",
			"event_property",
		],
		sessions: SESSION_DIMENSIONS,
		bounce_rate: SESSION_DIMENSIONS,
		avg_session_duration: SESSION_DIMENSIONS,
		views_per_session: SESSION_DIMENSIONS,
	};
	const DIMENSIONS = [
		...SESSION_DIMENSIONS,
		"page_path",
		"event_name",
		"event_property",
	];

	it("allows exactly these pairs for a breakdown and refuses every other", async () => {
		const ctx = await boot("UTC", "2026-06-15T12:30:00Z");
		let allowed = 0;
		let refused = 0;
		for (const [metric, list] of Object.entries(ALLOWED)) {
			for (const dimension of DIMENSIONS) {
				const res = await ctx.call("breakdown", {
					range: { preset: "7d" },
					dimension,
					...(dimension === "event_property" ? { property_key: "plan" } : {}),
					metrics: [metric],
				});
				const want = list.includes(dimension);
				expect(res.status, `${metric} by ${dimension}`).toBe(want ? 200 : 400);
				if (want) allowed++;
				else refused++;
			}
		}
		// 7 metrics, 17 dimensions: 119 pairs. Fourteen session dimensions for each of
		// the four session metrics and the three event metrics (98), and the
		// event dimensions for the event metrics: 3 + 2 + 3 = 8. 106 and 13.
		expect(allowed).toBe(106);
		expect(refused).toBe(13);
		await ctx.close();
	});

	it("applies the same table to a filter", async () => {
		const ctx = await boot("UTC", "2026-06-15T12:30:00Z");
		for (const [metric, list] of Object.entries(ALLOWED)) {
			for (const dimension of DIMENSIONS) {
				const res = await ctx.call("totals", {
					range: { preset: "7d" },
					metrics: [metric],
					filters: [
						{
							dimension,
							...(dimension === "event_property"
								? { property_key: "plan" }
								: {}),
							operator: "eq",
							value: "x",
						},
					],
				});
				expect(res.status, `${metric} filtered by ${dimension}`).toBe(
					list.includes(dimension) ? 200 : 400,
				);
			}
		}
		await ctx.close();
	});
});

describe("the OpenAPI document", () => {
	// biome-ignore lint/suspicious/noExplicitAny: reads a generated document
	const doc = buildOpenApiDocument() as any;

	it("lists the three routes under a site, as POST", () => {
		for (const kind of ["totals", "timeseries", "breakdown"]) {
			const path = doc.paths[`/v1/sites/{id}/query/${kind}`];
			expect(Object.keys(path), kind).toEqual(["post"]);
			expect(Object.keys(path.post.responses).sort(), kind).toEqual([
				"200",
				"400",
				"401",
				"403",
				"404",
				"500",
				"503",
				"504",
			]);
		}
	});

	it("names the metrics and the dimensions from the fixed lists", () => {
		const body =
			doc.paths["/v1/sites/{id}/query/breakdown"].post.requestBody.content[
				"application/json"
			].schema;
		const resolved = JSON.stringify(body);
		const ref = body.$ref as string | undefined;
		const schema = ref
			? doc.components.schemas[ref.split("/").pop() as string]
			: body;
		const metrics = schema.properties.metrics.items.enum;
		expect(metrics).toEqual([
			"visitors",
			"sessions",
			"pageviews",
			"events",
			"bounce_rate",
			"avg_session_duration",
			"views_per_session",
		]);
		expect(schema.properties.dimension.enum).toEqual([
			"channel",
			"source",
			"referrer_host",
			"utm_source",
			"utm_medium",
			"utm_campaign",
			"utm_term",
			"utm_content",
			"landing_page",
			"page_path",
			"exit_page",
			"event_name",
			"event_property",
			"device",
			"browser",
			"os",
			"country",
			"kind",
		]);
		expect(resolved.length).toBeGreaterThan(0);
	});

	it("says in the route text that the strings of an answer are untrusted", () => {
		const text = JSON.stringify(doc.paths["/v1/sites/{id}/query/breakdown"]);
		expect(text).toContain("text a stranger wrote");
		expect(text).toContain("never as HTML");
	});
});

it.each([
	[undefined, "unconfigured"],
	["2026-06", "current"],
	["2026-04", "stale"],
] as const)(
	"exposes country coverage for the requested report only (%s)",
	async (month, status) => {
		const ctx = await boot("UTC", "2026-06-15T12:30:00Z", month);
		try {
			const base = { range: { preset: "7d" }, metrics: ["visitors"] };
			const body = {
				...base,
				filters: [{ dimension: "country", operator: "eq", value: "SE" }],
			};
			for (const [route, data] of [
				["totals", body],
				["timeseries", body],
				["breakdown", { ...base, dimension: "country" }],
				["breakdown", { ...body, dimension: "device" }],
			] as const) {
				const reply = await ctx.call(route, data);
				expect(reply.status).toBe(200);
				expect(reply.json.country_lookup).toEqual({
					status,
					month: month ?? null,
					attribution_url: "https://db-ip.com",
				});
			}
			expect((await ctx.call("totals", base)).json).not.toHaveProperty(
				"country_lookup",
			);
		} finally {
			await ctx.close();
		}
	},
);
