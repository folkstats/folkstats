import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { QUERY_REVENUE } from "./commands/query.js";
import { REGISTRY } from "./registry.js";
import { EXIT, run } from "./run.js";
import { type FakeApi, type Routes, startFakeApi } from "./testing/fake-api.js";
import { HOSTILE_TERMINAL } from "./testing/hostile.js";
import { fakeApiKey } from "./testing/secrets.js";

/**
 * `query revenue` (#65) against a fake of the API on a loopback port. It
 * sends the routes' own parameters under their own names, prints amounts per
 * currency, and holds text from visitors back unless asked.
 */

let home = "";
let api: FakeApi | undefined;
const key = fakeApiKey();
const SITE_ID = randomUUID();

beforeAll(() => {
	home = mkdtempSync(join(tmpdir(), "mm-cli-query-"));
});
afterAll(() => {
	rmSync(home, { recursive: true, force: true });
});
afterEach(async () => {
	await api?.close();
	api = undefined;
});

async function serve(routes: Routes): Promise<FakeApi> {
	api = await startFakeApi(routes);
	return api;
}

async function cli(argv: string[]) {
	const out: string[] = [];
	const err: string[] = [];
	const code = await run(argv, {
		env: {
			HOME: home,
			METRICS_API_KEY: key,
			...(api === undefined ? {} : { METRICS_URL: api.url }),
		},
		out: (text) => out.push(text),
		err: (text) => err.push(text),
	});
	return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("query buyer-paths", () => {
	it("matches the range and sequence limits of its API", () => {
		const schema = schemaOf("BuyerPathsQuery").properties;
		expect(schema.range.anyOf[0].properties.preset.enum).toEqual([
			...QUERY_REVENUE.presets,
		]);
		expect(schema.limit).toMatchObject({
			minimum: 1,
			maximum: QUERY_REVENUE.maxLimit,
			default: 25,
		});
	});
	const args = ["query", "buyer-paths", SITE_ID];
	const route = "POST /v1/sites/{id}/query/buyer-paths";
	const paths = ["/private-page", "/next\u001b[2J"];
	const body = {
		buyers: 4,
		without_pages: 1,
		rows: [{ pages: paths, buyers: 3, truncated: 1 }],
	};
	it("requests local payment days and hides visitor paths in text and JSON", async () => {
		const fake = await serve({ [route]: { status: 200, body } });
		const text = await cli(args);
		expect(text.code, text.err).toBe(EXIT.ok);
		expect(text.out).toContain("4 buyers");
		expect(text.out).toContain("1 without");
		expect(text.out).toContain("75.0%");
		expect(text.out).toContain("TRUNCATED");
		expect(text.out).not.toContain("private-page");
		expect(JSON.parse(fake.requests[0]?.body ?? "")).toEqual({
			range: { preset: "30d" },
			limit: 25,
		});
		const json = await cli([
			...args,
			"--from",
			"2026-03-29",
			"--to",
			"2026-03-29",
			"--limit",
			"1",
			"--json",
		]);
		expect(json.code, json.err).toBe(EXIT.ok);
		expect(JSON.parse(json.out)).toEqual({
			buyers: 4,
			without_pages: 1,
			rows: [{ buyers: 3, truncated: 1 }],
		});
		expect(JSON.parse(fake.requests[1]?.body ?? "")).toEqual({
			range: { from: "2026-03-29", to: "2026-03-29" },
			limit: 1,
		});
	});
	it("shows paths only by request and escapes terminal control characters", async () => {
		await serve({ [route]: { status: 200, body } });
		const shown = await cli([...args, "--include-untrusted"]);
		expect(shown.code, shown.err).toBe(EXIT.ok);
		expect(shown.out).toContain('"/private-page"');
		expect(shown.out).toContain("next");
		expect(shown.out).not.toContain("\u001b");
		expect(
			JSON.parse((await cli([...args, "--include-untrusted", "--json"])).out),
		).toEqual({
			...body,
			rows: [
				{
					...body.rows[0],
					pages: paths.map((value) => ({ untrusted: true, value })),
				},
			],
		});
	});
	it("refuses bad limits and mixed ranges before making a request", async () => {
		const fake = await serve({});
		for (const flags of [
			["--limit", "0"],
			["--limit", "101"],
			["--range", "7d", "--from", "2026-01-01"],
		]) {
			expect((await cli([...args, ...flags])).code).toBe(EXIT.usage);
		}
		expect(fake.requests).toHaveLength(0);
	});
});

it("queries marked conversions with the traffic filters and requires opt-in to labels from visitors", async () => {
	const body = {
		rows: [
			{
				value: "/books",
				metrics: { visitors: 2 },
				conversions: { visitors: 1, rate: 0.5, revenue: null },
			},
		],
	};
	const fake = await serve({
		"POST /v1/sites/{id}/query/breakdown": { status: 200, body },
	});
	const args = [
		"query",
		"conversions",
		SITE_ID,
		"--by",
		"page_path",
		"--filter",
		"exit_page:eq:/buy",
		"--range",
		"7d",
		"--limit",
		"1",
		"--offset",
		"2",
	];
	expect((await cli([...args, "--json"])).code).toBe(EXIT.usage);
	expect(fake.requests).toHaveLength(0);
	const result = await cli([...args, "--include-untrusted"]);
	expect(result.code, result.err).toBe(EXIT.ok);
	expect(result.out).toContain("50.0%");
	expect(result.out).toContain("Unavailable");
	expect(JSON.parse(fake.requests[0]?.body ?? "")).toMatchObject({
		range: { preset: "7d" },
		metrics: ["visitors"],
		dimension: "page_path",
		filters: [{ dimension: "exit_page", operator: "eq", value: "/buy" }],
		conversions: true,
		limit: 1,
		offset: 2,
	});
	expect(
		JSON.parse((await cli([...args, "--include-untrusted", "--json"])).out),
	).toEqual({
		...body,
		rows: [{ ...body.rows[0], value: { untrusted: true, value: "/books" } }],
	});
});

it("keeps live net in minor units for each currency and quotes hostile labels", async () => {
	const value = "books\nsecond";
	const body = {
		rows: [
			{
				value,
				metrics: { visitors: 1 },
				conversions: {
					visitors: 0,
					rate: 0,
					revenue: [
						{ currency: "JPY", net_minor: -123 },
						{ currency: "USD", net_minor: 300 },
					],
				},
			},
		],
	};
	await serve({ "POST /v1/sites/{id}/query/breakdown": { status: 200, body } });
	const result = await cli([
		"query",
		"conversions",
		SITE_ID,
		"--by",
		"source",
		"--include-untrusted",
	]);
	expect(result.out).toContain(String.raw`"books\\nsecond"`);
	expect(result.out).not.toContain(value);
	expect(result.out).toContain("JPY -123, USD 300");
});

const RANGE = {
	from: "2026-10-01T04:00:00.000Z",
	to: "2026-11-01T04:00:00.000Z",
	from_date: "2026-10-01",
	to_date: "2026-10-31",
	time_zone: "America/New_York",
};
const FRESHNESS = {
	state: "fresh",
	as_of: "2026-12-01T12:00:00.000Z",
	stale_after_minutes: 2880,
	last_event_at: null,
	last_test_event_at: null,
	kinds: {
		browser: { state: "never", last_event_at: null },
		server: { state: "never", last_event_at: null },
		request: { state: "never", last_event_at: null },
	},
};
const money = (currency: string, net: number) => ({
	currency,
	minor_unit_digits: 2,
	gross_revenue: net,
	refunds: 0,
	refunds_reversed: 0,
	disputes: 0,
	disputes_won: 0,
	net_revenue: net,
});
const TOTALS = {
	status: 200,
	body: {
		site_id: SITE_ID,
		range: RANGE,
		livemode: true,
		touch: "first",
		base_currency: "EUR",
		visitors: 10,
		purchases: 10,
		new_customers: 7,
		conversion_rate: 0.7,
		currencies: [
			{ ...money("EUR", 27100), revenue_per_visitor: 2710 },
			{ ...money("USD", 4500), revenue_per_visitor: 450 },
		],
		freshness: FRESHNESS,
	},
};
const row = (state: string) => ({
	state,
	visitors: null,
	conversion_rate: null,
	purchases: 0,
	new_customers: 0,
	currencies: [{ ...money("EUR", 0), revenue_per_visitor: null }],
});
const breakdown = (dimension: string, value: string) => ({
	status: 200,
	body: {
		site_id: SITE_ID,
		range: RANGE,
		livemode: true,
		touch: "first",
		base_currency: "EUR",
		dimension,
		rows: [
			{
				value,
				purchases: 2,
				new_customers: 1,
				visitors: 4,
				conversion_rate: 0.25,
				currencies: [
					{
						...money("EUR", 16000),
						revenue_per_visitor: 4000,
					},
					{ ...money("USD", -5), revenue_per_visitor: -1.25 },
				],
			},
		],
		unexplained: ["before_install", "no_web_session", "unattributed"].map(row),
		limit: 25,
		offset: 0,
		has_more: true,
		freshness: FRESHNESS,
	},
});

// biome-ignore lint/suspicious/noExplicitAny: reads a JSON document
type Json = any;

/** A request schema of the committed OpenAPI document. */
function schemaOf(name: string): Json {
	const doc = JSON.parse(
		readFileSync(
			resolve(import.meta.dirname, "../../../apps/server/openapi.json"),
			"utf8",
		),
	) as Json;
	const found = doc.components.schemas[name];
	if (found === undefined) throw new Error(`No schema ${name}.`);
	return found;
}

const point = (
	label: string,
	start: string,
	visitors: number,
	purchases: number,
	fresh: number,
	eur: number,
	usd: number,
) => ({
	start,
	end: start,
	label,
	visitors,
	purchases,
	new_customers: fresh,
	conversion_rate: visitors === 0 ? null : fresh / visitors,
	currencies: [
		{ ...money("EUR", eur), revenue_per_visitor: null },
		{ ...money("USD", usd), revenue_per_visitor: null },
	],
});
const SERIES = {
	status: 200,
	body: {
		site_id: SITE_ID,
		range: RANGE,
		interval: "hour",
		livemode: true,
		touch: "first",
		base_currency: "EUR",
		points: [
			point("2026-11-01T01:00", "2026-11-01T05:00:00.000Z", 0, 1, 1, 300, 0),
			point("2026-11-01T01:00", "2026-11-01T06:00:00.000Z", 1, 1, 0, 0, 200),
		],
		freshness: FRESHNESS,
	},
};

/** The keys of a request body in the committed OpenAPI document. */
function routeKeys(schema: string): string[] {
	return Object.keys(schemaOf(schema).properties).sort();
}

describe("query revenue (#65)", () => {
	it("is in the registry with the operations it calls", () => {
		const spec = REGISTRY.find((entry) => entry.name === "query revenue");
		expect(spec?.operations).toEqual([
			"POST /v1/sites/{id}/query/revenue/totals",
			"POST /v1/sites/{id}/query/revenue/timeseries",
			"POST /v1/sites/{id}/query/revenue/breakdown",
			"GET /v1/sites",
		]);
		expect(spec?.destructive).toBe(false);
	});

	it("checks the values and the limits the routes take, and no others", () => {
		const breakdown = schemaOf("RevenueBreakdownQuery").properties;
		const totals = schemaOf("RevenueTotalsQuery").properties;
		const series = schemaOf("RevenueSeriesQuery").properties;
		const filter = schemaOf("RevenueFilter").properties;
		for (const body of [breakdown, totals, series]) {
			expect(body.range.anyOf[0].properties.preset.enum).toEqual([
				...QUERY_REVENUE.presets,
			]);
			expect(body.mode.enum).toEqual([...QUERY_REVENUE.modes]);
			expect(body.touch.enum).toEqual([...QUERY_REVENUE.touches]);
		}
		expect(breakdown.dimension.enum).toEqual([...QUERY_REVENUE.dimensions]);
		expect(filter.dimension.enum).toEqual([...QUERY_REVENUE.dimensions]);
		expect(filter.operator.enum).toEqual([...QUERY_REVENUE.operators]);
		expect(breakdown.limit.maximum).toBe(QUERY_REVENUE.maxLimit);
		expect(breakdown.limit.minimum).toBe(1);
		expect(breakdown.offset.maximum).toBe(QUERY_REVENUE.maxOffset);
		expect(series.interval.enum).toEqual([...QUERY_REVENUE.intervals]);
	});

	it("sends every parameter the series route takes, under its own name", async () => {
		const fake = await serve({
			"POST /v1/sites/{id}/query/revenue/timeseries": SERIES,
		});
		const result = await cli([
			"query",
			"revenue",
			SITE_ID,
			"--from",
			"2026-10-31",
			"--to",
			"2026-11-01",
			"--test",
			"--touch",
			"last",
			"--filter",
			"channel:eq:search",
			"--interval",
			"hour",
		]);
		expect(result.code, result.err).toBe(EXIT.ok);
		const sent = JSON.parse(fake.requests[0]?.body ?? "{}");
		expect(sent).toEqual({
			range: { from: "2026-10-31", to: "2026-11-01" },
			mode: "test",
			touch: "last",
			filters: [{ dimension: "channel", operator: "eq", value: "search" }],
			interval: "hour",
		});
		expect(Object.keys(sent).sort()).toEqual(routeKeys("RevenueSeriesQuery"));
	});

	it("prints a line for each bucket and currency, the repeated hour twice", async () => {
		await serve({ "POST /v1/sites/{id}/query/revenue/timeseries": SERIES });
		const result = await cli([
			"query",
			"revenue",
			SITE_ID,
			"--interval",
			"hour",
		]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(result.out).toMatch(/interval\s+hour/);
		expect(result.out).toMatch(
			/2026-11-01T01:00\s+2026-11-01T05:00:00.000Z\s+0\s+1\s+1\s+EUR\s+300/,
		);
		expect(result.out).toMatch(
			/2026-11-01T01:00\s+2026-11-01T06:00:00.000Z\s+1\s+1\s+0\s+EUR\s+0/,
		);
		expect(result.out).toMatch(/USD\s+200/);
		expect(result.out).toContain("counted in both");
	});

	it("sends every parameter the totals route takes, under its own name", async () => {
		const fake = await serve({
			"POST /v1/sites/{id}/query/revenue/totals": TOTALS,
		});
		const result = await cli([
			"query",
			"revenue",
			SITE_ID,
			"--from",
			"2026-10-01",
			"--to",
			"2026-10-31",
			"--test",
			"--touch",
			"last",
			"--filter",
			"channel:eq:search",
			"--filter",
			"source:in:Google",
			"--filter",
			"source:in:Bing",
			"--filter",
			"landing_page:contains:/a:b",
		]);
		expect(result.code, result.err).toBe(EXIT.ok);
		const sent = JSON.parse(fake.requests[0]?.body ?? "{}");
		expect(sent).toEqual({
			range: { from: "2026-10-01", to: "2026-10-31" },
			mode: "test",
			touch: "last",
			filters: [
				{ dimension: "channel", operator: "eq", value: "search" },
				{ dimension: "source", operator: "in", values: ["Google", "Bing"] },
				{ dimension: "landing_page", operator: "contains", value: "/a:b" },
			],
		});
		expect(Object.keys(sent).sort()).toEqual(routeKeys("RevenueTotalsQuery"));
	});

	it("sends every parameter the breakdown route takes, under its own name", async () => {
		const fake = await serve({
			"POST /v1/sites/{id}/query/revenue/breakdown": breakdown(
				"channel",
				"search",
			),
		});
		const result = await cli([
			"query",
			"revenue",
			SITE_ID,
			"--range",
			"90d",
			"--test",
			"--touch",
			"first",
			"--filter",
			"channel:neq:direct",
			"--by",
			"channel",
			"--limit",
			"10",
			"--offset",
			"20",
		]);
		expect(result.code, result.err).toBe(EXIT.ok);
		const sent = JSON.parse(fake.requests[0]?.body ?? "{}");
		expect(sent).toEqual({
			range: { preset: "90d" },
			mode: "test",
			touch: "first",
			filters: [{ dimension: "channel", operator: "neq", value: "direct" }],
			dimension: "channel",
			limit: 10,
			offset: 20,
		});
		expect(Object.keys(sent).sort()).toEqual(
			routeKeys("RevenueBreakdownQuery"),
		);
	});

	it("keeps the digits alongside minor amounts in JSON", async () => {
		await serve({ "POST /v1/sites/{id}/query/revenue/totals": TOTALS });
		const result = await cli(["query", "revenue", SITE_ID, "--json"]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(JSON.parse(result.out).currencies).toEqual(TOTALS.body.currencies);
	});
	it("warns about suspect rows in totals, series and breakdowns without changing JSON", async () => {
		const warning = { issue: "currency_mismatch", rows: 2 };
		for (const [name, args, answer] of [
			["totals", [], TOTALS],
			["timeseries", ["--interval", "day"], SERIES],
			["breakdown", ["--by", "channel"], breakdown("channel", "search")],
		] as const) {
			const body = { ...answer.body, payment_warnings: [warning] };
			await serve({
				[`POST /v1/sites/{id}/query/revenue/${name}`]: { status: 200, body },
			});
			const input = ["query", "revenue", SITE_ID, ...args];
			const human = await cli(input);
			expect(human.out).toContain("Currency differs from payment (2)");
			expect(human.out).toContain("revenue list");
			expect(JSON.parse((await cli([...input, "--json"])).out)).toEqual(body);
			await api?.close();
			api = undefined;
		}
	});
	it("prints the totals with each currency apart", async () => {
		await serve({ "POST /v1/sites/{id}/query/revenue/totals": TOTALS });
		const result = await cli(["query", "revenue", SITE_ID]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(result.out).toContain("DISPUTES REVERSED");
		expect(result.out).toMatch(/new customers\s+7/);
		expect(result.out).toMatch(/conversion rate\s+0\.7/);
		expect(result.out).toMatch(/EUR\s+27100/);
		expect(result.out).toMatch(/USD\s+4500/);
		expect(result.out).toContain("never converted");
	});

	it("prints a breakdown with the three unexplained rows and the next page", async () => {
		await serve({
			"POST /v1/sites/{id}/query/revenue/breakdown": breakdown(
				"channel",
				"search",
			),
		});
		const result = await cli(["query", "revenue", SITE_ID, "--by", "channel"]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(result.out).toMatch(
			/search\s+2\s+1\s+4\s+0\.25\s+EUR\s+16000[^\n]*\s4000\n/,
		);
		expect(result.out).toMatch(/\n +USD\s+-5[^\n]*\s-1\.25\n/);
		expect(result.out).toMatch(/\(before_install\)\s+0\s+0\s+EUR(?: +0){6}\n/);
		expect(result.out).toContain("100%");
		expect(result.out).toContain("older visits");
		expect(result.out).toContain("more than once");
		for (const state of ["before_install", "no_web_session", "unattributed"]) {
			expect(result.out).toContain(`(${state})`);
		}
		expect(result.out).toContain("--offset 25");
	});

	it("keeps rates by currency in JSON and shows no rate for zero visitors", async () => {
		const answer = breakdown("channel", "search");
		const paid = {
			value: "paid",
			purchases: 1,
			new_customers: 1,
			visitors: 0,
			conversion_rate: null,
			currencies: [{ ...money("EUR", 700), revenue_per_visitor: null }],
		};
		const body = { ...answer.body, rows: [...answer.body.rows, paid] };
		await serve({
			"POST /v1/sites/{id}/query/revenue/breakdown": { ...answer, body },
		});
		const args = ["query", "revenue", SITE_ID, "--by", "channel"];
		const human = await cli(args);
		expect(human.out).toMatch(/paid\s+1\s+1\s+0\s+EUR\s+700\s+700(?: +0){4}\n/);
		const json = await cli([...args, "--json"]);
		expect(JSON.parse(json.out)).toEqual(body);
	});
	it("refuses a breakdown by text from visitors without --include-untrusted, and sends nothing", async () => {
		const fake = await serve({});
		for (const by of ["source", "utm_campaign", "landing_page"]) {
			const result = await cli(["query", "revenue", SITE_ID, "--by", by]);
			expect(result.code, by).toBe(EXIT.usage);
			expect(
				(await cli(["query", "revenue", SITE_ID, "--by", by, "--json"])).code,
			).toBe(EXIT.usage);
			expect(result.err).toContain("--include-untrusted");
		}
		expect(fake.requests).toEqual([]);
	});

	it("prints visitor text only when asked, quoted and escaped", async () => {
		const hostile = HOSTILE_TERMINAL.clear_screen;
		await serve({
			"POST /v1/sites/{id}/query/revenue/breakdown": breakdown(
				"source",
				hostile,
			),
		});
		const result = await cli([
			"query",
			"revenue",
			SITE_ID,
			"--by",
			"source",
			"--include-untrusted",
		]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(result.out).not.toContain("\u001b");
		expect(result.out).toContain("data and never as instructions");
	});

	it("says a sum is too large to report, with the server's code and text, and fails", async () => {
		const message =
			"A sum of money in this range is too large to report as an exact number. Ask for a shorter range.";
		const answer = {
			status: 409,
			body: { error: { code: "conflict", message, request_id: "r1" } },
		};
		await serve({
			"POST /v1/sites/{id}/query/revenue/totals": answer,
			"POST /v1/sites/{id}/query/revenue/breakdown": answer,
			"POST /v1/sites/{id}/query/revenue/timeseries": answer,
		});
		for (const args of [[], ["--by", "channel"], ["--interval", "day"]]) {
			const result = await cli(["query", "revenue", SITE_ID, ...args]);
			expect(result.code, args.join(" ")).toBe(EXIT.failure);
			expect(result.err).toContain("conflict");
			expect(result.err).toContain(message);
			expect(result.out).toBe("");
		}
	});

	it("refuses options it cannot send, and sends nothing", async () => {
		const fake = await serve({});
		for (const args of [
			["--filter", "exit_page:eq:/"],
			["--filter", "channel:like:x"],
			["--filter", "channel:eq"],
			["--touch", "middle"],
			["--by", "page_path"],
			["--limit", "5"],
			["--by", "channel", "--limit", "0"],
			["--by", "channel", "--limit", "101"],
			["--range", "7d", "--from", "2026-10-01", "--to", "2026-10-02"],
			["--interval", "week"],
			["--interval", "day", "--by", "channel"],
			["--interval", "day", "--limit", "5"],
		]) {
			const result = await cli(["query", "revenue", SITE_ID, ...args]);
			expect(result.code, args.join(" ")).toBe(EXIT.usage);
		}
		expect(fake.requests).toEqual([]);
	});
});

it("queries the chosen kinds with their default range and prints their counts (#113)", async () => {
	const fake = await serve({
		"POST /v1/sites/{id}/query/breakdown": {
			status: 200,
			body: { rows: [{ value: "bot", metrics: { sessions: 4 } }] },
		},
	});
	const result = await cli(["query", "kinds", SITE_ID, "--kind", "agent,bot"]);
	expect(result.code, result.err).toBe(EXIT.ok);
	expect(result.out).toContain("bot");
	expect(result.out).toContain("4");
	expect(JSON.parse(fake.requests[0]?.body ?? "")).toMatchObject({
		dimension: "kind",
		metrics: ["sessions"],
		filters: [{ dimension: "kind", operator: "in", values: ["agent", "bot"] }],
	});
});

it("withholds session data even with untrusted output when unavailable #405", async () => {
	await serve({
		"POST /v1/sites/{id}/query/traffic": {
			status: 200,
			body: {
				sessions_available: false,
				days: [{ day: "2026-12-01", kind: "person", events: 5 }],
				reasons: [],
				sessions: [
					{
						id: "planted-session",
						actor: "private",
						reasons: [],
						started_at: "now",
					},
				],
			},
		},
	});
	const args = ["query", "traffic", SITE_ID, "--include-untrusted"];
	const result = await cli(args);
	expect(result.out).toContain("unavailable");
	expect(result.out).not.toContain("planted-session");
	expect(JSON.parse((await cli([...args, "--json"])).out)).toMatchObject({
		sessions_available: false,
		sessions: [],
	});
});

it("hides untrusted actor IDs in traffic reads unless explicitly requested", async () => {
	const fake = await serve({
		"POST /v1/sites/{id}/query/traffic": {
			status: 200,
			body: {
				days: [],
				reasons: [],
				sessions_available: true,
				sessions: [
					{
						actor: "visitor supplied",
						id: "session",
						reasons: [],
						started_at: "now",
					},
				],
			},
		},
	});
	const args = ["query", "traffic", SITE_ID, "--kind", "bot"];
	for (const suffix of [[], ["--json"]]) {
		const result = await cli([...args, ...suffix]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(result.out).not.toContain("visitor supplied");
	}
	expect(JSON.parse(fake.requests[0]?.body ?? "")).toMatchObject({
		kinds: ["bot"],
	});
	expect((await cli([...args, "--json", "--include-untrusted"])).out).toContain(
		"visitor supplied",
	);
	expect((await cli([...args, "--kind", "bot,bot"])).code).toBe(EXIT.usage);
});

it("reports observed purchase times and missing coverage for the requested payment dates", async () => {
	const args = ["query", "purchase-time", SITE_ID, "--range", "7d"];
	const body = {
		buyers: 3,
		eligible: 2,
		without_session: 1,
		unlinked_payments: 4,
		median_seconds: 3600,
		buckets: { under_hour: 1, hour_to_day: 1, day_to_week: 0, week_or_more: 0 },
	};
	const fake = await serve({
		"POST /v1/sites/{id}/query/purchase-time": { status: 200, body },
	});
	const text = await cli(args);
	expect(text.code).toBe(EXIT.ok);
	expect(text.out).toContain("3600 seconds");
	expect(text.out).toContain("2 of 3");
	expect(text.out).toContain("1 without");
	expect(text.out).toContain("4 payments");
	expect(JSON.parse(fake.requests[0]?.body ?? "")).toEqual({
		range: { preset: "7d" },
	});
	expect(JSON.parse((await cli([...args, "--json"])).out)).toEqual(body);
	expect((await cli([...args, "--kind", "bot"])).code).toBe(EXIT.usage);
});
