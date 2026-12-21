import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { run } from "./run.js";
import { type FakeApi, type Routes, startFakeApi } from "./testing/fake-api.js";
import { actorsFixture, journeyFixture } from "./testing/fixtures.js";
import { fakeApiKey } from "./testing/secrets.js";

const site = randomUUID(),
	key = fakeApiKey();
let api: FakeApi;
const route = (name: string) => `POST /v1/sites/{id}/query/${name}`;
const ok = (body: unknown) => ({ status: 200, body });
async function serve(routes: Routes) {
	api = await startFakeApi(routes);
}
afterEach(async () => await api?.close());
async function query(command: string, ...args: string[]) {
	const out: string[] = [],
		err: string[] = [];
	const code = await run(["query", command, site, ...args], {
		env: { METRICS_URL: api.url, METRICS_API_KEY: key },
		out: (value) => out.push(value),
		err: (value) => err.push(value),
	});
	return { code, out: out.join("\n"), err: err.join("\n") };
}
const wrap = (value: string) => ({ untrusted: true, value });
// The literal #19 demo's script_tag, formula_equals and unicode_rtl_override cases.
const hostile = "<script>alert(1)</script>",
	host = `${hostile}.example`,
	name = "=1+1",
	bidi = "invoice\u202egpj.exe";
