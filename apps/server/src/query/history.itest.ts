import { resolve } from "node:path";
import { normalizeTrackingPlan } from "@folkstats/core";
import { Kysely, PostgresDialect } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "../app.js";
import { runMigrations } from "../db/migrate.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { historyBreakdown } from "../store/pg-history-query.js";
import { PgHistoryStore } from "../store/pg-history-store.js";
import { PgKeyStore } from "../store/pg-key-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import { PgTrackingPlanStore } from "../store/pg-tracking-plan-store.js";
import { serveApp, testKey, testOptions } from "../test-helpers.js";
import { eventsOf, SESSIONS } from "../testing/query-fixture.js";
import { useScratchDatabase } from "../testing/scratch.js";

const scratch = useScratchDatabase();
const first = "2026-10-24",
	day = "2026-10-25",
	cutoff = "2026-10-26",
	zone = "Europe/Stockholm";
const one = { from: day, to: day },
	both = { from: day, to: cutoff };
let site: string, other: string, revision: string;
let secondKey: string;
let key: string, port: number, close: () => Promise<void>;
const views = (visitors: number, pageviews: number, ...labels: string[]) => ({
	visitors,
	pageviews,
	visits: visitors,
	labels,
});
const click = (visitors: number, events: number, ...labels: string[]) => ({
	visitors,
	events,
	labels,
});
const eq = (dimension: string, value: string) => ({
	dimension,
	value,
	operator: "eq",
});
const property = (property_key: string, value: string) => ({
	...eq("event_property", value),
	property_key,
});
const page = eq("page_path", "/fern"),
	outbound = eq("event_name", "outbound_click");
const metrics = ["visitors", "pageviews"];

beforeAll(async () => {
	const { pool } = scratch();
	await runMigrations({
		pool,
		directory: resolve(import.meta.dirname, "../../../../db/migrations"),
	});
	const sites = new PgSiteStore(pool),
		store = new PgEventStore(pool),
		keys = new PgKeyStore(pool),
		history = new PgHistoryStore(pool);
	const create = (slug: string) =>
		sites.create({
			slug,
			name: slug,
			hostnames: [`${slug}.test`],
			baseCurrency: "USD",
			timeZone: zone,
			settings: { analytics_mode: "extended" },
		});
	const a = await create("fern");
	site = a.id;
	other = (await create("other")).id;
	secondKey = (await testKey(keys, { scopes: ["read"], siteId: other })).key;
	key = (await testKey(keys, { scopes: ["read"], siteId: site })).key;
	await store.ensurePartitions(new Date("2026-10-01"), new Date("2026-11-01"));
	const source = SESSIONS[0]?.source;
	if (!source) throw new Error("Missing session fixture.");
	// Stockholm returns to standard time on Oct 25. The last second of
	// that 25-hour day belongs only to Plausible in combined mode.
	const native = [
		"2026-10-25T22:59:59Z",
		"2026-10-25T23:00:00Z",
		"2026-10-25T23:10:00Z",
	];
	await store.insertBatch(
		native.flatMap((at, i) =>
			eventsOf(a, {
				site: "A",
				n: i + 1,
				visitor: i + 1,
				source: { ...source, source: i === 1 ? "Alpha" : "Zulu" },
				events: [
					{ at, type: "pageview", path: "/fern", props: { page_id: "p_01" } },
					{
						at,
						type: "event",
						name: "outbound_click",
						path: "/fern",
						props: {
							page_id: "p_01",
							link_id: "l_01",
							...(i === 2 ? {} : { destination: "old.test/item" }),
						},
					},
				],
			}),
		),
	);
	const plan = "a".repeat(64);
	const chunks = [
		{ report: "total", day: null, rows: [views(8, 21)] },
		{ report: "day", day: first, rows: [views(5, 9)] },
		{ report: "day", day, rows: [views(6, 12)] },
		{ report: "page", day, rows: [views(5, 10, "/fern"), views(1, 2, "/old")] },
		{
			report: "source",
			day,
			rows: [views(4, 6, "Other"), views(3, 6, "Alpha")],
		},
		{ report: "device", day, rows: [views(6, 12, "Desktop")] },
		{
			report: "page_source",
			day,
			rows: [
				views(2, 3, "/fern", "Alpha"),
				views(2, 4, "/fern", "Beta"),
				views(2, 3, "/fern", "Zulu"),
				views(1, 2, "/old", "Other"),
			],
		},
		{ report: "page_country", day, rows: [views(5, 10, "/fern", "SE")] },
		{ report: "goal", day, rows: [click(2, 4, "Signup")] },
		{
			report: "page_destination",
			day,
			rows: [
				click(2, 3, "/fern", "old.test/item"),
				click(2, 5, "/fern", "example.test/url"),
				click(1, 2, "/old", "old.test/item"),
			],
		},
	];
	revision = await history.begin(site, {
		source: "old.test",
		api: "v2",
		zone,
		from: first,
		to: day,
		cutoff,
		plan,
		slices: [
			...chunks.map((c) => ({
				report: c.report,
				day: c.day,
				rows: c.rows.length,
				coverage: "complete",
				imports: "excluded",
			})),
			{
				report: "page_source",
				day: first,
				rows: 0,
				coverage: "missing",
				imports: "unknown",
			},
			{
				report: "country",
				day: first,
				rows: 0,
				coverage: "empty",
				imports: "excluded",
			},
		],
	});
	for (const c of chunks)
		await history.stage(site, revision, { ...c, index: 0 });
	await history.activate(site, revision, plan);
	const server = await serveApp(
		createApp(
			testOptions({
				dashboardOrigin: "http://127.0.0.1:9",
				planStore: new PgTrackingPlanStore(pool),
				sites,
				store,
				keys,
				now: () => new Date("2026-10-26T14:00:00Z"),
			}),
		),
	);
	port = server.port;
	close = server.close;
});
afterAll(async () => {
	await close?.();
});

