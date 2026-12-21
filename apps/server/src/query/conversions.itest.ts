import { resolve } from "node:path";

import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "../app.js";
import { runMigrations } from "../db/migrate.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgOwnerStore } from "../store/pg-owner-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import type { Site } from "../store/site-store.js";
import {
	captureLogger,
	ownerSession,
	get as plainGet,
	serveApp,
	type TestSession,
	testOptions,
} from "../test-helpers.js";
import { eventsOf } from "../testing/query-fixture.js";
import { VISITS } from "../testing/revenue-fixture.js";
import { useScratchDatabase } from "../testing/scratch.js";

const scratch = useScratchDatabase();
let session: TestSession | undefined;
const owners = () => new PgOwnerStore(scratch().pool);
const get: typeof plainGet = (port, path, options = {}) =>
	plainGet(port, path, {
		...options,
		headers: { ...session?.headers, ...options.headers },
	});
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

let r: Site;
let w: Site;
let traffic: Site;
let port = 0;
let close: () => Promise<void> = async () => {};
const { logger } = captureLogger();

beforeAll(async () => {
	const pool = scratch().pool;
	await runMigrations({ pool, directory });
	session = await ownerSession(owners());
	await pool.query(
		`create table events_2026_10 partition of events for values from ('2026-10-01T00:00:00Z') to ('2026-11-01T00:00:00Z')`,
	);
	await pool.query(
		`create table events_2026_11 partition of events for values from ('2026-11-01T00:00:00Z') to ('2026-12-01T00:00:00Z')`,
	);
	const sites = new PgSiteStore(pool);
	const store = new PgEventStore(pool);
	r = await sites.create({
		slug: "r",
		name: "R",
		hostnames: ["r.test"],
		timeZone: "America/New_York",
		baseCurrency: "EUR",
		settings: { analytics_mode: "extended" as const },
	});
	w = await sites.create({
		slug: "w",
		name: "W",
		hostnames: ["w.test"],
		timeZone: "UTC",
		baseCurrency: "EUR",
		settings: { analytics_mode: "extended" as const },
	});
	traffic = await sites.create({
		slug: "traffic",
		name: "Traffic",
		hostnames: ["traffic.test"],
		timeZone: "America/New_York",
		baseCurrency: "EUR",
		settings: { analytics_mode: "extended" as const },
	});
	await pool.query(
		"insert into tracking_plan_events(site_id,name,description,conversion) values ($1,'signup','Joins',true)",
		[traffic.id],
	);
	const app = createApp(
		testOptions({
			owners: owners(),
			dashboardOrigin: "http://127.0.0.1:9",
			store,
			sites,
			logger,
			now: () => new Date("2026-12-01T12:00:00Z"),
		}),
	);
	const served = await serveApp(app, logger);
	port = served.port;
	close = served.close;
});
afterAll(async () => {
	await close();
});

interface Reply {
	status: number;
	text: string;
	// biome-ignore lint/suspicious/noExplicitAny: a test reads whatever came back
	json: any;
}

async function post(path: string, body: unknown): Promise<Reply> {
	const payload = JSON.stringify(body);
	const res = await get(port, path, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"content-length": String(Buffer.byteLength(payload)),
		},
		body: payload,
	});
	const text = res.body.toString();
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		json = undefined;
	}
	return { status: res.status, text, json };
}

function ok(res: Reply) {
	expect(res.status, res.text).toBe(200);
	return res.json;
}

const range = { from: "2026-10-01", to: "2026-10-31" };
const query = (
	dimension: string,
	extra: Record<string, unknown> = {},
	site = r,
) =>
	post(`/v1/sites/${site.id}/query/breakdown`, {
		dimension,
		range,
		metrics: ["visitors"],
		conversions: true,
		...extra,
	});

