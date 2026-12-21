import { resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { useScratchDatabase } from "../testing/scratch.js";
import type { JourneyItem, JourneyPosition } from "./event-store.js";
import { PgEventStore } from "./pg-event-store.js";
import { PgSiteStore } from "./pg-site-store.js";

/**
 * How many steps one page of the journey (#74) reads. A page holds at most
 * `limit` things, so it never needs more than `limit + 1` steps, one more to
 * know whether the last session goes on.
 *
 * One visitor id has 201 sessions of 300 events each, an hour apart. A page
 * of 200 places the first session's header and 199 of its steps. Reading 200
 * steps of every session that could start on the page would be about 20,000
 * rows.
 *
 * The session counts are where the page plans its reads from. They are not
 * trusted for what the page holds: a second visitor id has sessions whose
 * stored counts are wrong both ways, and its pages are still the whole
 * journey with no gap and no repeat.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

const SESSIONS = 201;
const EVENTS = 300;
const HOUR = 3_600_000;
const BUSY = Buffer.from("0b".repeat(16), "hex");
const WRONG = Buffer.from("0c".repeat(16), "hex");
const asOf = new Date("2026-11-20T12:00:00Z");
const first = new Date(asOf.getTime() - (SESSIONS + 2) * HOUR);

let pool: pg.Pool;
let store: PgEventStore;
let siteId: string;
const steps: number[] = [];

/** Sessions of one visitor id an hour apart, each with `events` events a second apart. */
async function fill(visitor: Buffer, sessions: number, events: number) {
	const p = scratch().pool;
	await p.query(
		`insert into sessions (id, site_id, visitor_id, started_at, last_activity_at,
			entry_page, exit_page, pageviews, events, duration_seconds, bounce,
			channel, source, landing_page, rules_version)
		 select gen_random_uuid(), $1::uuid, $2::bytea,
			$3::timestamptz + make_interval(hours => g),
			$3::timestamptz + make_interval(hours => g, secs => $5::int - 1),
			'/', '/', 1, $5::int, $5::int - 1, false, 'direct', null, '/', 1
		 from generate_series(0, $4::int - 1) g`,
		[siteId, visitor, first, sessions, events],
	);
	await p.query(
		`insert into events (received_at, site_id, type, name, origin, visitor_id, session_id, hostname, path)
		 select s.started_at + make_interval(secs => n), s.site_id,
			case when n = 0 then 'pageview' else 'event' end,
			case when n = 0 then null else 'step' end,
			'browser', s.visitor_id, s.id, 'x.test', '/'
		 from sessions s cross join generate_series(0, $3::int - 1) n
		 where s.site_id = $1::uuid and s.visitor_id = $2::bytea`,
		[siteId, visitor, events],
	);
}

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	const site = await new PgSiteStore(scratch().pool).create({
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: {},
		slug: "steps",
		name: "Steps",
		hostnames: ["x.test"],
	});
	siteId = site.id;
	await new PgEventStore(scratch().pool).ensurePartitions(
		new Date(first.getTime() - 24 * HOUR),
		new Date(asOf.getTime() + 24 * HOUR),
	);
	await fill(BUSY, SESSIONS, EVENTS);
	await fill(WRONG, 12, 9);
	// Counts that say less, and more, than the session holds.
	await scratch().pool.query(
		`update sessions set events = case
			when extract(hour from started_at)::int % 3 = 0 then 1
			when extract(hour from started_at)::int % 3 = 1 then 40
			else events end
		 where site_id = $1::uuid and visitor_id = $2::bytea`,
		[siteId, WRONG],
	);
	await scratch().pool.query("analyze sessions");

	pool = new pg.Pool({ connectionString: scratch().url, max: 1 });
	const spy = {
		connect: async () => {
			const client = await pool.connect();
			// The pool hands back the same client, so it is wrapped once.
			// biome-ignore lint/suspicious/noExplicitAny: a mark on the driver's client
			if ((client as any).counted) return client;
			// biome-ignore lint/suspicious/noExplicitAny: a mark on the driver's client
			(client as any).counted = true;
			const original = client.query.bind(client) as (
				...args: unknown[]
			) => Promise<unknown>;
			// biome-ignore lint/suspicious/noExplicitAny: wraps the driver's overloads
			(client as any).query = async (...args: unknown[]) => {
				const sent = args[0] as { text?: string } | string;
				const text = typeof sent === "string" ? sent : (sent?.text ?? "");
				const result = (await original(...args)) as { rows?: unknown[] };
				if (/-- journey steps\b/.test(text)) {
					steps.push(result.rows?.length ?? 0);
				}
				return result;
			};
			return client;
		},
		end: async () => {},
	};
	// biome-ignore lint/suspicious/noExplicitAny: the dialect needs only connect and end
	store = new PgEventStore(spy as any);
});

