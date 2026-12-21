import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { beforeAll, expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import { runMigrations } from "../db/migrate.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgKeyStore } from "../store/pg-key-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import { requestFromPeer, testKey, testOptions } from "../test-helpers.js";
import { useScratchDatabase } from "../testing/scratch.js";

const scratch = useScratchDatabase();
const current = { from: "2026-11-01", to: "2026-11-01", compare: true };
const metrics = (
	clicks: number,
	impressions: number,
	position: number | null = 4,
) => ({ clicks, impressions, ctr: clicks / impressions, position });
const page = (
	host: string,
	path: string,
	clicks: number,
	impressions: number,
) => ({ host, path, ...metrics(clicks, impressions) });
let app: ReturnType<typeof createApp>;
type Headers = Record<string, string>;
let a: string, b: string, read: Headers, manage: Headers, other: Headers;
beforeAll(async () => {
	const { pool } = scratch();
	await runMigrations({
		pool,
		directory: resolve(import.meta.dirname, "../../../../db/migrations"),
	});
	const sites = new PgSiteStore(pool),
		keys = new PgKeyStore(pool);
	async function make(mode: "privacy" | "extended") {
		const host = `${mode}.test`,
			property = `https://${host}/`;
		const { id } = await sites.create({
			name: mode,
			slug: mode,
			timeZone: "Asia/Tokyo",
			baseCurrency: "EUR",
			hostnames: [host, `shop.${host}`],
			settings: {
				analytics_mode: mode,
				excluded_paths: ["/private/*"],
				search_console: { property, coverage: "url_prefix" },
			},
		});
		const grant = randomUUID(),
			revision = randomUUID();
		await pool.query(
			`insert into search_console_connections(site_id,property,hostnames,connection_id,revision,ciphertext,nonce,tag,key_version,checked_at,state) values ($1,$2,$3,$4,$5,$6,$7,$8,1,now(),'connected')`,
			[
				id,
				property,
				[host, `shop.${host}`].sort(),
				grant,
				revision,
				Buffer.alloc(1),
				Buffer.alloc(12),
				Buffer.alloc(16),
			],
		);
		await pool.query(
			"insert into search_runs(site_id,connection_id,revision,property) values ($1,$2,$3,$4)",
			[id, grant, revision, property],
		);
		for (const [day, scope, total, pages] of [
			[
				"2026-10-31",
				"overall",
				metrics(13, 200),
				[page(host, "/shop", 8, 123), page(host, "/old", 2, 3)],
			],
			[
				"2026-11-01",
				"overall",
				metrics(17, 330),
				[
					page(host, "/shop", 1, 120),
					page(host, "/recent", 3, 24),
					page(`shop.${host}`, "/shop", 9, 456),
					page(host, "/private/profile", 2, 50),
				],
			],
			[
				"2026-11-01",
				"generativeAi",
				metrics(1, 40, null),
				[{ host, path: "/shop", ...metrics(1, 30, null) }],
			],
		] as const)
			await pool.query(
				`insert into search_days(site_id,connection_id,property,day,scope,aggregation,coverage,fetched_at,total,pages,redacted,capped) values($1,$2,$3,$4,$5,'byProperty','reported',now(),$6,$7,0,false)`,
				[id, grant, property, day, scope, total, JSON.stringify(pages)],
			);
		await pool.query(
			"insert into tracking_plan_events(site_id,name,description,conversion) values ($1,'signup','Joins',true),($1,'view','Opens',false)",
			[id],
		);
		const sale = randomUUID();
		for (const [session, channel, path, address, at] of [
			[sale, "search", "/shop", host, "2026-11-01T07:00Z"],
			[randomUUID(), "paid", "/shop", host, "2026-11-01T07:03Z"],
			[randomUUID(), "search", "/new", host, "2026-11-01T07:04Z"],
			[randomUUID(), "search", "/shop", `shop.${host}`, "2026-11-01T07:05Z"],
			[randomUUID(), "search", "/shop", host, "2026-11-02T07:59Z"],
			[randomUUID(), "search", "/shop", host, "2026-11-02T08:00Z"],
		]) {
			await pool.query(
				`insert into sessions(id,site_id,visitor_id,started_at,last_activity_at,pageviews,events,duration_seconds,bounce,channel,source,landing_page,rules_version)
 values($1,$2,decode(md5($1::uuid::text),'hex'),$3,$3::timestamptz+interval '2 minutes',1,3,120,false,$4,'Google',$5,1)`,
				[session, id, at, channel, path],
			);
			await pool.query(
				`insert into events(received_at,type,site_id,name,session_id,visitor_id,hostname,path)
 select started_at+n*interval '1 minute',case when n=0 then 'pageview' else 'event' end,site_id,case when n>0 then 'signup' end,id,visitor_id,$2,landing_page from sessions cross join generate_series(0,2)n where id=$1`,
				[session, address],
			);
		}
		// Even if stale live rows existed for a Privacy site, never expose them there.
		await pool.query(
			`insert into revenue_events(site_id,provider,provider_object_id,type,occurred_at,received_at,amount_minor,currency,livemode,attribution_state,attribution_basis,attributed_at,first_channel,first_source,first_landing_page,first_session_id,last_channel,last_source,payment_object_id)
 select $1,'flow',code,kind,'2026-11-02T07:59Z',now(),amount,currency,live,'attributed','user',now(),'search','Google',path,$2,'paid','Google',payment
 from (values('sale','payment',120,'EUR',true,'/shop',null),('refund','refund',50,'EUR',true,'/shop','sale'),('extra','payment',30,'JPY',true,'/shop',null),('test','payment',300,'EUR',false,'/shop',null),('lost','payment',200,'EUR',true,'/old',null)) t(code,kind,amount,currency,live,path,payment)`,
			[id, sale],
		);
		return id;
	}
	a = await make("extended");
	b = await make("privacy");
	read = (await testKey(keys, { siteId: a, scopes: ["read"] })).headers;
	other = (await testKey(keys, { siteId: b, scopes: ["read"] })).headers;
	manage = (await testKey(keys, { siteId: a, scopes: ["manage"] })).headers;
	app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			sites,
			keys,
			queryStore: new PgEventStore(pool),
			searchConsole: { pool },
			now: () => new Date("2026-12-01T00:00Z"),
		}),
	);
});
const call = (site = a, headers = read, body: unknown = current) =>
	requestFromPeer(app, "127.0.0.1", `/v1/sites/${site}/query/search-console`, {
		method: "POST",
		headers: { ...headers, "content-type": "application/json" },
		body: JSON.stringify(body),
	});