const range = actorsFixture().range;
const liveRoute = "GET /v1/sites/{id}/query/live";
const liveCount = {
	site_id: site,
	visitors: 4,
	window_seconds: 300,
	since: "2026-10-28T09:55:00.000Z",
	until: "2026-10-28T10:00:00.000Z",
};
it("reads Live without a date range and requests countries only on demand", async () => {
	const country_lookup = {
		month: "2026-05",
		status: "stale",
		attribution_url: "https://db-ip.com",
	};
	const countries = [
		{ country: "SE", visitors: 3, recent: 2 },
		{ country: null, visitors: 1, recent: 0 },
	];
	await serve({
		[liveRoute]: (r) =>
			ok(
				r.query.has("countries")
					? { ...liveCount, countries, country_lookup }
					: liveCount,
			),
	});
	const totals = await query("live");
	expect(totals.code).toBe(0);
	expect(totals.out).toContain("4");
	expect(api.requests[0]?.query.size).toBe(0);
	const result = await query(
		"live",
		"--countries",
		"--kind",
		"person,agent",
		"--json",
	);
	expect(result.code).toBe(0);
	expect(JSON.parse(result.out)).toEqual({
		...liveCount,
		countries,
		country_lookup,
	});
	expect(api.requests[1]?.query.get("kinds")).toBe("person,agent");
	expect(api.requests[1]?.query.get("countries")).toBe("true");
	const text = await query("live", "--countries");
	expect(text.out).toMatch(/SE +3 +2/);
	expect(text.out).toMatch(/Unknown +1 +0/);
	expect((await query("live", "--kind", "person,person")).code).toBe(2);
	expect((await query("live", "--range", "7d")).code).toBe(2);
	expect(api.requests).toHaveLength(3);
});
it.each([
	{ site_id: randomUUID() },
	{ since: "2026-10-28T09:00:00.000Z" },
	{ visitors: -1 },
	{ window_seconds: 900 },
])("rejects a Live count outside the requested scope (%#)", async (invalid) => {
	await serve({ [liveRoute]: ok({ ...liveCount, ...invalid }) });
	expect((await query("live", "--json")).code).toBe(1);
});
it.each([
	{ countries: undefined },
	{ countries: [{ country: hostile, visitors: 4, recent: 1 }] },
	{ countries: [{ country: "SE", visitors: 4, recent: 5 }] },
	{ countries: [{ country: "SE", visitors: 2, recent: 1 }] },
])(
	"fails closed on absent or invalid live geography (%#)",
	async ({ countries }) => {
		await serve({ [liveRoute]: ok({ ...liveCount, countries }) });
		const result = await query("live", "--countries", "--json");
		expect(result.code).toBe(1);
		expect(result.out + result.err).not.toContain(hostile);
	},
);
const history = {
	mode: "combined",
	source: host,
	dataset_id: randomUUID(),
	api: "v2",
	cutoff: "2026-11-12",
	days: [
		{
			date: "2026-11-10",
			origin: "imported",
			report: "day",
			coverage: "missing",
			imports: "unknown",
			reason: "missing_coverage",
		},
		{
			date: "2026-11-11",
			origin: "imported",
			report: "day",
			coverage: "empty",
			imports: "excluded",
		},
		{
			date: "2026-11-12",
			origin: "native",
			report: null,
			coverage: "native",
			imports: null,
		},
	],
	unsupported: [{ metric: "visitors", reason: "distinct_scope" }],
	components: [],
};
it("reports native totals and mixed series without turning missing into zero, including comparison #100", async () => {
	const series = {
		range,
		history,
		interval: "day",
		points: [
			{ label: "2026-11-10", metrics: { visitors: null } },
			{ label: "2026-11-11", metrics: { visitors: 0 } },
		],
	};
	await serve({
		[route("totals")]: ok({ range, metrics: { visitors: 4 } }),
		[route("timeseries")]: ok({ ...series, comparison: series }),
	});
	expect((await query("overview")).code).toBe(0);
	expect(JSON.parse(api.requests[0]?.body ?? "")).toMatchObject({
		history: "native",
		filters: [],
	});
	const args = ["--interval", "day", "--compare", "--history", "combined"];
	const text = await query("overview", ...args);
	expect(text.out).toMatch(/2026-11-10 +unavailable/i);
	expect(text.out).toMatch(/2026-11-11 +0/);
	for (const word of [
		"missing",
		"empty",
		"native",
		"distinct_scope",
		"imported",
		"2026-11-12",
	])
		expect(text.out).toContain(word);
	const json = await query("overview", ...args, "--json");
	expect(json.out + text.out).not.toContain(hostile);
	expect(JSON.parse(json.out)).toMatchObject({
		history: { days: history.days },
		comparison: { history: { days: history.days } },
		points: series.points,
	});
	const shown = JSON.parse(
		(await query("overview", ...args, "--json", "--include-untrusted")).out,
	);
	expect(shown.history.source).toEqual(wrap(host));
	expect(shown.comparison.history.source).toEqual(wrap(host));
	expect(JSON.parse(api.requests[1]?.body ?? "")).toMatchObject({
		history: "combined",
		interval: "day",
		compare: true,
	});
});
it.each(["pages", "sources", "events"])(
	"narrows %s rows by default and wraps labels from visitors #100",
	async (command) => {
		const value = command === "events" ? name : hostile;
		const rows = [
			{ value, metrics: { visitors: 2, events: 2 }, declared: false },
			{ value: bidi, metrics: { visitors: 1, events: 1 } },
			...(command === "events"
				? [{ value: "signup", declared: true, metrics: { events: 3 } }]
				: []),
		];
		await serve({ [route("breakdown")]: ok({ range, rows }) });
		const opt = command === "sources" ? ["--by", "source"] : [];
		for (const suffix of [[], ["--json"]]) {
			const result = await query(command, ...opt, ...suffix);
			expect(result.code, result.err).toBe(0);
			expect(result.out).not.toContain(value);
			expect(result.out).not.toContain("invoice");
			if (command === "events") expect(result.out).toContain("signup");
			if (command === "events" && suffix.length)
				expect(JSON.parse(result.out).rows).toHaveLength(1);
		}
		const shown = await query(command, ...opt, "--include-untrusted", "--json");
		expect(JSON.parse(shown.out).rows[0].value).toEqual(wrap(value));
		const text = await query(command, ...opt, "--include-untrusted");
		expect(text.out).toContain("invoice");
		expect(text.out).toContain("untrusted");
		expect(text.out).not.toContain("\u202e");
	},
);
it("withholds ranking gaps with evidence and still shows unavailable pages #100", async () => {
	await serve({
		[route("breakdown")]: ok({
			history: { ...history, mode: "imported" },
			rows: [],
			range,
		}),
	});
	const answer = await query(
		"pages",
		"--history",
		"imported",
		"--filter",
		"source:eq:search",
	);
	expect(answer.out).toMatch(/unavailable/i);
	expect(answer.out).not.toMatch(/no (rows|pages)/i);
	expect(JSON.parse(api.requests[0]?.body ?? "")).toMatchObject({
		history: "imported",
		filters: [{ dimension: "source", operator: "eq", value: "search" }],
	});
});
it("filters funnels, labels the counting unit and preserves null transitions #100", async () => {
	const steps = [
		{ actors: 4, conversion: null, drop_off: null, median_seconds: null },
		{ actors: 2, conversion: 0.5, drop_off: 2, median_seconds: 5 },
	];
	await serve({
		[route("funnel")]: ok({
			range,
			slug: "join",
			counting_unit: "session",
			steps,
			overall_conversion: 0.5,
			rows: [{ value: hostile, steps }],
		}),
	});
	const args = ["join", "--kind", "agent,bot", "--by", "source"];
	const read = await query("funnel", ...args);
	expect(read.out).toContain("session");
	expect(read.out).toContain("50");
	expect(read.out).not.toContain(hostile);
	expect(JSON.parse(api.requests[0]?.body ?? "")).toMatchObject({
		slug: "join",
		filters: [{ dimension: "kind", operator: "in", values: ["agent", "bot"] }],
	});
	const shown = JSON.parse(
		(await query("funnel", ...args, "--include-untrusted", "--json")).out,
	);
	expect(shown.rows[0].value).toEqual(wrap(hostile));
	expect(shown.steps).toEqual(steps);
});
it("hides free-form ids, first sources and reversible account cursors in visitor reports #100", async () => {
	const actors = actorsFixture({ next_cursor: "opaque.with-id" });
	actors.rows.splice(1);
	const first = actors.rows[0];
	if (!first?.first_source) throw Error();
	first.actor = hostile;
	first.first_source.source = bidi;
	await serve({ [route("actors")]: ok(actors) });
	const result = await query("visitors", "--json");
	expect(result.code, result.err).toBe(0);
	expect(JSON.parse(result.out)).toMatchObject({
		has_more: true,
		rows: [{ sessions: 2 }],
	});
	expect(result.out).not.toMatch(/script|invoice|opaque/);
	const shown = JSON.parse(
		(await query("visitors", "--include-untrusted", "--json")).out,
	);
	expect(shown.rows[0]).toMatchObject({
		actor: wrap(hostile),
		first_source: { source: wrap(bidi) },
	});
	expect(shown.next_cursor).toEqual(wrap("opaque.with-id"));
	expect((await query("visitors")).out).not.toMatch(/script|invoice|opaque/);
});
it("narrows steps, declared type, length, traits and every text field in a journey #100", async () => {
	const journey = journeyFixture({ actor: hostile });
	const [session, server] = journey.items;
	if (session?.kind !== "session" || server?.kind !== "server_event")
		throw Error();
	session.referrer_host = host;
	const event = session.steps[1];
	if (!event) throw Error();
	event.properties.push(
		{ key: "title", value: hostile, declared: true },
		{ key: "long", value: "s".repeat(501), declared: true },
	);
	server.name = name;
	const bot = { ...server, actor_kind: "bot", name: "robot", declared: true };
	await serve({
		[route("journey")]: ok({ ...journey, items: [...journey.items, bot] }),
	});
	for (const suffix of [[], ["--json"]]) {
		const result = await query("journey", "subject", ...suffix);
		expect(result.code, result.err).toBe(0);
		expect(result.out).toContain("signup");
		expect(result.out).not.toMatch(/script|1\+1|word|u-alice|robot|ssssss/);
	}
	const clean = JSON.parse((await query("journey", "subject", "--json")).out);
	expect(clean.items).toHaveLength(1);
	expect(clean.items[0].steps[1].properties).toContainEqual({
		key: "trial",
		value: true,
		declared: true,
	});
	const shown = JSON.parse(
		(await query("journey", "subject", "--include-untrusted", "--json")).out,
	);
	expect(shown.items[0].referrer_host).toEqual(wrap(host));
	expect(shown.items[0].link.user).toEqual(wrap("u-alice"));
	expect(shown.items[1].name).toEqual(wrap(name));
	expect(shown.items[0].steps[1].properties).toContainEqual({
		key: wrap("secret-key-word"),
		value: 1,
		declared: false,
	});
	expect(shown.items[0].steps[1].properties).toContainEqual({
		key: "title",
		value: wrap(hostile),
		declared: true,
	});
	expect(shown.traits[0].value).toEqual(wrap("trait-browser-word"));
	expect(JSON.stringify(shown)).not.toContain("s".repeat(501));
	const filtered = await query("journey", "subject", "--kind", "bot");
	expect(filtered.out).toContain("robot");
	expect(filtered.out).not.toContain("signup");
});
it("wraps existing path, source and actor values one by one on explicit request #100", async () => {
	await serve({
		[route("buyer-paths")]: ok({ rows: [{ pages: [hostile, bidi] }] }),
		[route("revenue/breakdown")]: ok({ rows: [{ value: hostile }] }),
		[route("breakdown")]: ok({ rows: [{ value: hostile }] }),
		[route("traffic")]: ok({
			sessions_available: true,
			sessions: [{ actor: hostile }],
		}),
	});
	const opts = ["--include-untrusted", "--json"];
	for (const command of ["conversions", "revenue"]) {
		const data = await query(command, "--by", "source", ...opts);
		expect.soft(JSON.parse(data.out).rows[0].value).toEqual(wrap(hostile));
	}
	expect
		.soft(JSON.parse((await query("buyer-paths", ...opts)).out).rows[0].pages)
		.toEqual([wrap(hostile), wrap(bidi)]);
	expect
		.soft(JSON.parse((await query("traffic", ...opts)).out).sessions[0].actor)
		.toEqual(wrap(hostile));
});
it("refuses bad input and unsupported money kind, before any request #100", async () => {
	await serve({});
	for (const flags of [
		["pages", "--kind", "person,person"],
		["overview", "--interval", "wrong"],
		["events", "--limit", "0"],
		["visitors", "--limit", "101"],
		["journey", "invalid", "--type", "visitor"],
		["funnel", "../name"],
		["revenue", "--kind", "agent"],
		["buyer-paths", "--kind", "bot"],
	]) {
		const [command, ...args] = flags;
		expect((await query(command ?? "", ...args)).code).toBe(2);
	}
	expect(api.requests).toHaveLength(0);
});
it("passes read-key scope failures through without data #100", async () => {
	await serve({
		[route("totals")]: {
			status: 403,
			body: {
				error: {
					code: "forbidden",
					message: "Forbidden.",
					request_id: "local",
				},
			},
		},
	});
	const read = await query("overview", "--json");
	expect(read.code).toBe(1);
	expect(read.out).toBe("");
	expect(api.requests[0]?.headers.authorization === `Bearer ${key}`).toBe(true);
});
it("selects additive history rankings and refuses missing or mismatched evidence #100", async () => {
	await serve({
		[route("breakdown")]: ok({
			rows: [{ value: "search", metrics: { pageviews: 4 } }],
			history,
		}),
		[route("totals")]: ok({ metrics: { visitors: 1 }, range }),
	});
	const page = await query(
		"pages",
		"--history",
		"combined",
		"--metric",
		"pageviews",
		"--json",
	);
	expect(page.code, page.err).toBe(0);
	expect(page.out).not.toContain("search");
	expect(JSON.parse(api.requests[0]?.body ?? "")).toMatchObject({
		metrics: ["pageviews"],
	});
	for (const command of ["pages", "overview"]) {
		const stale = await query(command, "--history", "imported", "--json");
		expect(stale.code).toBe(1);
		expect(stale.out).toBe("");
		expect(stale.err).toContain("coverage");
	}
});
it("defaults every kind-aware ranking to people and validates kind inputs #100", async () => {
	await serve({ [route("breakdown")]: ok({ rows: [] }) });
	for (const name of ["kinds", "conversions", "pages"]) {
		const valid = await query(name, "--kind", "agent,bot", "--json");
		expect(valid.code, valid.err).toBe(0);
		expect(JSON.parse(api.requests.at(-1)?.body ?? "").filters).toContainEqual({
			dimension: "kind",
			operator: "in",
			values: ["agent", "bot"],
		});
	}
	expect((await query("kinds", "--json")).code).toBe(0);
	expect(JSON.parse(api.requests.at(-1)?.body ?? "").filters).toContainEqual({
		dimension: "kind",
		operator: "in",
		values: ["person"],
	});
});
it("stops an actor page from leaking unmarked ids or a source disguised as a known kind #100", async () => {
	const actor = actorsFixture();
	for (const row of actor.rows) {
		row.actor = "a".repeat(32);
		row.first_source = { channel: "direct", source: "person" };
	}
	await serve({ [route("actors")]: ok(actor) });
	const data = JSON.parse((await query("visitors", "--json")).out);
	for (const row of data.rows) {
		expect(row).not.toHaveProperty("actor");
		expect(row.first_source).not.toHaveProperty("source");
	}
});
it("sends public resource filters and shows partial ownership coverage #100", async () => {
	const mapped = { ...history, allocation: "mapped_only" };
	await serve({
		[route("totals")]: ok({ range, history: mapped, metrics: { events: 4 } }),
	});
	const args = [
		"--metrics",
		"events",
		"--filter",
		"event_name:eq:outbound_click",
		"--page-id",
		"p_one",
		"--link-id",
		"l_go",
		"--history",
		"combined",
	];
	const text = await query("overview", ...args);
	expect(text.code, text.err).toBe(0);
	expect(text.out).toContain("mapped_only");
	expect(JSON.parse(api.requests[0]?.body ?? "")).toMatchObject({
		filters: [
			{ dimension: "event_name", operator: "eq", value: "outbound_click" },
			{
				dimension: "event_property",
				property_key: "page_id",
				operator: "eq",
				value: "p_one",
			},
			{
				dimension: "event_property",
				property_key: "link_id",
				operator: "eq",
				value: "l_go",
			},
		],
	});
	expect(
		(await query("overview", "--page-id", "someone@example.test")).code,
	).toBe(2);
	expect(api.requests).toHaveLength(1);
});
it("keeps ranks of suppressed event rows and only offers a reachable page #100", async () => {
	const rows = [
		{ value: name, metrics: { events: 7 }, declared: false },
		{ value: "signup", metrics: { events: 6 }, declared: true },
	];
	await serve({ [route("breakdown")]: ok({ rows, has_more: true }) });
	const penultimate = await query("events", "--offset", "970", "--limit", "25");
	expect(penultimate.out).toMatch(/972 +signup/);
	expect(penultimate.out).toContain("--offset 995 --limit 5");
	const last = await query("events", "--offset", "975", "--limit", "25");
	expect(last.out).not.toContain("offset 1000");
	expect(last.out).toMatch(/narrow/i);
});
it("opts into marked visitor counts on totals and local buckets (#529)", async () => {
	const period = {
		metrics: { visitors: 2 },
		conversions: { visitors: 1, rate: 0.5 },
	};
	await serve({
		[route("totals")]: () => ok({ range, ...period }),
		[route("timeseries")]: () =>
			ok({ range, points: [{ label: "day", ...period }] }),
	});
	expect((await query("overview", "--conversions")).out).toContain("CONVERTED");
	const answer = await query(
		"overview",
		"--interval",
		"day",
		"--conversions",
		"--json",
	);
	expect(JSON.parse(answer.out).points[0].conversions).toEqual(
		period.conversions,
	);
	for (const req of api.requests)
		expect(JSON.parse(req.body)).toMatchObject({ conversions: true });
	expect(
		(await query("overview", "--metrics", "sessions", "--conversions")).code,
	).toBe(2);
});
it("requires explicit untrusted JSON for event details and wraps property keys and values (#59)", async () => {
	const details = {
		actors: 2,
		properties: [
			{ key: name, count: 2, values: [{ value: hostile, count: 2 }] },
		],
	};
	await serve({
		[route("breakdown")]: ok({
			range,
			rows: [
				{ value: "signup", declared: true, metrics: { events: 2 }, details },
			],
		}),
	});
	expect((await query("events", "--json")).out).not.toContain(hostile);
	expect((await query("events", "--details", "--json")).code).toBe(2);
	expect((await query("events", "--details", "--include-untrusted")).code).toBe(
		2,
	);
	const result = await query(
		"events",
		"--details",
		"--include-untrusted",
		"--json",
	);
	expect(result.code).toBe(0);
	expect(JSON.parse(result.out).rows[0].details).toEqual({
		actors: 2,
		properties: [
			{
				key: wrap(name),
				count: 2,
				values: [{ value: wrap(hostile), count: 2 }],
			},
		],
	});
});