it("counts each visitor once in qualifying sessions, independent of first-touch money", async () => {
	const pool = scratch().pool;
	const visit = VISITS[0];
	if (!visit?.source) throw new Error("Missing session fixture.");
	const store = new PgEventStore(pool);
	for (const [i, label] of [
		"books",
		"books",
		"music",
		null,
		"books",
		"books",
	].entries()) {
		const at = i === 5 ? "2026-10-01T03:59:59Z" : "2026-10-01T04:00:00Z";
		const event = {
			at,
			type: "event" as const,
			path: "/thanks",
			name: i === 1 || i === 2 ? "read" : "signup",
		};
		await store.insertBatch(
			eventsOf(r, {
				...visit,
				n: i + 1,
				visitor: i === 4 ? 2 : i + 1,
				source: { ...visit.source, source: label, landingPage: "/shop" },
				events: [
					{ at, type: "pageview", path: i === 4 ? "/other" : "/shop" },
					event,
					event,
				],
			}),
		);
	}
	await pool.query(
		"insert into tracking_plan_events(site_id,name,description,conversion) values ($1,'signup','Joins',true),($1,'read','Reads',false),($2,'read','Reads',true)",
		[r.id, w.id],
	);
	const euro = (net_minor: number) => ({
		currency: "EUR",
		minor_unit_digits: 2,
		net_minor,
	});
	const goals = (path: string, extra: Record<string, unknown> = {}) =>
		post(`/v1/sites/${r.id}/query/${path}`, {
			range,
			metrics: ["visitors"],
			conversions: true,
			...extra,
		});
	expect((await goals("totals", { metrics: ["sessions"] })).status).toBe(400);
	expect((await goals("timeseries", { history: "combined" })).status).toBe(400);
	expect(
		(
			await goals("timeseries", {
				interval: "hour",
				range: { from: "2026-10-01", to: "2026-11-01" },
			})
		).status,
	).toBe(400);
	expect(ok(await goals("totals", { compare: true }))).toMatchObject({
		metrics: { visitors: 4 },
		conversions: { visitors: 3, rate: 0.75 },
		comparison: { conversions: { visitors: 1, rate: 1 } },
	});
	const days = ok(await goals("timeseries", { interval: "day" })).points;
	expect(days[0].conversions).toEqual({ visitors: 3, rate: 0.75 });
	expect(days[1].conversions).toEqual({ visitors: 0, rate: null });
	const fall = ok(
		await goals("timeseries", {
			interval: "hour",
			range: { from: "2026-11-01", to: "2026-11-01" },
		}),
	).points;
	expect(fall).toHaveLength(25);
	expect(fall[1].label).toEqual(fall[2].label);
	await pool.query(
		"update tracking_plan_events set conversion=true where site_id=$1 and name='read'",
		[r.id],
	);
	expect(ok(await goals("totals")).conversions).toEqual({
		visitors: 4,
		rate: 1,
	});
	await pool.query(
		"update tracking_plan_events set conversion=false where site_id=$1 and name='read'",
		[r.id],
	);
	const net = async () => ok(await query("source")).rows[0].conversions.revenue;
	expect(await net()).toBeNull();
	await pool.query(
		`insert into stripe_webhook_secrets (site_id,livemode,ciphertext,nonce,tag,key_version)
		values ($1,false,$2,$3,$4,1)`,
		[r.id, Buffer.alloc(1), Buffer.alloc(12), Buffer.alloc(16)],
	);
	expect(await net()).toBeNull();
	await pool.query(
		"update stripe_webhook_secrets set livemode=true where site_id=$1",
		[r.id],
	);
	expect(await net()).toEqual([euro(0)]);
	await pool.query("delete from stripe_webhook_secrets where site_id=$1", [
		r.id,
	]);
	// With no marked goals, only a live connection can distinguish
	// a measured zero from missing money before the first payment.
	await pool.query(
		"update tracking_plan_events set conversion=false where site_id=$1 and name='signup'",
		[r.id],
	);
	const unmarkedNet = async () => ok(await query("source")).rows[0].revenue;
	await pool.query(
		`insert into polar_connections(site_id,livemode,scope,ciphertext,nonce,tag,key_version)
		values ($1,false,'{}',$2,$3,$4,1)`,
		[r.id, Buffer.alloc(1), Buffer.alloc(12), Buffer.alloc(16)],
	);
	expect(await unmarkedNet()).toBeUndefined();
	await pool.query(
		"update polar_connections set livemode=true where site_id=$1",
		[r.id],
	);
	expect(await unmarkedNet()).toEqual([euro(0)]);
	await pool.query("delete from polar_connections where site_id=$1", [r.id]);
	await pool.query(
		"update tracking_plan_events set conversion=true where site_id=$1 and name='signup'",
		[r.id],
	);
	await pool.query(
		`insert into revenue_events(site_id,provider,provider_object_id,type,occurred_at,received_at,
		amount_minor,currency,livemode,attribution_state,attribution_basis,attributed_at,first_channel,last_channel,first_source,last_source,first_landing_page)
		select $1,'flow',id,'payment',at::timestamptz,now(),amount,currency,live,'attributed','user',now(),'search','social',label,'music','/shop'
		from (values ('1','books',123,'EUR',true,'2026-10-01T04:00Z'),('2','books',999,'EUR',false,'2026-10-02'),
			('3','music',800,'JPY',true,'2026-11-01T03:59Z'),('4','books',990,'EUR',true,'2026-10-01T03:59Z'),
			('5',null,45,'EUR',true,'2026-10-04'),('6','absent',9999,'EUR',true,'2026-10-04')) p(id,label,amount,currency,live,at)`,
		[r.id],
	);
	await pool.query(
		`insert into revenue_events(site_id,provider,provider_object_id,type,occurred_at,received_at,
		amount_minor,currency,livemode,attribution_state,attribution_basis,attributed_at,first_channel,last_channel,first_source,last_source,first_landing_page,payment_object_id)
		select $1,'flow',id,kind,'2026-10-25',now(),amount,'EUR',true,'attributed','user',now(),'search','social','books','music','/shop','1'
		from (values ('re','refund',50),('re','refund_reversed',50),('dp','dispute',20)) t(id,kind,amount)`,
		[r.id],
	);
	await pool.query(
		`insert into revenue_events(site_id,provider,provider_object_id,type,occurred_at,received_at,amount_minor,currency,livemode)
		values ($1,'flow','unassigned','payment','2026-10-25',now(),1000,'EUR',true)`,
		[r.id],
	);
	expect((await query("source", { metrics: ["sessions"] })).status).toBe(400);
	const emptyDay = ok(
		await query("source", {
			range: { from: "2026-10-01", to: "2026-10-01" },
			filters: [{ dimension: "source", operator: "eq", value: "music" }],
		}),
	);
	expect(emptyDay.rows[0].conversions.revenue).toEqual([euro(0)]);
	await pool.query(
		`update revenue_events set amount_minor=246,currency='USD',settled_currency='EUR',settled_amount_minor=123 where provider_object_id='1'`,
	);
	const books = ok(await query("source", { limit: 1 })).rows[0];
	expect(
		ok(
			await query("source", {
				filters: [{ dimension: "kind", operator: "neq", value: "bot" }],
			}),
		).rows[0].conversions.revenue,
	).toBeNull();
	expect(books).toMatchObject({
		value: "books",
		metrics: { visitors: 2 },
		conversions: { visitors: 2, rate: 1, revenue: [euro(103)] },
	});
	const music = ok(await query("source", { limit: 1, offset: 1 })).rows[0];
	expect(music).toMatchObject({
		value: "music",
		conversions: {
			visitors: 0,
			rate: 0,
			revenue: [
				euro(0),
				{ currency: "JPY", net_minor: 800, minor_unit_digits: 0 },
			],
		},
	});
	expect(ok(await query("source", { offset: 2 })).rows[0]).toMatchObject({
		value: null,
		conversions: { visitors: 1, rate: 1, revenue: [euro(45)] },
	});
	const onlyBooks = {
		filters: [{ dimension: "source", operator: "eq", value: "books" }],
	};
	expect(
		ok(await query("landing_page", onlyBooks)).rows[0].conversions.revenue,
	).toEqual([euro(103)]);
	const top = ok(await query("page_path", onlyBooks)).rows.find(
		(x: { value: string }) => x.value === "/shop",
	);
	expect(top.conversions).toEqual({ visitors: 1, rate: 0.5, revenue: null });
	expect(ok(await query("exit_page")).rows[0].conversions.revenue).toBeNull();
	const filterPage = {
		filters: [{ dimension: "page_path", operator: "eq", value: "/shop" }],
	};
	expect(ok(await query("source", filterPage)).rows[0].conversions).toEqual({
		visitors: 1,
		rate: 0.5,
		revenue: null,
	});
	expect(
		ok(await query("source", { conversions: false })).rows[0],
	).not.toHaveProperty("conversions");
	await pool.query(
		"update tracking_plan_events set conversion=false where site_id=$1",
		[r.id],
	);
	expect(ok(await query("source")).rows[0]).not.toHaveProperty("conversions");
	expect(ok(await query("source")).rows[0].revenue).toEqual([euro(103)]);
	expect(ok(await goals("totals"))).not.toHaveProperty("conversions");
});

