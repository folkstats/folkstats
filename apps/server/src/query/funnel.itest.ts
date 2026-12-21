import { randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { type Funnel, normalizeFunnel } from "@folkstats/core";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import { runMigrations } from "../db/migrate.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgFunnelStore } from "../store/pg-funnel-store.js";
import { PgKeyStore } from "../store/pg-key-store.js";
import { PgOwnerStore } from "../store/pg-owner-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import { PgTrackingPlanStore } from "../store/pg-tracking-plan-store.js";
import {
	captureLogger,
	get,
	serveApp,
	testKey,
	testOptions,
} from "../test-helpers.js";
import { useScratchDatabase } from "../testing/scratch.js";

/**
 * #87. Seconds from local midnight. The letters name actors, never steps.
 * A dash is a missed step. Step 2 before entry is discarded. The one-day
 * window includes second 86400. Only two local dates are selected.
 *
 * actor  channel  start  join  done    elapsed (join, done)    reason
 * A      direct      5     -     -           -     -          join at 1
 * B      direct      0    20     -          20     -          restarts at 1, done at 86401
 * C      direct      0     4    10           4     6          joins again at 9
 * D      direct      0     5    14           5     9          linked at 8, server finishes
 * E      paid        0     7    20           7    13          shares visitor id with F
 * F      paid        0    14     -          14     -          another account
 * G      search      0     0     0           0     0          event id breaks ties
 * H      search      0     6 86400           6 86394          different last channel
 * I      search 172795 172799    -           4     -          done at 172800
 *
 * group   start join done  conversion ratios  drops   median seconds  overall
 * direct    4    3    2     3/4  2/3           1 1       5     7.5       2/4
 * paid      2    2    1     2/2  1/2           0 1      10.5  13         1/2
 * search    3    3    2     3/3  2/3           0 1       4 43197         2/3
 * all       9    8    5     8/9  5/8           1 3       5.5   9         5/9
 * Join times sorted 0,4,4,5,6,7,14,20. Done times 0,6,9,13,86394.
 * Round ratios to six decimals and elapsed seconds to three.
 */
const scratch = useScratchDatabase();
const logs = captureLogger();
const range = { from: "2026-03-01", to: "2026-03-02" };
const instant = (sec: number) =>
	new Date(Date.parse("2026-02-28T23:00:00Z") + 1000 * sec);
const shared = randomBytes(16);
const hostile = { event: "join' or 'name", key: "key'one", value: "value'one" };
let a: string, b: string;
let server: Awaited<ReturnType<typeof serveApp>>;
let read: { authorization: string }, manage: { authorization: string };
async function query(
	extra: Record<string, unknown> = {},
	site = a,
	auth = read,
) {
	const res = await get(server.port, `/v1/sites/${site}/query/funnel`, {
		method: "POST",
		headers: { ...auth, "content-type": "application/json" },
		body: JSON.stringify({ slug: "join", range, ...extra }),
	});
	return { status: res.status, body: JSON.parse(res.body.toString()) };
}
type Event = [number, string, Record<string, unknown>?];
async function session(
	channel: string,
	events: Event[],
	options: {
		user?: string;
		visitor?: Buffer;
		kind?: string;
		site?: string;
	} = {},
) {
	const id = randomUUID(),
		visitor = options.visitor ?? randomBytes(16),
		site = options.site ?? a,
		kind = options.kind ?? "person";
	const db = scratch().pool;
	const at = instant(events[0]?.[0] ?? 0);
	await db.query(
		`insert into sessions(id,site_id,visitor_id,started_at,last_activity_at,entry_page,exit_page,pageviews,events,duration_seconds,bounce,channel,landing_page,rules_version,kind)
values($1,$2,$3,$4,$5,'/','/',1,1,0,true,$6,'/',1,$7)`,
		[id, site, visitor, at, instant(events.at(-1)?.[0] ?? 0), channel, kind],
	);
	if (options.user)
		await db.query(
			`insert into identity_links(session_id,site_id,visitor_id,user_id,linked_at,proof) values($1,$2,$3,$4,$5,'backend')`,
			[id, site, visitor, options.user, options.user === "D" ? instant(8) : at],
		);
	for (const [second, name, props] of events) {
		const page = name.startsWith("/");
		await db.query(
			`insert into events(received_at,site_id,type,name,origin,visitor_id,session_id,hostname,path,kind,properties)
values($1,$2,$3,$4,'browser',$5,$6,'example.test',$7,$8,$9)`,
			[
				instant(second),
				site,
				page ? "pageview" : "event",
				page ? null : name,
				visitor,
				id,
				page ? name : "/start",
				kind,
				props ?? {},
			],
		);
	}
}
async function backend(user: string, second: number, name: string) {
	await scratch().pool.query(
		`insert into events(received_at,site_id,type,name,origin,user_id) values($1,$2,'event',$3,'server',$4)`,
		[instant(second), a, name, user],
	);
}
beforeAll(async () => {
	const { pool } = scratch();
	await runMigrations({
		pool,
		directory: resolve(import.meta.dirname, "../../../../db/migrations"),
	});
	const store = new PgEventStore(pool);
	await store.ensurePartitions(new Date("2026-02-01"), new Date("2026-03-01"));
	const sites = new PgSiteStore(pool);
	const make = async (slug: string) =>
		(
			await sites.create({
				name: slug,
				slug,
				hostnames: [`${slug}.test`],
				timeZone: "Europe/Oslo",
				baseCurrency: "USD",
				settings: { analytics_mode: "extended" },
			})
		).id;
	a = await make("first");
	b = await make("second");
	const keys = new PgKeyStore(pool);
	read = (await testKey(keys, { scopes: ["read"], siteId: a })).headers;
	manage = (await testKey(keys, { scopes: ["manage"] })).headers;
	const funnels = new PgFunnelStore(pool);
	const define = (slug: string, steps: Funnel["steps"]) =>
		funnels.create(
			a,
			normalizeFunnel({ slug, name: slug, steps, window_days: 1 }),
		);
	await define("join", [
		{ path: "/start" },
		{ event: "join" },
		{ event: "done" },
	]);
	await define("safe", [
		{
			event: hostile.event,
			filters: [
				{ key: hostile.key, value: hostile.value },
				{ key: "number", value: 1 },
				{ key: "ok", value: true },
			],
		},
		{ path: "/thanks/*" },
	]);
	await define(
		"eight",
		Array.from({ length: 8 }, () => ({ event: "repeat" })),
	);
	await define("server", [{ event: "api" }, { event: "done" }]);
	await session("direct", [
		[1, "join"],
		[5, "/start"],
		[6, "done"],
	]);
	await session("direct", [
		[0, "/start"],
		[1, "/start"],
		[20, "join"],
		[86401, "done"],
	]);
	await session("direct", [
		[0, "/start"],
		[4, "join"],
		[6, "/start"],
		[9, "join"],
		[10, "done"],
		[31, "done"],
	]);
	await session(
		"direct",
		[
			[0, "/start"],
			[5, "join"],
			[8, "else"],
		],
		{ user: "D" },
	);
	await backend("D", 14, "done");
	await session(
		"paid",
		[
			[0, "/start"],
			[7, "join"],
			[20, "done"],
		],
		{ user: "E", visitor: shared },
	);
	await session(
		"paid",
		[
			[0, "/start"],
			[14, "join"],
		],
		{ user: "F", visitor: shared },
	);
	await session("paid", [[17, "done"]], { visitor: shared });
	await session("search", [
		[0, "/start"],
		[0, "join"],
		[0, "done"],
	]);
	await session(
		"search",
		[
			[0, "/start"],
			[6, "join"],
		],
		{ user: "H" },
	);
	await session("direct", [[86400, "done"]], { user: "H" });
	await session("search", [
		[172795, "/start"],
		[172799, "join"],
		[172800, "done"],
	]);
	await session("direct", [
		[-1, "/start"],
		[8, "join"],
		[90, "done"],
	]);
	await session(
		"direct",
		[
			[0, "/start"],
			[2, "join"],
			[5, "done"],
		],
		{ site: b, user: "F" },
	);
	for (const kind of ["agent", "bot", "crawler"])
		await session(
			"direct",
			[
				[0, "/start"],
				[2, "join"],
				[5, "done"],
			],
			{ kind },
		);
	const props = { [hostile.key]: hostile.value, number: 1, ok: true };
	for (const path of ["/thanks", "/thanks/one", "/thanksgiving"])
		await session("direct", [
			[0, hostile.event, props],
			[1, path],
		]);
	for (const wrong of [
		{ number: "1" },
		{ ok: "true" },
		{ [hostile.key]: "other" },
	])
		await session("direct", [
			[0, hostile.event, { ...props, ...wrong }],
			[1, "/thanks"],
		]);
	await session(
		"direct",
		Array.from({ length: 8 }, () => [0, "repeat"]),
	);
	await session("direct", [[0, "repeat"]]);
	await backend("api", 0, "api");
	await backend("api", 2.125, "done");
	server = await serveApp(
		createApp(
			testOptions({
				planStore: new PgTrackingPlanStore(pool),
				store,
				keys,
				funnels,
				owners: new PgOwnerStore(pool),
				sites,
				logger: logs.logger,
				dashboardOrigin: "http://127.0.0.1:9",
				now: () => instant(200000),
			}),
		),
	);
});
afterAll(async () => {
	await server?.close();
});

const step = (
	actors: number,
	conversion: number | null = null,
	drop_off: number | null = null,
	median_seconds: number | null = null,
) => ({ actors, conversion, drop_off, median_seconds });
const all = [step(9), step(8, 0.888889, 1, 5.5), step(5, 0.625, 3, 9)];
const direct = {
	value: "direct",
	steps: [step(4), step(3, 0.75, 1, 5), step(2, 0.666667, 1, 7.5)],
	overall_conversion: 0.5,
};
const search = {
	value: "search",
	steps: [step(3), step(3, 1, 0, 4), step(2, 0.666667, 1, 43197)],
	overall_conversion: 0.666667,
};
const paid = {
	value: "paid",
	steps: [step(2), step(2, 1, 0, 10.5), step(1, 0.5, 1, 13)],
	overall_conversion: 0.5,
};
it("matches the worked table, site dates, account links, ties and window", async () => {
	const result = await query();
	expect(result.status).toBe(200);
	expect(result.body).toMatchObject({
		site_id: a,
		counting_unit: "actor",
		slug: "join",
		range: {
			from: instant(0).toISOString(),
			to: instant(172800).toISOString(),
		},
		steps: all,
		overall_conversion: 0.555556,
		rows: [],
		has_more: false,
	});
	expect(result.body.freshness).toBeDefined();
});
it("groups only by the first session and keeps totals when paging", async () => {
	const by = { dimension: "channel" };
	expect((await query(by)).body.rows).toEqual([direct, search, paid]);
	expect((await query({ ...by, limit: 1, offset: 1 })).body).toMatchObject({
		steps: all,
		rows: [search],
		has_more: true,
	});
	expect((await query({ ...by, limit: 1, offset: 2 })).body.has_more).toBe(
		false,
	);
	expect((await query({ slug: "server", ...by })).body.rows).toEqual([
		{
			value: null,
			steps: [step(1), step(1, 1, 0, 2.125)],
			overall_conversion: 1,
		},
	]);
});
it("filters entry, then follows later sessions and backend events", async () => {
	const filters = [
		{ dimension: "channel", operator: "eq", value: "direct" },
		{ dimension: "page_path", operator: "eq", value: "/start" },
	];
	expect((await query({ filters })).body.steps).toEqual(direct.steps);
	expect(
		(
			await query({
				filters: [{ dimension: "channel", operator: "eq", value: "social" }],
			})
		).body,
	).toMatchObject({
		steps: [step(0), step(0, null, 0), step(0, null, 0)],
		overall_conversion: null,
	});
});
it("reports country coverage even when every entry label is missing", async () => {
	const result = await query({ dimension: "country" });
	expect(result.body.country_lookup).toBeDefined();
	expect(result.body.rows).toEqual([
		{ value: null, steps: all, overall_conversion: 0.555556 },
	]);
});
it("refuses a non-session breakdown in the store too", async () => {
	const { pool } = scratch();
	const funnel = await new PgFunnelStore(pool).get(a, "join");
	if (!funnel) throw new Error("Missing test definition.");
	const store = new PgEventStore(pool);
	await expect(
		store.funnel({
			countingUnit: "actor",
			siteId: a,
			range: { startDate: range.from, endDate: "2026-03-03" },
			timeZone: "Europe/Oslo",
			funnel,
			dimension: "event_name",
			kinds: ["person"],
			filters: [],
			offset: 0,
			limit: 10,
		}),
	).rejects.toThrow("A funnel groups by a session dimension.");
});
it("uses the chosen kinds only", async () => {
	const filters = [
		{ dimension: "kind", operator: "in", values: ["bot", "crawler"] },
	];
	expect((await query({ filters })).body.steps).toEqual([
		step(2),
		step(2, 1, 0, 2),
		step(2, 1, 0, 3),
	]);
});
it("consumes a separate event for every one of eight identical steps", async () => {
	const result = await query({ slug: "eight" });
	expect(result.body.steps).toEqual([
		step(2),
		step(1, 0.5, 1, 0),
		...Array(6).fill(step(1, 1, 0, 0)),
	]);
});
it("binds step names, keys, values and paths and matches literal property types", async () => {
	const spy = vi.spyOn(pg.Client.prototype, "query");
	try {
		const result = await query({ slug: "safe" });
		const sql = spy.mock.calls
			.map((args) => args as unknown[])
			.find(
				([text]) => typeof text === "string" && text.includes("from events"),
			);
		expect(sql).toBeDefined();
		for (const value of [...Object.values(hostile), "/thanks"]) {
			expect(sql?.[0]).not.toContain(value);
			expect(JSON.stringify(sql?.[1])).toContain(value);
		}
		expect(result.body.steps).toEqual([step(3), step(2, 0.666667, 1, 1)]);
		expect(JSON.stringify(logs.lines)).not.toContain(hostile.key);
	} finally {
		spy.mockRestore();
	}
});
it("requires read on this site and an existing site-owned slug", async () => {
	expect((await query({}, a, manage)).status).toBe(403);
	expect((await query({}, b)).status).toBe(404);
	expect((await query({ slug: "missing" })).status).toBe(404);
});
it("rejects event breakdowns, invalid kinds, excessive dates and page sizes", async () => {
	for (const params of [
		{ dimension: "event_name" },
		{ filters: [{ dimension: "kind", operator: "eq", value: "bad" }] },
		{ range: { from: "2026-01-01", to: "2027-01-02" } },
		{ dimension: "channel", limit: 101 },
		{ dimension: "channel", offset: 1000 },
		{ dimension: "channel", offset: 999, limit: 2 },
	])
		expect((await query(params)).status).toBe(400);
});

it("keeps a Privacy funnel within one session even with a shared visitor and a planted account", async () => {
	const { pool } = scratch();
	const sites = new PgSiteStore(pool);
	const { id } = await sites.create({
		name: "Studio",
		slug: "studio",
		hostnames: ["studio.test"],
		timeZone: "Europe/Oslo",
		baseCurrency: "USD",
		settings: {},
	});
	const keys = new PgKeyStore(pool);
	const auth = (await testKey(keys, { scopes: ["read", "manage"], siteId: id }))
		.headers;
	const plan = new PgTrackingPlanStore(pool);
	const field = { type: "string" as const, description: "Public key." };
	await plan.replace(id, {
		events: {
			outbound_click: {
				description: "Clicked",
				properties: { link_id: field },
			},
		},
		page_properties: { page_id: field },
	});
	const payload = {
		slug: "join",
		name: "Join",
		steps: [
			{ path: "/start/*" },
			{ event: "outbound_click", filters: [{ key: "link_id", value: "l_02" }] },
		],
	};
	const write = async (method: "POST" | "PUT", steps: unknown[]) =>
		get(
			server.port,
			`/v1/sites/${id}/funnels${method === "PUT" ? "/join" : ""}`,
			{
				method,
				headers: { ...auth, "content-type": "application/json" },
				body: JSON.stringify({ ...payload, steps }),
			},
		);
	expect((await write("POST", payload.steps)).status).toBe(201);
	const group = { site: id, visitor: shared, user: "PrivacyAccount" };
	await session("direct", [[1, "/start"]], group);
	await session("direct", [[2, "outbound_click", { link_id: "l_02" }]], group);
	await session(
		"direct",
		[
			[3, "/start"],
			[6, "outbound_click", { link_id: "l_02" }],
		],
		group,
	);
	const spy = vi.spyOn(pg.Client.prototype, "query");
	try {
		const result = await query({ dimension: "channel" }, id, auth);
		expect.soft(result.body.steps).toEqual([step(2), step(1, 0.5, 1, 3)]);
		expect.soft(result.body.counting_unit).toBe("session");
		expect
			.soft(result.body.rows)
			.toMatchObject([
				{ value: "direct", steps: [step(2), step(1, 0.5, 1, 3)] },
			]);
		const sql = spy.mock.calls
			.map((args) => args as unknown[])
			.find(
				([s]) => typeof s === "string" && s.includes("with candidates as"),
			)?.[0];
		expect(sql).toBeDefined();
		expect.soft(sql).not.toContain("identity_links");
		// The common projection names visitor_id. Neither matching nor
		// grouping may reference that column in the Privacy query.
		expect.soft(sql).not.toContain("e.visitor_id");
		expect.soft(sql).toContain("group by e.session_id");
		expect.soft(JSON.stringify(result.body)).not.toContain("PrivacyAccount");
	} finally {
		spy.mockRestore();
	}
	expect
		.soft((await query({ dimension: "utm_campaign" }, id, auth)).status)
		.toBe(403);
	expect
		.soft(
			(
				await query(
					{
						filters: [
							{ dimension: "event_name", operator: "eq", value: "undeclared" },
						],
					},
					id,
					auth,
				)
			).status,
		)
		.toBe(403);
	for (const invalid of [
		{ event: "undeclared" },
		{ path: "/test/123456789" },
		{ path: "/users/42" },
		{ path: "/reset/*" },
		{
			event: "outbound_click",
			filters: [{ key: "link_id", value: shared.toString("hex") }],
		},
		{ path: "/start", filters: [{ key: "link_id", value: "l_02" }] },
	]) {
		const steps = [invalid, { event: "outbound_click" }];
		expect.soft((await write("PUT", steps)).status).toBe(403);
		expect.soft((await write("POST", steps)).status).toBe(403);
	}
	await pool.query("update sessions set source='users/42' where site_id=$1", [
		id,
	]);
	expect
		.soft((await query({ dimension: "source" }, id, auth)).status)
		.toBe(403);
	await plan.replace(id, { events: {}, page_properties: {} });
	expect.soft((await query({}, id, auth)).status).toBe(403);
});
