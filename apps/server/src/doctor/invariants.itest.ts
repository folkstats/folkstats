import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { run } from "@folkstats/cli";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { runMigrations } from "../db/migrate.js";
import { createQueryPool } from "../db/pool.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import type { Site } from "../store/site-store.js";
import {
	fakeKeyStore,
	get,
	serveApp,
	testKey,
	testOptions,
} from "../test-helpers.js";
import { useScratchDatabase } from "../testing/scratch.js";

/**
 * The session invariants (#185) on a real Postgres: the route that counts the
 * rows that break each of the four, and the `invariants` check of `doctor`
 * that reads it, run as the CLI runs it against a server on a loopback port.
 *
 * Each invariant is broken by writing a row with SQL, on a site of its own,
 * beside a session and its event that hold. A site with no session is not a
 * pass. A count that runs past the time limit makes the check blind. Sites
 * are walls: a broken row on one site never shows on another, and an event
 * that names another site's session id is an event without a session.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

let sites: PgSiteStore;
let port = 0;
let slowPort = 0;
let key = "";
let home = "";
const closers: (() => Promise<void>)[] = [];
let pool: pg.Pool;

/** The statement of the counts, which the slow store holds past its limit. */
const COUNTS = /full join/;

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	sites = new PgSiteStore(scratch().pool);
	const store = new PgEventStore(scratch().pool);
	await store.ensurePartitions(
		new Date("2026-11-01T00:00:00Z"),
		new Date("2026-12-31T00:00:00Z"),
	);
	const keys = fakeKeyStore();
	key = (await testKey(keys, { scopes: ["read"] })).key;
	home = mkdtempSync(join(tmpdir(), "mm-invariants-itest-"));
	const served = await serveApp(
		createApp(
			testOptions({
				dashboardOrigin: "http://127.0.0.1:9",
				store,
				sites,
				keys,
				now: () => new Date(),
			}),
		),
	);
	port = served.port;
	closers.push(served.close);
	// A second server whose query store sleeps before the statement of the
	// counts, in the same transaction, so the store's own time limit of 300 ms
	// stops it. Nothing else of the request is slowed.
	// The server's own query pool, whose clients keep a listener of their own,
	// so the session the time limit ends is no uncaught error.
	pool = createQueryPool(scratch().url);
	const slowPool = {
		connect: async () => {
			const client = await pool.connect();
			const original = client.query.bind(client) as (
				...args: unknown[]
			) => Promise<unknown>;
			// biome-ignore lint/suspicious/noExplicitAny: wraps the driver's overloads
			(client as any).query = async (...args: unknown[]) => {
				const first = args[0] as { text?: string } | string;
				const text = typeof first === "string" ? first : (first?.text ?? "");
				if (COUNTS.test(text)) await original("select pg_sleep(2)");
				return original(...args);
			};
			return client;
		},
		end: async () => {},
	};
	const slow = new PgEventStore(
		// biome-ignore lint/suspicious/noExplicitAny: the dialect needs only connect and end
		slowPool as any,
		{ queryTimeoutMs: 300 },
	);
	const slowServed = await serveApp(
		createApp(
			testOptions({
				dashboardOrigin: "http://127.0.0.1:9",
				store,
				queryStore: slow,
				sites,
				keys,
				now: () => new Date(),
			}),
		),
	);
	slowPort = slowServed.port;
	closers.push(slowServed.close);
});

afterAll(async () => {
	for (const close of closers) await close();
	await pool?.end();
	rmSync(home, { recursive: true, force: true });
});

const ids = { n: 0 };
const sessionId = () =>
	`00000000-0000-4000-8000-${String(++ids.n).padStart(12, "0")}`;

async function newSite(slug: string): Promise<Site> {
	return await sites.create({
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: {},
		slug,
		name: slug,
		hostnames: [`${slug}.test`],
	});
}

/** A session row from `at` to `until`, under the visitor id `visitor` (one byte in hex, repeated). */
async function session(
	site: Site,
	id: string,
	at: string,
	until = at,
	visitor = "ab",
) {
	await scratch().pool.query(
		`insert into sessions (id, site_id, visitor_id, started_at, last_activity_at, pageviews, events, duration_seconds, bounce)
		 values ($1::uuid, $2::uuid, decode(repeat($5::text, 16), 'hex'), $3::timestamptz, $4::timestamptz, 1, 1, 0, true)`,
		[id, site.id, at, until, visitor],
	);
}