it("counts marked sessions within the selected kinds and leaves server-only rates undefined", async () => {
	const store = new PgEventStore(scratch().pool);
	const at = "2026-10-10T12:00:00Z";
	const day = { from: "2026-10-10", to: "2026-10-10" };
	for (const [i, kind] of (
		["person", "agent", "agent", "bot"] as const
	).entries()) {
		const batch = eventsOf(traffic, {
			site: "A",
			n: 20 + i,
			visitor: 20 + i,
			source: null,
			events: [
				{
					at,
					type: "event",
					path: "/shop",
					name: i === 1 || i === 3 ? "signup" : "read",
				},
			],
		});
		for (const event of batch) {
			if (event.session) event.session.kind = kind;
		}
		await store.insertBatch(batch);
	}
	const time = new Date(at);
	await store.insertServerEvents(
		[
			{
				siteId: traffic.id,
				userId: "server-only",
				type: "event",
				name: "signup",
				receivedAt: time,
				properties: {},
				idempotencyKey: "server-signup",
				kind: "crawler",
			},
		],
		time,
	);
	const counts = (
		visitors: number,
		converted: number,
		rate: number | null,
	) => ({
		metrics: { visitors },
		conversions: { visitors: converted, rate, revenue: null },
	});
	const paths = async (filters: unknown[] = []) =>
		ok(await query("page_path", { range: day, filters }, traffic)).rows;
	expect(await paths()).toMatchObject([counts(1, 0, 0)]);
	expect(
		await paths([{ dimension: "kind", operator: "eq", value: "agent" }]),
	).toMatchObject([counts(2, 1, 0.5)]);
	expect(
		await paths([
			{ dimension: "kind", operator: "in", values: ["person", "agent"] },
		]),
	).toMatchObject([counts(3, 1, 1 / 3)]);
	expect(
		ok(
			await query(
				"kind",
				{ range: day, metrics: ["visitors", "events"] },
				traffic,
			),
		).rows,
	).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				value: "bot",
				...counts(1, 1, 1),
				metrics: { visitors: 1, events: 1 },
			}),
			expect.objectContaining({
				value: "crawler",
				...counts(0, 0, null),
				metrics: { visitors: 0, events: 1 },
			}),
		]),
	);
});