async function query(site = a, headers = read, body: unknown = current) {
	const response = await call(site, headers, body);
	expect(response.status).toBe(200);
	expect(response.headers.get("cache-control")).toContain("no-store");
	return (await response.json()) as {
		current: Record<string, unknown>;
		previous: Record<string, unknown>;
		pages: Array<{
			path: string;
			host: string;
			current: Record<string, unknown>;
			previous: Record<string, unknown>;
		}>;
	};
}
it("keeps Pacific days and observed page changes separate from site totals, AI and native sessions (#447)", async () => {
	const result = await query();
	expect(result.current).toMatchObject({
		start: "2026-11-01T07:00:00.000Z",
		end: "2026-11-02T08:00:00.000Z",
		overall: { total: metrics(17, 330), reported: 1, redacted: 2 },
		generativeAi: { total: metrics(1, 40, null) },
		native: {
			coverage: "observed",
			unresolved_sessions: 2,
			revenue: "observed",
			unresolved_movements: 1,
		},
	});
	expect(result.previous).toMatchObject({
		overall: { total: metrics(13, 200) },
		generativeAi: { reported: 0, total: null },
		native: { coverage: "unavailable", revenue: "unavailable" },
	});
	expect(result.pages.map((p) => p.path).sort()).toEqual([
		"/old",
		"/recent",
		"/shop",
	]);
	expect(result.pages.find((p) => p.path === "/shop")).toMatchObject({
		host: "extended.test",
		current: {
			overall: metrics(1, 120),
			opportunity: "low_ctr",
			generativeAi: metrics(1, 30, null),
			landings: 2,
			conversions: 1,
			revenue: [
				{ currency: "EUR", net_minor: 70, minor_unit_digits: 2 },
				{ currency: "JPY", net_minor: 30, minor_unit_digits: 0 },
			],
		},
		previous: { landings: null, conversions: null, revenue: null },
		click_change: -7,
	});
	expect(result.pages.find((p) => p.path === "/old")).toMatchObject({
		current: { overall: null, opportunity: "unknown", landings: 0 },
		click_change: null,
	});
	expect(result.pages.find((p) => p.path === "/recent")?.current).toMatchObject(
		{
			opportunity: "low_volume",
			landings: 0,
			conversions: 0,
			revenue: [{ currency: "EUR", net_minor: 0 }],
		},
	);
	expect(JSON.stringify(result)).not.toMatch(
		/terms|signup|privacy.test|visitor_id|session_id|profile/,
	);
	const last = await query(a, read, { ...current, touch: "last" });
	expect(
		last.pages.find((p) => p.path === "/shop")?.current.revenue,
	).toMatchObject([{ currency: "EUR", net_minor: 0 }]);
});
it("serves aggregate Privacy sessions without any page revenue or account links", async () => {
	const result = await query(b, other);
	expect(result.current).toMatchObject({
		native: { revenue: "privacy", unresolved_movements: null },
	});
	expect(result.pages.find((p) => p.path === "/shop")).toMatchObject({
		host: "privacy.test",
		current: { landings: 2, conversions: 1, revenue: null },
	});
	expect(JSON.stringify(result)).not.toMatch(
		/EUR|JPY|extended.test|session_id|visitor_id/,
	);
});
it("refuses other sites, scope escalation, term requests, arbitrary touches and excessive windows", async () => {
	expect((await call(b, read)).status).toBe(404);
	expect((await call(a, manage)).status).toBe(403);
	for (const body of [
		{ ...current, terms: true },
		{ ...current, touch: "all" },
		{ ...current, from: "2026-10-01" },
		{ ...current, to: "2026-10-30" },
	])
		expect((await call(a, read, body)).status).toBe(400);
});
it("keeps missing coverage out of trends and never fills in pre-install outcomes", async () => {
	const result = await query(a, read, {
		from: "2026-10-31",
		to: "2026-11-02",
		compare: true,
	});
	expect(result.current).toMatchObject({
		overall: { days: 3, reported: 2, missing: 1 },
		native: { coverage: "partial" },
	});
	expect(result.pages.find((p) => p.path === "/shop")).toMatchObject({
		current: {
			observations: 2,
			opportunity: "unknown",
			overall: { clicks: 9, impressions: 243, ctr: 9 / 243 },
		},
		click_change: null,
	});
	expect(result.previous).toMatchObject({
		native: { coverage: "unavailable", unresolved_sessions: null },
	});
});
it("reads 100000 person events across 500 provider pages with no row fan-out (#447)", async () => {
	const { pool } = scratch();
	await pool.query(
		`insert into search_days(site_id,connection_id,property,day,scope,aggregation,coverage,fetched_at,total,pages,redacted,capped)
 select site_id,connection_id,property,'2026-11-10','overall','byProperty','reported',now(),total,
 (select jsonb_agg(jsonb_build_object('host','extended.test','path','/item-'||n,'clicks',n,'impressions',n*2,'ctr',.5,'position',4)) from generate_series(1,500)n),0,true
 from search_days where site_id=$1 and day='2026-11-01' and scope='overall'`,
		[a],
	);
	await pool.query(
		`with visits as (
 insert into sessions(id,site_id,visitor_id,started_at,last_activity_at,pageviews,events,duration_seconds,bounce,channel,source,landing_page,rules_version)
 select gen_random_uuid(),$1,decode(md5(n::text),'hex'),'2026-11-10T10:00Z','2026-11-10T10:02Z',1,2,120,false,'search','Google','/item-'||(n%500+1),1
 from generate_series(1,50000)n returning *
 )
 insert into events(received_at,type,site_id,name,session_id,visitor_id,hostname,path)
 select started_at+n*interval '1 minute',case when n=0 then 'pageview' else 'event' end,site_id,case when n>0 then 'signup' end,id,visitor_id,'extended.test',landing_page
 from visits cross join generate_series(0,1)n`,
		[a],
	);
	const before = performance.now();
	const report = await query(a, read, {
		from: "2026-11-10",
		to: "2026-11-10",
		compare: true,
	});
	console.info(
		"PG19 comparison with 500 provider labels and 100000 native events, milliseconds",
		Math.round(performance.now() - before),
	);
	expect(report).toMatchObject({
		omitted: 250,
		current: { native: { unresolved_sessions: 25000 } },
	});
	expect(report.pages).toHaveLength(250);
	expect(report.pages[0]).toMatchObject({
		path: "/item-500",
		current: { landings: 100, conversions: 100 },
	});
});
it("supplies server-ranked complete windows, deltas and offset for the dashboard (#447)", async () => {
	const losses = await query(a, read, { ...current, sort: "losses" });
	expect(losses).toMatchObject({
		sort: "losses",
		offset: 0,
		next_offset: null,
		changes: {
			overall: {
				clicks: 4,
				impressions: 130,
				ctr: 17 / 330 - 13 / 200,
				position: 0,
			},
			generativeAi: null,
		},
		pages: [{ path: "/shop", click_change: -7 }],
	});
	const gains = await query(a, read, { ...current, sort: "gains" });
	expect(gains.pages).toEqual([]);
	const review = await query(a, read, { ...current, sort: "opportunities" });
	expect(review.pages.map((p) => p.path)).toEqual(["/shop"]);
	const partial = await query(a, read, {
		...current,
		from: "2026-10-31",
		sort: "losses",
	});
	expect(partial).toMatchObject({
		pages: [],
		changes: { overall: null, generativeAi: null },
	});
	const page = await query(a, read, { ...current, offset: 1 });
	expect(page.pages.map((p) => p.path).sort()).toEqual(["/old", "/recent"]);
	for (const bad of [
		{ sort: "bad" },
		{ sort: "gains", compare: false },
		{ offset: -1 },
		{ offset: 62000 },
	])
		expect((await call(a, read, { ...current, ...bad })).status).toBe(400);
});
it("refuses a response after the connection is replaced during an authorized read (#447)", async () => {
	const { pool } = scratch();
	const original = PgEventStore.prototype.searchEvidence;
	const spy = vi
		.spyOn(PgEventStore.prototype, "searchEvidence")
		.mockImplementationOnce(async function (this: PgEventStore, q) {
			const result = await original.call(this, q);
			await pool.query(
				"update search_console_connections set revision=gen_random_uuid() where site_id=$1",
				[a],
			);
			return result;
		});
	try {
		expect((await call()).status).toBe(409);
	} finally {
		spy.mockRestore();
		await pool.query(
			"update search_console_connections set revision=r.revision from search_runs r where search_console_connections.site_id=r.site_id and r.site_id=$1",
			[a],
		);
	}
});
it("refuses even a previous-only overlap with an unfinished refresh (#447)", async () => {
	const { pool } = scratch();
	await pool.query(
		"update search_runs set pending=datemultirange(daterange('2026-10-31','2026-10-31','[]')) where site_id=$1",
		[a],
	);
	try {
		expect((await call()).status).toBe(409);
		expect((await call(a, read, { ...current, compare: false })).status).toBe(
			200,
		);
	} finally {
		await pool.query("update search_runs set pending='{}' where site_id=$1", [
			a,
		]);
	}
});
it("never restores purged slices from a read that raced the removal (#447)", async () => {
	const { pool } = scratch();
	const original = PgEventStore.prototype.searchEvidence;
	const spy = vi
		.spyOn(PgEventStore.prototype, "searchEvidence")
		.mockImplementationOnce(async function (this: PgEventStore, q) {
			const result = await original.call(this, q);
			await pool.query(
				"update search_runs set generation=gen_random_uuid() where site_id=$1",
				[b],
			);
			return result;
		});
	try {
		expect((await call(b, other)).status).toBe(409);
	} finally {
		spy.mockRestore();
	}
});
it("rejects ambiguous hosts, other search providers and unmarked conversions (#447)", async () => {
	const { pool } = scratch();
	const insert = await pool.query(
		`insert into events(received_at,type,site_id,session_id,visitor_id,hostname,path)
 select started_at,'pageview',site_id,id,visitor_id,'shop.extended.test',landing_page
 from sessions where site_id=$1 and started_at='2026-11-01T07:00Z' returning id`,
		[a],
	);
	await pool.query(
		"update sessions set source='Bing' where site_id=$1 and started_at='2026-11-02T07:59Z'",
		[a],
	);
	await pool.query(
		"update tracking_plan_events set conversion=false where site_id=$1 and name='signup'",
		[a],
	);
	try {
		const result = await query();
		expect(result.current).toMatchObject({
			native: {
				unresolved_sessions: 3,
				unresolved_movements: 4,
				conversion_declared: false,
			},
		});
		expect(result.pages.find((p) => p.path === "/shop")?.current).toMatchObject(
			{
				landings: 0,
				conversions: null,
				revenue: [{ currency: "EUR", net_minor: 0 }],
			},
		);
	} finally {
		await pool.query("delete from events where site_id=$1 and id=$2", [
			a,
			insert.rows[0].id,
		]);
		await pool.query(
			"update sessions set source='Google' where site_id=$1 and started_at='2026-11-02T07:59Z'",
			[a],
		);
		await pool.query(
			"update tracking_plan_events set conversion=true where site_id=$1 and name='signup'",
			[a],
		);
	}
});
it("uses the spring Pacific boundary and refuses an open day (#447)", async () => {
	const spring = await query(a, read, { from: "2026-03-08", to: "2026-03-08" });
	expect(spring.current).toMatchObject({
		start: "2026-03-08T08:00:00.000Z",
		end: "2026-03-09T07:00:00.000Z",
	});
	expect(
		(await call(a, read, { from: "2026-11-30", to: "2026-11-30" })).status,
	).toBe(409);
});