/** A browser event that names `id`, or no session when it is null. */
async function event(
	site: Site,
	id: string | null,
	at: string,
	visitor = "ab",
) {
	await scratch().pool.query(
		`insert into events (received_at, type, site_id, visitor_id, session_id, origin)
		 values ($1::timestamptz, 'pageview', $2::uuid, decode(repeat($3::text, 16), 'hex'), $4::uuid, 'browser')`,
		[at, site.id, visitor, id],
	);
}

async function serverEvent(site: Site, at: string) {
	await scratch().pool.query(
		`insert into events (received_at, type, name, site_id, origin, user_id)
		 values ($1::timestamptz, 'event', 'job', $2::uuid, 'server', 'acct')`,
		[at, site.id],
	);
}

/** A session from 10:00 to 10:05 with two events inside it, which breaks nothing. */
async function sound(site: Site) {
	const id = sessionId();
	await session(site, id, "2026-12-06T10:00:00Z", "2026-12-06T10:05:00Z");
	await event(site, id, "2026-12-06T10:00:00Z");
	await event(site, id, "2026-12-06T10:05:00Z");
	return id;
}

async function counts(site: Site, on = port) {
	const res = await get(on, `/v1/sites/${site.id}/invariants`, {
		headers: { authorization: `Bearer ${key}` },
	});
	return { status: res.status, body: JSON.parse(res.body.toString()) };
}

const CLEAN = {
	event_visitor_mismatch: 0,
	event_outside_session: 0,
	event_without_session: 0,
	session_without_events: 0,
};

interface Row {
	id: string;
	site: string | null;
	status: string;
	message: string;
	fix: string | null;
	data?: Record<string, unknown>;
}

/** `doctor --json --site <slug>` as the CLI runs it, and its `invariants` row. */
async function doctor(site: Site, on = port): Promise<Row> {
	const out: string[] = [];
	const err: string[] = [];
	await run(["doctor", "--json", "--site", site.slug], {
		env: {
			HOME: home,
			METRICS_URL: `http://127.0.0.1:${on}`,
			METRICS_API_KEY: key,
		},
		out: (text) => out.push(text),
		err: (text) => err.push(text),
		roundTrip: { waitMs: 50, pollMs: 10 },
	});
	const rows = JSON.parse(out.join("\n")) as Row[];
	const found = rows.filter((row) => row.id === "invariants");
	expect(found, err.join("\n")).toHaveLength(1);
	return found[0] as Row;
}

describe("a site whose rows hold", () => {
	it("counts 0 for each, says how many sessions it read, and passes", async () => {
		const site = await newSite("sound");
		await sound(site);
		await sound(site);
		// Neither a server event nor a browser event with no session names a
		// session, so neither is read.
		await serverEvent(site, "2026-12-06T11:00:00Z");
		await event(site, null, "2026-12-06T11:00:00Z", "cd");
		const { status, body } = await counts(site);
		expect(status).toBe(200);
		expect(body).toMatchObject({ site_id: site.id, sessions: 2, ...CLEAN });
		const row = await doctor(site);
		expect(row.status).toBe("pass");
		expect(row.message).toContain("2 sessions");
	});
});