it("cuts a session at local midnight for daily rates and counts its visitor once for both days", async () => {
	const store = new PgEventStore(scratch().pool);
	await store.insertBatch(
		eventsOf(traffic, {
			site: "A",
			n: 30,
			visitor: 30,
			source: null,
			events: [
				{ at: "2026-10-21T03:59:59Z", type: "pageview", path: "/shop" },
				{
					at: "2026-10-21T04:00:00Z",
					type: "event",
					name: "signup",
					path: "/shop",
				},
			],
		}),
	);
	const check = async (from: string, to: string, converted: number) => {
		expect(
			ok(await query("page_path", { range: { from, to } }, traffic)).rows,
		).toMatchObject([
			{
				value: "/shop",
				metrics: { visitors: 1 },
				conversions: { visitors: converted, rate: converted },
			},
		]);
	};
	await check("2026-10-20", "2026-10-20", 0);
	await check("2026-10-21", "2026-10-21", 1);
	await check("2026-10-20", "2026-10-21", 1);
});

it.each(["extended", "privacy"] as const)(
	"reconciles mobile Search, unrecorded countries and overlapping goals in %s (#529)",
	async (analytics_mode) => {
		const pool = scratch().pool;
		const site = await new PgSiteStore(pool).create({
			slug: "scope-" + analytics_mode,
			name: "Scope",
			hostnames: ["scope-" + analytics_mode + ".test"],
			timeZone: "UTC",
			baseCurrency: "EUR",
			settings: { analytics_mode },
		});
		const source = VISITS[0]?.source;
		if (!source) throw Error("Missing session fixture");
		const at = "2026-10-14T11:00:00Z";
		const store = new PgEventStore(pool);
		for (const [i, channel] of (
			["search", "search", "social", "search"] as const
		).entries()) {
			const items = eventsOf(site, {
				site: "A",
				n: (analytics_mode === "privacy" ? 90 : 80) + i,
				visitor: i === 2 ? 81 : 80 + i,
				source: { ...source, channel },
				events: [
					{ at, type: "pageview", path: "/shop" },
					...(i === 3
						? []
						: [
								{ at, type: "event" as const, path: "/shop", name: "signup" },
								{
									at,
									type: "event" as const,
									path: "/shop",
									name: i === 0 ? "signup" : "purchase",
								},
							]),
				],
			});
			for (const row of items)
				if (row.session) {
					row.session.country = i === 1 ? "unknown" : i === 2 ? null : "SE";
					row.session.agent = {
						device: i === 3 ? "desktop" : "mobile",
						browser: "Chrome",
						browserMajor: 122,
						os: "Android",
						osMajor: 13,
					};
				}
			await store.insertBatch(items);
		}
		const filters = [
			{ dimension: "device", operator: "eq", value: "mobile" },
			{ dimension: "channel", operator: "eq", value: "search" },
		];
		const report = (extra: Record<string, unknown>) =>
			post(`/v1/sites/${site.id}/query/totals`, {
				metrics: ["visitors"],
				range,
				conversions: true,
				...extra,
			});
		expect(ok(await report({ filters }))).not.toHaveProperty("conversions");
		await pool.query(
			"insert into tracking_plan_events(site_id,name,description,conversion) values ($1,'signup','Joins',true),($1,'purchase','Buys',true)",
			[site.id],
		);
		expect(ok(await report({ filters }))).toMatchObject({
			metrics: { visitors: 2 },
			conversions: { visitors: 2, rate: 1 },
		});
		expect(ok(await report({}))).toMatchObject({
			metrics: { visitors: 3 },
			conversions: { visitors: 2, rate: 2 / 3 },
		});
		const channels = ok(await query("channel", {}, site)).rows;
		expect(
			channels.map(
				(r: { conversions: { visitors: number } }) => r.conversions.visitors,
			),
		).toEqual([2, 1]);
		const countries = ok(
			await query(
				"country",
				{ metrics: ["sessions"], conversions: false },
				site,
			),
		);
		expect(countries.country_lookup.status).toBe("unconfigured");
		expect(countries.rows).toHaveLength(3);
		expect(countries.rows).toEqual(
			expect.arrayContaining([
				{ value: "SE", metrics: { sessions: 2 } },
				{ value: "unknown", metrics: { sessions: 1 } },
				{ value: null, metrics: { sessions: 1 } },
			]),
		);
		if (analytics_mode === "privacy")
			expect(
				(
					await report({
						filters: [
							{ dimension: "device", operator: "contains", value: "mobile" },
						],
					})
				).status,
			).toBe(403);
	},
);