afterAll(async () => {
	await pool?.end();
});

/** Every page of a visitor's journey, with the rows each page's steps statements returned. */
async function pages(visitor: Buffer, limit: number) {
	const all: { items: JourneyItem[]; read: number }[] = [];
	let after: JourneyPosition | null = null;
	do {
		steps.length = 0;
		const page = await store.journey({
			siteId,
			actor: { type: "visitor", visitorId: visitor },
			asOf,
			livemode: true,
			limit,
			after,
		});
		all.push({ items: page.items, read: steps.reduce((a, b) => a + b, 0) });
		after = page.next;
	} while (after !== null && all.length < 2000);
	expect(after).toBeNull();
	return all;
}

/** The steps of every session of a visitor id, from the table, in order. */
async function truth(visitor: Buffer) {
	const rows = await scratch().pool.query<{ session_id: string; id: string }>(
		`select session_id, id::text as id from events
		 where site_id = $1::uuid and visitor_id = $2::bytea
		 order by received_at, id`,
		[siteId, visitor],
	);
	return rows.rows.map((row) => `${row.session_id} ${row.id}`);
}

function flatten(all: { items: JourneyItem[] }[]) {
	const out: string[] = [];
	for (const { items } of all) {
		for (const item of items) {
			if (item.kind !== "session") continue;
			for (const step of item.steps) out.push(`${item.id} ${step.id}`);
		}
	}
	return out;
}

/**
 * The limit of a test here that walks every page of a journey, one statement
 * after another (#218). Alone at a load average of 16 to 17 the two walks
 * took 3.7 and 4.7 s. In full runs the longer took 27.5 s at a load average
 * of 37 and passed 30 s at 80 to 122, and about 10 s with four files at once
 * at 62 to 108. The limit is about three times the worst seen that passed. It
 * is far above the quiet time, because a limit is not a check of speed, and
 * nothing in the repository judges how long the walk takes (#280).
 */
const WALK_MS = 90_000;

describe("the steps one page of the journey reads", () => {
	it("reads at most limit + 1 steps for a page of 200 when every session holds 300", async () => {
		steps.length = 0;
		const page = await store.journey({
			siteId,
			actor: { type: "visitor", visitorId: BUSY },
			asOf,
			livemode: true,
			limit: 200,
			after: null,
		});
		const read = steps.reduce((a, b) => a + b, 0);
		expect(read).toBeLessThanOrEqual(201);
		expect(page.items).toHaveLength(1);
		const [session] = page.items;
		expect(session?.kind === "session" && session.steps.length).toBe(199);
		expect(page.next).not.toBeNull();
	});

	it("reads at most limit + 1 steps on every page, and the pages are the whole journey", {
		timeout: WALK_MS,
	}, async () => {
		const all = await pages(BUSY, 200);
		for (const [n, { read }] of all.entries()) {
			expect(read, `page ${n + 1}`).toBeLessThanOrEqual(201);
		}
		expect(flatten(all)).toEqual(await truth(BUSY));
	});

	it("still gives the whole journey when the stored counts of sessions are wrong", {
		timeout: WALK_MS,
	}, async () => {
		const want = await truth(WRONG);
		for (const limit of [1, 2, 3, 5, 7, 10, 11, 50, 200]) {
			expect(flatten(await pages(WRONG, limit)), `limit ${limit}`).toEqual(
				want,
			);
		}
	});
});