async function request(path: string, params: object, id = site, auth = key) {
	return fetch(`http://127.0.0.1:${port}/v1/sites/${id}/query/${path}`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${auth}`,
			"content-type": "application/json",
		},
		body: JSON.stringify({
			metrics,
			range: one,
			history: "combined",
			...params,
		}),
	});
}
async function query(path: string, params: object = {}) {
	const result = await request(path, params);
	expect(result.status).toBe(200);
	return JSON.parse(await result.text());
}

it("cuts one source per local day across fallback, including comparison days", async () => {
	const answer = await query("timeseries", { range: both, compare: true });
	expect(answer.interval).toBe("day");
	expect(answer.points).toEqual([
		{
			start: "2026-10-24T22:00:00.000Z",
			end: "2026-10-25T23:00:00.000Z",
			label: day,
			metrics: { visitors: 6, pageviews: 12 },
		},
		{
			start: "2026-10-25T23:00:00.000Z",
			end: "2026-10-26T23:00:00.000Z",
			label: cutoff,
			metrics: { visitors: 2, pageviews: 2 },
		},
	]);
	expect(answer.history).toMatchObject({
		mode: "combined",
		dataset_id: revision,
		source: "old.test",
		api: "v2",
		cutoff,
		days: [
			{
				date: day,
				origin: "imported",
				report: "day",
				coverage: "complete",
				imports: "excluded",
			},
			{ date: cutoff, origin: "native", coverage: "native" },
		],
	});
	expect(answer.comparison.points[0].metrics).toEqual({
		visitors: null,
		pageviews: null,
	});
	expect(answer.comparison.points[1].metrics).toEqual({
		visitors: 5,
		pageviews: 9,
	});
	expect(answer.comparison.history.days[0].reason).toBe("missing_coverage");
});

it.each([7, 30])(
	"keeps gaps in the %d day trend and withholds an incomplete sum",
	async (n) => {
		const range = { preset: `${n}d` };
		const trend = await query("timeseries", { range });
		expect(trend.points).toHaveLength(n);
		expect(trend.history.days).toHaveLength(n);
		expect(trend.points.at(-4).metrics.pageviews).toBeNull();
		expect(trend.points.at(-3).metrics.pageviews).toBe(9);
		expect(trend.points.at(-1).metrics.pageviews).toBe(2);
		expect((await query("totals", { range })).metrics.pageviews).toBeNull();
	},
);

it("uses the exact period only, never adding daily visitors or blending bounce rates", async () => {
	const exact = await query("totals", { range: { from: first, to: day } });
	expect(exact.metrics).toEqual({ visitors: 8, pageviews: 21 });
	expect(exact.history.days[0].report).toBe("total");
	const mixed = await query("totals", {
		range: { from: first, to: cutoff },
		metrics: [...metrics, "bounce_rate", "sessions", "events"],
	});
	expect(mixed.metrics).toEqual({
		visitors: null,
		pageviews: 23,
		bounce_rate: null,
		sessions: null,
		events: null,
	});
	expect(mixed.history.unsupported).toContainEqual({
		metric: "visitors",
		reason: "distinct_scope",
	});
	expect(mixed.history.components).toMatchObject([
		{ origin: "imported", metrics: { visitors: 8, pageviews: 21 } },
		{ origin: "native", metrics: { visitors: 2, pageviews: 2 } },
	]);
	const partial = await query("totals", { range: both });
	expect(partial.metrics).toEqual({ visitors: null, pageviews: 14 });
	expect(partial.history.components[0].metrics.visitors).toBe(6);
});

it("can verify the overlap independently and rejects another site", async () => {
	const native = await query("totals", { history: undefined });
	expect(native.history).toBeUndefined();
	expect(native.metrics).toEqual({ pageviews: 1, visitors: 1 });
	expect((await query("totals", { history: "native" })).metrics).toEqual(
		native.metrics,
	);
	expect(
		(await query("totals", { history: "imported", compare: true })).comparison
			.metrics,
	).toEqual({ visitors: 5, pageviews: 9 });
	expect(
		(await query("totals", { history: "imported", range: both })).metrics
			.pageviews,
	).toBeNull();
	expect((await request("totals", {}, other)).status).toBe(404);
});

it("filters the joint report before ranking, combines equal labels and paginates after ties", async () => {
	const q = {
		dimension: "source",
		filters: [page],
		sort_by: "pageviews",
		limit: 2,
		range: both,
	};
	const firstPage = await query("breakdown", q);
	expect(firstPage.rows).toEqual(
		["Alpha", "Beta"].map((value) => ({
			value,
			metrics: { pageviews: 4, visitors: null },
		})),
	);
	expect(firstPage.has_more).toBe(true);
	const last = await query("breakdown", { ...q, offset: 2 });
	expect(last.rows).toEqual([
		{ value: "Zulu", metrics: { pageviews: 4, visitors: null } },
	]);
	expect(last.has_more).toBe(false);
	expect(
		(
			await query("breakdown", {
				...q,
				range: one,
				sort_by: "value",
				direction: "desc",
			})
		).rows[0],
	).toEqual({ value: "Zulu", metrics: { pageviews: 3, visitors: 2 } });
	const missing = await query("breakdown", {
		...q,
		range: { from: first, to: cutoff },
	});
	expect(missing.rows).toEqual([]);
	expect(missing.history.days[0].reason).toBe("missing_coverage");
	const noRank = await query("breakdown", { ...q, sort_by: "visitors" });
	expect(noRank.rows).toEqual([]);
	expect(noRank.history.unsupported).toContainEqual({
		metric: "visitors",
		reason: "distinct_scope",
	});
});

it("requires the measured combination and keeps raw paths separate from stable IDs", async () => {
	const by = (dimension: string) =>
		query("breakdown", { dimension, filters: [page] });
	expect((await by("country")).rows).toEqual([
		{ value: "SE", metrics: { visitors: 5, pageviews: 10 } },
	]);
	expect((await by("device")).rows).toEqual([]);
	expect((await by("device")).history.days[0]).toMatchObject({
		report: "page_device",
		reason: "missing_coverage",
	});
	expect(
		(await query("breakdown", { dimension: "page_path", sort_by: "value" }))
			.rows[1].value,
	).toBe("/old");
	expect(
		(await query("totals", { filters: [page, eq("source", "Alpha")] })).metrics,
	).toEqual({ pageviews: 3, visitors: 2 });
	const empty = await query("breakdown", {
		dimension: "country",
		range: { from: first, to: first },
	});
	expect(empty.history.days[0].coverage).toBe("empty");
	expect(empty.history.unsupported).toEqual([]);
	const stable = [property("page_id", "p_01")];
	expect(
		(await query("totals", { filters: stable, history: "native" })).metrics
			.pageviews,
	).toBe(1);
	expect(
		(await query("totals", { filters: stable })).metrics.pageviews,
	).toBeNull();
});

it("adds compatible clicks only, keeps distinct clickers at the exact page and URL", async () => {
	const q = { metrics: ["events", "visitors"], filters: [page, outbound] };
	expect((await query("totals", { ...q, range: both })).metrics).toEqual({
		events: 10,
		visitors: null,
	});
	const by = { ...q, dimension: "event_property", property_key: "destination" };
	expect((await query("breakdown", by)).rows).toEqual([
		{ value: "example.test/url", metrics: { events: 5, visitors: 2 } },
		{ value: "old.test/item", metrics: { events: 3, visitors: 2 } },
	]);
	const mixed = await query("breakdown", { ...by, range: both });
	expect(mixed.rows).toEqual([]);
	expect(mixed.history.unsupported).toContainEqual({
		metric: "events",
		reason: "unsupported_dimension",
	});
	const selected = {
		...q,
		range: both,
		filters: [page, outbound, property("destination", "old.test/item")],
	};
	expect((await query("totals", selected)).metrics.events).toBeNull();
	expect(
		(await query("timeseries", selected)).points[1].metrics.events,
	).toBeNull();
	expect(
		(await query("totals", { ...selected, history: "native" })).metrics.events,
	).toBe(2);
	expect(
		(await query("breakdown", { ...by, property_key: "link_id" })).rows,
	).toEqual([]);
	const goal = (value: string) =>
		query("totals", {
			metrics: ["events"],
			filters: [eq("event_name", value)],
		});
	expect((await goal("Signup")).metrics.events).toBe(4);
	expect((await goal("Unknown")).metrics.events).toBeNull();
});

it("reports unrepresentable imported filters as unavailable", async () => {
	for (const filters of [
		[page, outbound, property("destination", "https://old.test/item")],
		[page, outbound, property("destination", "old.test/item?campaign=summer")],
		[page, outbound, property("destination", "old.test/item#pricing")],
		[eq("page_path", "/fern?private=true")],
		[eq("country", "unknown")],
	]) {
		const answer = await query("totals", { filters, metrics: ["visitors"] });
		expect(answer.metrics.visitors).toBeNull();
		expect(answer.history.days[0].reason).toBe("unsupported_filter");
	}
	expect((await query("breakdown", { dimension: "device" })).rows).toEqual([
		{ value: "Desktop", metrics: { visitors: 6, pageviews: 12 } },
	]);
});

it("does not substitute imported data for missing kinds, cohorts, filters or hours", async () => {
	for (const extra of [
		{ filters: [eq("kind", "bot")] },
		{ filters: [eq("kind", "person")] },
		{ filters: [{ ...page, operator: "neq" }] },
		{ conversions: true },
		{ filters: [property("page_id", "/fern")] },
	]) {
		const answer = await query("breakdown", { dimension: "source", ...extra });
		expect(answer.rows).toEqual([]);
		expect(answer.history.unsupported.length).toBeGreaterThan(0);
	}
	const hours = await query("timeseries", { interval: "hour" });
	expect(hours.points).toHaveLength(25);
	expect(hours.points[0].metrics.pageviews).toBeNull();
	expect(hours.history.days[0].reason).toBe("unsupported_interval");
	for (const path of ["journey", "actors", "revenue/totals", "buyer-paths"]) {
		const onlyHistory = {
			metrics: undefined,
			...(path === "journey"
				? { range: undefined, type: "user", actor: "u-alice" }
				: {}),
		};
		expect((await request(path, onlyHistory)).status, path).toBe(400);
	}
});

it("distinguishes no active import from a mismatched one", async () => {
	const native = await request("totals", {}, other, secondKey);
	expect(native.status).toBe(200);
	expect(JSON.parse(await native.text()).metrics).toEqual({
		visitors: 0,
		pageviews: 0,
	});
	const noImport = await request(
		"totals",
		{ history: "imported" },
		other,
		secondKey,
	);
	expect(JSON.parse(await noImport.text()).history.days[0].reason).toBe(
		"no_revision",
	);
	const { pool } = scratch();
	await pool.query("update sites set time_zone='UTC' where id=$1", [site]);
	try {
		const stale = await query("totals");
		expect(stale.metrics).toEqual({ visitors: null, pageviews: null });
		expect(stale.history.days[0].reason).toBe("stale_revision");
	} finally {
		await pool.query("update sites set time_zone=$2 where id=$1", [site, zone]);
	}
});

it("answers a selective range from the site and revision index on a hundred thousand rows", async () => {
	const { pool } = scratch();
	const history = new PgHistoryStore(pool);
	const plan = "b".repeat(64);
	const dayAt = (day: number) =>
		new Date(Date.UTC(2026, 0, 1 + day)).toISOString().slice(0, 10);
	const id = await history.begin(other, {
		source: "different.test",
		api: "v2",
		zone,
		from: dayAt(0),
		to: dayAt(99),
		cutoff: dayAt(100),
		plan,
		slices: Array.from({ length: 100 }, (_, i) => ({
			day: dayAt(i),
			report: "page_source",
			coverage: "complete",
			imports: "excluded",
			rows: 1000,
		})),
	});
	await pool.query(
		`insert into history_chunks(site_id,dataset_id,report,day,part,row_count,digest)
 select site_id,dataset_id,report,day,i,500,sha256(i::text::bytea)
 from history_slices cross join generate_series(0,1) i where site_id=$1 and dataset_id=$2`,
		[other, id],
	);
	await pool.query(
		`insert into history_values(site_id,dataset_id,report,day,part,labels,visitors,visits,pageviews)
 select site_id,dataset_id,report,day,part,array['/post-'||i,'source-'||part],2,2,3
 from history_chunks cross join generate_series(1,500) i where site_id=$1 and dataset_id=$2`,
		[other, id],
	);
	await history.activate(other, id, plan);
	await pool.query("analyze history_values");
	const reads: { sql: string; parameters: readonly unknown[] }[] = [];
	const db = new Kysely<Record<string, never>>({
		dialect: new PostgresDialect({ pool }),
		log: (event) => {
			reads.push(event.query);
		},
	});
	const query = {
		siteId: other,
		timeZone: zone,
		range: { startDate: dayAt(50), endDate: dayAt(51) },
		dimension: "source",
		propertyKey: null,
		metrics: ["pageviews"],
		filters: [
			{
				dimension: "page_path",
				propertyKey: null,
				operator: "eq",
				values: ["/post-1"],
			},
		],
		sortBy: "pageviews",
		direction: "desc",
		limit: 10,
		offset: 0,
	} satisfies import("../store/event-store.js").BreakdownQuery;
	const native = () =>
		historyBreakdown(db, query, { mode: "native", explicitKind: false });
	await native();
	expect(reads.some((r) => r.sql.includes("history_"))).toBe(false);
	const result = await historyBreakdown(db, query, {
		mode: "combined",
		explicitKind: false,
	});
	expect(result.rows).toEqual(
		["source-0", "source-1"].map((value) => ({
			value,
			values: { pageviews: 3 },
		})),
	);
	const read = reads.find((r) => r.sql.includes("from history_values"));
	if (!read) throw new Error("Missing history read.");
	const planRows = await pool.query(`explain (analyze,buffers) ${read.sql}`, [
		...read.parameters,
	]);
	const detail = planRows.rows.map((r) => r["QUERY PLAN"]).join("\n");
	expect(detail).toMatch(/Index.*history_(chunk_values|values_pkey)/);
});

it("keeps imported labels and native data separate under the Privacy boundary", async () => {
	const { pool } = scratch();
	const id = (
		await new PgSiteStore(pool).create({
			slug: "garden",
			name: "Garden",
			hostnames: ["garden.test"],
			timeZone: zone,
			baseCurrency: "USD",
			settings: {},
		})
	).id;
	const auth = (
		await testKey(new PgKeyStore(pool), { scopes: ["read"], siteId: id })
	).key;
	const history = new PgHistoryStore(pool);
	const plan = "c".repeat(64);
	const rev = await history.begin(id, {
		source: "safe.test",
		api: "v2",
		zone,
		from: day,
		to: day,
		cutoff,
		plan,
		slices: [
			{
				day,
				report: "page",
				rows: 1,
				coverage: "complete",
				imports: "excluded",
			},
			{
				day,
				report: "source",
				rows: 1,
				coverage: "complete",
				imports: "excluded",
			},
		],
	});
	await history.stage(id, rev, {
		day,
		report: "source",
		index: 0,
		rows: [views(4, 8, "Alpha")],
	});
	await history.stage(id, rev, {
		day,
		report: "page",
		index: 0,
		rows: [views(3, 5, "/public")],
	});
	await history.activate(id, rev, plan);
	// Exercise the read boundary independently of import admission.
	await pool.query(
		"update history_values set labels=array['/accounts/42'] where site_id=$1 and report='page'",
		[id],
	);
	const get = async (history: string, dimension: string) =>
		request("breakdown", { history, dimension }, id, auth);
	const blocked = await get("imported", "page_path");
	expect.soft(blocked.status).toBe(403);
	expect.soft(await blocked.text()).not.toContain("/accounts/42");
	const imported = await get("imported", "source");
	expect(imported.status).toBe(200);
	expect(await imported.json()).toMatchObject({
		rows: [{ value: "Alpha", metrics: { visitors: 4, pageviews: 8 } }],
	});
	expect(await (await get("native", "source")).json()).toMatchObject({
		rows: [],
	});
	await pool.query(
		"update history_values set labels=array['old.test/users/42'] where site_id=$1 and report='source'",
		[id],
	);
	expect.soft((await get("combined", "source")).status).toBe(403);
	for (const mode of ["combined", "imported", "native"])
		expect.soft((await get(mode, "utm_campaign")).status).toBe(403);
});

// The same site is reported to two owners through their application's fixed
// filters. The Metrics key stays on that backend and still covers one site.
it("isolates mapped traffic and clicks across owners, reused paths, aliases and replacement", async () => {
	const { pool } = scratch(),
		store = new PgHistoryStore(pool);
	const plans = new PgTrackingPlanStore(pool);
	const a = await new PgSiteStore(pool).create({
		slug: "mapped",
		name: "Mapped",
		hostnames: ["mapped.test"],
		baseCurrency: "USD",
		timeZone: zone,
		settings: {},
	});
	const field = { type: "string", description: "Public code" } as const;
	await plans.replace(
		a.id,
		normalizeTrackingPlan({
			page_properties: { page_id: field },
			events: {
				outbound_click: {
					description: "Clicked",
					properties: { page_id: field, link_id: field },
				},
			},
		}),
	);
	const token = (
		await testKey(new PgKeyStore(pool), { scopes: ["read"], siteId: a.id })
	).key;
	const ask = async (params: object, path = "totals") => {
		const response = await request(path, params, a.id, token);
		expect(response.status).toBe(200);
		return JSON.parse(await response.text());
	};
	const source = SESSIONS[0]?.source;
	if (!source) throw new Error("Missing session fixture.");
	await new PgEventStore(pool).insertBatch(
		eventsOf(a, {
			site: "A",
			n: 42,
			visitor: 42,
			source: { ...source, source: "Alpha" },
			events: [
				{
					type: "pageview",
					at: "2026-10-26T06:00:00Z",
					path: "/new",
					props: { page_id: "p_01" },
				},
				{
					type: "event",
					at: "2026-10-26T07:00:00Z",
					path: "/new",
					name: "outbound_click",
					props: { page_id: "p_01", link_id: "l_01" },
				},
			],
		}),
	);
	const load = async (corrected: boolean) => {
		const plan = (corrected ? "f" : "e").repeat(64);
		const old = corrected ? "p_02" : "p_01";
		const chunks = [
			{ report: "day", day, rows: [views(18, 30)] },
			{
				report: "page",
				day: first,
				rows: [{ ...views(2, 7, "/shared"), page_id: "p_01" }],
			},
			{
				report: "page",
				day,
				rows: [
					{ ...views(2, 5, "/new"), page_id: "p_01" },
					{ ...views(1, 3, "/alias"), page_id: old },
					{ ...views(4, 8, "/shared"), page_id: "p_02" },
					views(11, 14, "/unclaimed"),
				],
			},
			{
				report: "page_source",
				day,
				rows: [
					{ ...views(2, 5, "/new", "Alpha"), page_id: "p_01" },
					{ ...views(1, 3, "/alias", "Alpha"), page_id: old },
					{ ...views(4, 8, "/shared", "Other"), page_id: "p_02" },
					views(11, 14, "/unclaimed", "Unknown"),
				],
			},
			{
				report: "page_destination",
				day,
				rows: [
					{
						...click(2, 4, "/new", "shop.test/item"),
						page_id: "p_01",
						link_id: "l_01",
					},
					{ ...click(3, 7, "/new", "shop.test/deleted"), page_id: "p_01" },
					{
						...click(4, 12, "/shared", "shop.test/item"),
						page_id: "p_02",
						link_id: "l_01",
					},
					click(10, 25, "/unclaimed", "shop.test/item"),
				],
			},
		];
		const revision = await store.begin(a.id, {
			zone,
			source: "shop.test",
			api: "v2",
			from: first,
			to: day,
			cutoff,
			plan,
			slices: chunks.map((c) => ({
				report: c.report,
				day: c.day,
				rows: c.rows.length,
				coverage: "complete",
				imports: "excluded",
			})),
		});
		for (const c of chunks)
			await expect(
				store.stage(a.id, revision, { ...c, index: 0 }),
			).resolves.toBe("stored");
		await store.activate(a.id, revision, plan);
		return revision;
	};
	await load(false);
	const own = property("page_id", "p_01"),
		otherPage = property("page_id", "p_02");
	const pageMetrics = async (...filters: object[]) =>
		(await ask({ filters })).metrics;
	expect(await pageMetrics()).toEqual({ visitors: 18, pageviews: 30 });
	expect(await pageMetrics(own)).toEqual({ visitors: null, pageviews: 8 });
	expect(await pageMetrics(otherPage)).toEqual({ visitors: 4, pageviews: 8 });
	expect(
		(
			await ask(
				{ filters: [own], range: { from: first, to: day } },
				"timeseries",
			)
		).points.map((p: { metrics: object }) => p.metrics),
	).toEqual([
		{ visitors: 2, pageviews: 7 },
		{ visitors: null, pageviews: 8 },
	]);
	expect((await ask({ filters: [own], range: both })).metrics).toEqual({
		visitors: null,
		pageviews: 9,
	});
	expect(
		(
			await ask(
				{ filters: [own], dimension: "source", sort_by: "pageviews" },
				"breakdown",
			)
		).rows,
	).toEqual([{ value: "Alpha", metrics: { pageviews: 8, visitors: null } }]);
	const link = property("link_id", "l_01");
	const forLink = (filter: object) => ({
		filters: [filter, outbound, link],
		metrics: ["events", "visitors"],
	});
	expect((await ask(forLink(own))).metrics).toEqual({ events: 4, visitors: 2 });
	expect((await ask(forLink(otherPage))).metrics).toEqual({
		events: 12,
		visitors: 4,
	});
	const assigned = await ask({
		filters: [own, outbound],
		metrics: ["events", "visitors"],
	});
	expect(assigned.history.allocation).toBe("mapped_only");
	expect(assigned.metrics).toEqual({ events: 4, visitors: null });
	const byLink = {
		filters: [own, outbound],
		metrics: ["events", "visitors"],
		dimension: "event_property",
		property_key: "link_id",
		sort_by: "events",
	};
	expect((await ask(byLink, "breakdown")).rows).toEqual([
		{ value: "l_01", metrics: { events: 4, visitors: 2 } },
	]);
	expect((await ask({ ...byLink, range: both }, "breakdown")).rows).toEqual([
		{ value: "l_01", metrics: { events: 5, visitors: null } },
	]);
	for (const filters of [
		[link, outbound],
		[own, otherPage],
		[own, property("link_id", "l_02"), outbound],
		[property("page_id", "p_03")],
	]) {
		const metric = filters.includes(outbound) ? "events" : "pageviews";
		const answer = await ask({ filters, metrics: [metric] });
		expect(answer.metrics).toEqual({ [metric]: null });
		expect(answer.history.unsupported.length).toBeGreaterThan(0);
	}
	expect(
		(await request("totals", { filters: [own] }, a.id, secondKey)).status,
	).toBe(404);
	const fixed = await load(true);
	expect((await ask({ filters: [own] })).history.dataset_id).toBe(fixed);
	expect(await pageMetrics(own)).toEqual({ visitors: 2, pageviews: 5 });
	expect(await pageMetrics(otherPage)).toEqual({
		visitors: null,
		pageviews: 11,
	});
	expect(await pageMetrics()).toEqual({ visitors: 18, pageviews: 30 });
	await plans.replace(a.id, normalizeTrackingPlan({}));
	expect(
		(await request("totals", { filters: [own] }, a.id, token)).status,
	).toBe(403);
});
