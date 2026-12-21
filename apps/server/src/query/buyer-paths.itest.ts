import { randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "../app.js";
import { runMigrations } from "../db/migrate.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgKeyStore } from "../store/pg-key-store.js";
import { PgOwnerStore } from "../store/pg-owner-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import {
	captureLogger,
	get,
	serveApp,
	testKey,
	testOptions,
} from "../test-helpers.js";
import { useScratchDatabase } from "../testing/scratch.js";

const scratch = useScratchDatabase();
const logs = captureLogger();
const zone = "Europe/Oslo";
const range = { from: "2026-03-29", to: "2026-03-29" };
// The selected day is only 23 hours long.
const start = "2026-03-28T23:00:00Z";
const end = "2026-03-29T22:00:00Z";
const asOf = "2026-04-01T11:59:55Z";
const prior = "2026-03-28T21:00:00Z";
const paid = "2026-03-29T09:00:00Z";
const visitor = randomBytes(16);
let a: string, b: string;
let server: Awaited<ReturnType<typeof serveApp>>;
let read: { authorization: string }, manage: { authorization: string };

async function query(
	body: unknown = { range },
	site = a,
	auth = read,
	report = "buyer-paths",
) {
	const response = await get(server.port, `/v1/sites/${site}/query/${report}`, {
		method: "POST",
		headers: { ...auth, "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	return {
		status: response.status,
		body: JSON.parse(response.body.toString()),
	};
}

// Every account and every unlinked session intentionally share a visitor id.
async function session(
	site: string,
	user: string | null,
	pages: string[],
	options: {
		kind?: string;
		eventKind?: string;
		at?: string;
		linked?: string;
		custom?: boolean;
	} = {},
) {
	const id = randomUUID();
	const at = options.at ?? prior;
	const kind = options.kind ?? "person";
	const db = scratch().pool;
	await db.query(
		`insert into sessions(id,site_id,visitor_id,started_at,last_activity_at,entry_page,exit_page,pageviews,events,duration_seconds,bounce,channel,landing_page,rules_version,kind)
 values ($1,$2,$3,$4,$4,'/','/',1,1,0,true,'direct','/',1,$5)`,
		[id, site, visitor, at, kind],
	);
	if (user !== null)
		await db.query(
			`insert into identity_links(session_id,site_id,visitor_id,user_id,linked_at,proof) values ($1,$2,$3,$4,$5,'backend')`,
			[id, site, visitor, user, options.linked ?? at],
		);
	for (const path of pages)
		await db.query(
			`insert into events(received_at,site_id,type,name,origin,visitor_id,session_id,hostname,path,kind)
 values($1,$2,$3,$4,'browser',$5,$6,'example.test',$7,$8)`,
			[
				at,
				site,
				options.custom ? "event" : "pageview",
				options.custom ? "signup" : null,
				visitor,
				id,
				path,
				options.eventKind ?? kind,
			],
		);
	return id;
}
async function payment(
	site: string,
	user: string | null,
	at: string,
	options: {
		live?: boolean;
		type?: string;
		amount?: number;
		session?: string;
		received?: string;
	} = {},
) {
	await scratch().pool.query(
		`insert into revenue_events(site_id,provider,provider_object_id,type,occurred_at,received_at,
 amount_minor,currency,livemode,user_id,session_id) values($1,'manual',$2,$3,$4,$5,$6,'USD',$7,$8,$9)`,
		[
			site,
			randomUUID(),
			options.type ?? "payment",
			at,
			options.received ?? at,
			options.amount ?? 100,
			options.live ?? true,
			user,
			options.session ?? null,
		],
	);
}

beforeAll(async () => {
	const { pool } = scratch();
	await runMigrations({
		pool,
		directory: resolve(import.meta.dirname, "../../../../db/migrations"),
	});
	const store = new PgEventStore(pool);
	await store.ensurePartitions(new Date("2026-03-01"), new Date("2026-04-01"));
	const sites = new PgSiteStore(pool);
	const make = async (slug: string) =>
		(
			await sites.create({
				name: slug,
				slug,
				hostnames: [`${slug}.test`],
				timeZone: zone,
				baseCurrency: "USD",
				settings: { analytics_mode: "extended" as const },
			})
		).id;
	a = await make("first");
	b = await make("second");
	const keys = new PgKeyStore(pool);
	read = (await testKey(keys, { scopes: ["read"], siteId: a })).headers;
	manage = (await testKey(keys, { scopes: ["manage"] })).headers;
	server = await serveApp(
		createApp(
			testOptions({
				store,
				keys,
				owners: new PgOwnerStore(pool),
				sites,
				logger: logs.logger,
				dashboardOrigin: "http://127.0.0.1:9",
				now: () => new Date("2026-04-01T12:00:00Z"),
			}),
		),
	);
	await scratch().pool.query(
		"insert into shared_visitors(site_id,visitor_id,marked_at) values ($1,$2,$3)",
		[a, visitor, prior],
	);
	// A and B have identical sequences. The older page predates this payment period.
	await session(a, "account-A", ["/start"]);
	await session(a, "account-A", ["/buy"], { at: start });
	await session(a, "account-B", ["/start", "/buy"]);
	await payment(a, "account-A", paid);
	await payment(a, "account-A", paid);
	await payment(a, "account-A", end);
	await payment(a, "account-A", prior, { live: false });
	await payment(a, "account-A", prior, { amount: 0 });
	await payment(a, "account-B", start);
	await session(a, "account-A", ["/at-payment"], { at: paid });
	await session(a, "account-A", ["/later"], { at: end });
	await session(a, "account-A", ["/custom"], { custom: true });
	await session(a, "account-A", ["/bot"], { kind: "bot" });
	await session(a, "account-A", ["/agent"], { kind: "agent" });
	await session(a, "account-A", ["/too-late"], { linked: asOf });
	const neither = await session(a, null, ["/unlinked"]);
	await payment(a, null, paid, { session: neither });
	await payment(a, null, paid);
	const unrelated = await session(a, "someone-else", ["/someone-else"]);
	await payment(a, "account-C", paid, { session: unrelated });
	await session(a, "account-C", ["/z"]);
	// A checkout with no user names a linked session. Only the last five pages remain.
	const linked = await session(a, "account-D", [
		"/discard",
		"/a",
		"/c",
		"/c",
		"/e",
		"/b",
	]);
	await payment(a, null, paid, { session: linked });
	await payment(a, "account-D", "2026-03-29T09:01Z");
	await session(a, "account-D", ["/after-checkout"], {
		at: "2026-03-29T09:00:01Z",
	});
	await payment(a, "account-E", paid);
	// The same consistency checks as a single journey. A bad event row
	// outside its session or carrying a different visitor cannot add pages.
	const mismatch = await session(a, "account-E", ["/bad-visitor", "/outside"]);
	await pool.query(
		"update events set visitor_id=$2 where session_id=$1 and path='/bad-visitor'",
		[mismatch, randomBytes(16)],
	);
	await pool.query(
		"update events set received_at=$2 where session_id=$1 and path='/outside'",
		[mismatch, start],
	);
	// A second site shares an account name, not the payments or pages.
	await session(b, "account-A", ["/other-site"]);
	await payment(b, "account-A", prior);
	await payment(b, "foreign", paid);
	const wrongSite = await session(b, "only-b", ["/other"]);
	await payment(a, null, paid, { session: wrongSite });
	// Earlier first payment arrives out of order.
	await payment(a, "earlier", paid);
	await payment(a, "earlier", prior, { received: end });
	await payment(a, "too-late", paid, { received: asOf });
	await payment(a, "later", end);
	await payment(a, "renewal", paid, { type: "renewal" });
	await payment(a, "test", paid, { live: false });
	// This link exists but is too late for this snapshot.
	const futureLink = await session(a, "after-cutoff", ["/future"], {
		linked: asOf,
	});
	await payment(a, null, paid, { session: futureLink });
});

afterAll(async () => {
	await server?.close();
});

const rows = [
	{ pages: ["/start", "/buy"], buyers: 2, truncated: 0 },
	{ pages: ["/a", "/c", "/c", "/e", "/b"], buyers: 1, truncated: 1 },
	{ pages: ["/z"], buyers: 1, truncated: 0 },
];
it("groups only each buyer's own earlier human page views and counts each first live payment once", async () => {
	const result = await query();
	expect(result.status).toBe(200);
	expect(result.body).toEqual({
		site_id: a,
		as_of: new Date(asOf).toISOString(),
		range: {
			from_date: range.from,
			to_date: range.to,
			time_zone: zone,
			from: new Date(start).toISOString(),
			to: new Date(end).toISOString(),
		},
		buyers: 5,
		without_pages: 1,
		limit: 25,
		has_more: false,
		rows,
	});
	const log = logs.lines.join("");
	expect(log).not.toContain("account-A");
	expect(log).not.toContain("/someone-else");
	expect(log).not.toContain("/start");
});
it("limits after grouping and tie breaking while keeping the buyer denominator", async () => {
	const result = await query({ range, limit: 2 });
	expect(result.status).toBe(200);
	expect(result.body).toMatchObject({
		buyers: 5,
		without_pages: 1,
		limit: 2,
		has_more: true,
		rows: rows.slice(0, 2),
	});
	const empty = await query({ range: { preset: "today" } });
	expect(empty.body).toMatchObject({ buyers: 0, without_pages: 0, rows: [] });
});
it("refuses other sites and keys without read", async () => {
	expect((await query({ range }, b)).status).toBe(404);
	expect((await query({ range }, a, manage)).status).toBe(403);
});
it("refuses invalid dates, unknown options and unbounded output", async () => {
	for (const bad of [
		{ range, limit: 0 },
		{ range, limit: 101 },
		{ range, limit: 1.5 },
		{ range, mode: "test" },
		{ range: { from: "2026-02-31", to: "2026-03-01" } },
	]) {
		expect((await query(bad)).status).toBe(400);
	}
});

// Deliberately inconsistent rows isolate the two kind checks. A normal
// relabel updates both together, so either check alone would otherwise pass.
it.each([
	{ day: "2026-03-26", kind: "person", eventKind: "agent" },
	{ day: "2026-03-27", kind: "bot", eventKind: "person" },
])(
	"excludes pages with event kind $eventKind and session kind $kind",
	async ({ day, kind, eventKind }) => {
		const user = `buyer-${day}`;
		const at = `${day}T08:00:00Z`;
		await session(a, user, ["/allowed"], { at });
		await session(a, user, ["/wrong-kind"], { at, kind, eventKind });
		await payment(a, user, `${day}T09:00:00Z`);
		const report = await query({ range: { from: day, to: day } });
		expect(report.status).toBe(200);
		expect(report.body).toMatchObject({
			buyers: 1,
			without_pages: 0,
			rows: [{ pages: ["/allowed"], buyers: 1, truncated: 0 }],
		});
	},
);

it("reflects a changed traffic label without changing the buyer total", async () => {
	const store = new PgEventStore(scratch().pool);
	const account = { type: "user", actor: "account-C" } as const;
	await store.writeOverride(a, account, "bot", null);
	try {
		const report = await query();
		expect(report.body).toMatchObject({
			buyers: 5,
			without_pages: 2,
			rows: rows.slice(0, 2),
		});
	} finally {
		await store.writeOverride(a, account, null, null);
	}
	expect((await query()).body).toMatchObject({
		buyers: 5,
		without_pages: 1,
		rows,
	});
});

const timing = (body: unknown = { range }, site = a, auth = read) =>
	query(body, site, auth, "purchase-time");

it("times the earliest retained linked visit across payment days and counts unidentified rows separately", async () => {
	const report = await timing();
	expect(report.status).toBe(200);
	expect(report.body).toEqual({
		site_id: a,
		as_of: new Date(asOf).toISOString(),
		range: {
			from_date: range.from,
			to_date: range.to,
			time_zone: zone,
			from: new Date(start).toISOString(),
			to: new Date(end).toISOString(),
		},
		window: "earliest_retained_linked_person_session_to_first_live_payment",
		buyers: 5,
		eligible: 5,
		without_session: 0,
		unlinked_payments: 4,
		median_seconds: 43200,
		buckets: { under_hour: 0, hour_to_day: 5, day_to_week: 0, week_or_more: 0 },
	});
});

it("uses elapsed seconds, exact bucket edges and the continuous median, ignoring non-person and missing evidence", async () => {
	const day = "2026-03-31";
	const at = "2026-03-31T12:00:00Z";
	const before = (seconds: number) =>
		new Date(Date.parse(at) - seconds * 1000).toISOString();
	for (const seconds of [3599, 3600, 86400, 604800, 0, -1]) {
		const account = `elapsed-${seconds}`;
		await session(a, account, [], { at: before(seconds) });
		await payment(a, account, at);
	}
	// A more recent visit must not move this buyer into the first bucket.
	await session(a, "elapsed-604800", [], { at: before(60) });
	for (const kind of ["agent", "bot"]) {
		await session(a, kind, [], { at: prior, kind });
		await payment(a, kind, at);
	}
	await session(b, "missing", [], { at: prior });
	await session(a, "missing", [], { at: prior, linked: asOf });
	await payment(a, "missing", at);
	const report = await timing({ range: { from: day, to: day } });
	expect(report.body).toMatchObject({
		buyers: 9,
		eligible: 4,
		without_session: 5,
		unlinked_payments: 0,
		median_seconds: 45000,
		buckets: { under_hour: 1, hour_to_day: 1, day_to_week: 1, week_or_more: 1 },
	});
});

it("keeps an unknown median distinct from zero without eligible buyers", async () => {
	const empty = await timing({ range: { preset: "today" } });
	expect(empty.body).toMatchObject({
		buyers: 0,
		eligible: 0,
		without_session: 0,
		unlinked_payments: 0,
		median_seconds: null,
		buckets: { under_hour: 0, hour_to_day: 0, day_to_week: 0, week_or_more: 0 },
	});
});
it("restricts purchase time to this site, read scope and valid ranges only", async () => {
	expect((await timing({ range }, b)).status).toBe(404);
	expect((await timing({ range }, a, manage)).status).toBe(403);
	expect((await timing({ range, mode: "test" })).status).toBe(400);
	expect(
		(await timing({ range: { from: "2026-02-31", to: "2026-03-01" } })).status,
	).toBe(400);
});