describe("each invariant, broken by a row written with SQL, fails the check and is named", () => {
	it("an event under another visitor id than its session's is event_visitor_mismatch", async () => {
		const site = await newSite("mismatch");
		const id = await sound(site);
		await event(site, id, "2026-12-06T10:01:00Z", "cd");
		const { body } = await counts(site);
		expect(body).toMatchObject({
			sessions: 1,
			...CLEAN,
			event_visitor_mismatch: 1,
		});
		const row = await doctor(site);
		expect(row.status).toBe("fail");
		expect(row.message).toContain("event_visitor_mismatch");
		expect(row.message).toContain("1 event carries a visitor id");
	});

	it("an event before its session's start or after its last activity is event_outside_session", async () => {
		const site = await newSite("outside");
		const id = await sound(site);
		await event(site, id, "2026-12-06T09:59:59Z");
		await event(site, id, "2026-12-06T10:05:01Z");
		const { body } = await counts(site);
		expect(body).toMatchObject({
			sessions: 1,
			...CLEAN,
			event_outside_session: 2,
		});
		const row = await doctor(site);
		expect(row.status).toBe("fail");
		expect(row.message).toContain("event_outside_session");
		expect(row.message).toContain("2 events lie outside the time");
		expect(row.fix).toContain("db/migrations/0011_report_indexes.sql");
	});

	it("an event that names a session with no row is event_without_session", async () => {
		const site = await newSite("orphan");
		await sound(site);
		await event(site, sessionId(), "2026-12-06T10:00:00Z");
		const { body } = await counts(site);
		expect(body).toMatchObject({
			sessions: 1,
			...CLEAN,
			event_without_session: 1,
		});
		const row = await doctor(site);
		expect(row.status).toBe("fail");
		expect(row.message).toContain("event_without_session");
	});

	it("a session row with no event is session_without_events", async () => {
		const site = await newSite("empty-session");
		await sound(site);
		await session(site, sessionId(), "2026-12-06T12:00:00Z");
		const { body } = await counts(site);
		expect(body).toMatchObject({
			sessions: 2,
			...CLEAN,
			session_without_events: 1,
		});
		const row = await doctor(site);
		expect(row.status).toBe("fail");
		expect(row.message).toContain("session_without_events");
	});
});

describe("sites are walls", () => {
	it("never shows a broken row of one site on another, and never matches an event to another site's session", async () => {
		const a = await newSite("wall-a");
		const b = await newSite("wall-b");
		await sound(a);
		// B's session has its own event, from 10:00 to 10:05 under visitor ab.
		const shared = await sound(b);
		// An event of A that names B's session, under another visitor id and
		// outside B's session's time. Matched to B's session it would be a
		// mismatch and outside it. It is an event without a session for A.
		await event(a, shared, "2026-12-06T13:00:00Z", "cd");
		// A session of B that only an event of A names.
		const lonely = sessionId();
		await session(b, lonely, "2026-12-06T14:00:00Z");
		await event(a, lonely, "2026-12-06T14:00:00Z");
		// A broken row of B alone.
		await event(b, shared, "2026-12-06T10:02:00Z", "ef");

		const ofA = await counts(a);
		expect(ofA.body).toMatchObject({
			sessions: 1,
			...CLEAN,
			event_without_session: 2,
		});
		const ofB = await counts(b);
		expect(ofB.body).toMatchObject({
			sessions: 2,
			...CLEAN,
			event_visitor_mismatch: 1,
			session_without_events: 1,
		});
		const rowA = await doctor(a);
		expect(rowA.message).toContain("event_without_session");
		expect(rowA.message).not.toContain("event_visitor_mismatch");
		expect(rowA.message).not.toContain("event_outside_session");
	});
});

describe("a site with no session", () => {
	it("is not a pass: it says there is nothing to see and is skipped", async () => {
		const site = await newSite("no-sessions");
		await serverEvent(site, "2026-12-06T11:00:00Z");
		await event(site, null, "2026-12-06T11:00:00Z");
		const { body } = await counts(site);
		expect(body).toMatchObject({ sessions: 0, ...CLEAN });
		const row = await doctor(site);
		expect(row.status).toBe("skip");
		expect(row.status).not.toBe("pass");
		expect(row.message).toContain("nothing to see");
	});
});

describe("the time limit", () => {
	it("answers 504 query_timeout with no count, and the check is blind and not shaped like a pass", async () => {
		const site = await newSite("slow");
		await sound(site);
		const { status, body } = await counts(site, slowPort);
		expect(status).toBe(504);
		expect(body.error.code).toBe("query_timeout");
		expect(body.sessions).toBeUndefined();
		const row = await doctor(site, slowPort);
		expect(row.status).toBe("blind");
		expect(row.message).toMatch(/^Could not see\./);
		expect(row.message).toContain("time limit");
		expect(row.data).toBeUndefined();
		// The same site on the server with the ordinary limit passes.
		expect((await doctor(site)).status).toBe("pass");
	});
});
