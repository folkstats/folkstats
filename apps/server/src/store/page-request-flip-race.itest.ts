import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { useScratchDatabase } from "../testing/scratch.js";
import type { NewEvent } from "./event-store.js";
import { PgEventStore } from "./pg-event-store.js";
import { PgSiteStore } from "./pg-site-store.js";

/**
 * Two writers that turn the same page request row at once (#282), on a real
 * Postgres.
 *
 * The statement that turns a request row into the script's page view picks
 * its rows with `origin = 'request'` in a subquery. When two transactions
 * turn one row at once, the second waits for the first's lock, and Postgres
 * then checks the row's new version against the outer condition of the
 * `UPDATE` only. So that condition repeats the origin. Without it the second
 * turns a row that is already a browser row, and its page view gets no row.
 *
 * A writer that turned nothing then tries once more in a new statement,
 * which sees what the other committed and picks a request row that is left.
 * So two writers that each reported their own request of one page, at the
 * same time in the same session, turn both rows, and so do three. A writer
 * that starts after the first committed and reaches the second row before
 * the second writer's retry can still leave one page counted twice. The last
 * test here forces that order (the stated limit in `docs/architecture.md`).
 * A plain loop that tries again while a try turns something would not close
 * it, because the losing writer's tries turn nothing, as for a page view whose
 * request row was never stored, and the two look the same. Closing it would
 * need the statement to return the rows it picked and then lost on the
 * recheck, and to try again only for those.
 *
 * Today one process writes one batch at a time and its marks are used up on
 * a match, so this needs two writers. Each writer is a connection with a
 * store of its own, and other connections hold rows' locks until the
 * writers' statements wait on them, so the order is the same on every run.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

let siteId: string;
const pools: pg.Pool[] = [];

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	const site = await new PgSiteStore(scratch().pool).create({
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: {},
		slug: "race",
		name: "Race",
		hostnames: ["race.test"],
	});
	siteId = site.id;
	const now = new Date();
	await new PgEventStore(scratch().pool).ensurePartitions(
		new Date(now.getTime() - 86_400_000),
		new Date(now.getTime() + 86_400_000),
	);
});

afterAll(async () => {
	await Promise.all(pools.map((pool) => pool.end()));
});

/** A store on a connection of its own. */
function writer(): PgEventStore {
	const pool = new pg.Pool({ connectionString: scratch().url, max: 1 });
	pools.push(pool);
	return new PgEventStore(pool);
}

const pageView = (
	sessionId: string,
	at: Date,
	extra: Partial<NewEvent> = {},
): NewEvent => ({
	siteId,
	type: "pageview",
	name: null,
	receivedAt: at,
	properties: {},
	hostname: "race.test",
	path: "/race",
	visitorId: Buffer.alloc(16, 7),
	sessionId,
	...extra,
});

/** Waits until `n` statements of this database wait on a lock. */
async function waiters(n: number): Promise<void> {
	const deadline = Date.now() + 10_000;
	for (;;) {
		const { rows } = await scratch().pool.query<{ n: number }>(
			`select count(*)::int as n from pg_stat_activity
			 where datname = current_database() and wait_event_type = 'Lock'`,
		);
		if ((rows[0]?.n ?? 0) >= n) return;
		if (Date.now() > deadline) {
			throw new Error(`Fewer than ${n} statements waited on the lock.`);
		}
		await new Promise((r) => setTimeout(r, 20));
	}
}

/** The request rows of one page, in one session, at one time. */
async function requests(sessionId: string, at: Date, n: number): Promise<void> {
	await writer().insertBatch(
		Array.from({ length: n }, (_, i) =>
			pageView(sessionId, at, {
				origin: "request",
				...(i > 0
					? {}
					: {
							session: {
								id: sessionId,
								siteId,
								visitorId: Buffer.alloc(16, 7),
								startedAt: at,
								lastActivityAt: at,
								entryPage: "/race",
								exitPage: "/race",
								pageviews: n,
								events: n,
								source: null,
							},
						}),
			}),
		),
	);
}

/**
 * A connection that holds the `nth` row of the session, in the order the
 * store picks rows in, until `release`.
 */
async function hold(sessionId: string, nth: number) {
	// The id is read first and the row locked by it alone. A locking read with
	// an offset would lock the rows it skips too.
	const { rows } = await scratch().pool.query<{ id: string }>(
		"select id from events where session_id = $1 order by id offset $2 limit 1",
		[sessionId, nth],
	);
	const id = rows[0]?.id;
	if (id === undefined) throw new Error(`The session has no row ${nth}.`);
	const client = await scratch().pool.connect();
	await client.query("begin");
	await client.query("select id from events where id = $1 for update", [id]);
	let open = true;
	const held = {
		release: async () => {
			if (!open) return;
			open = false;
			await client.query("rollback");
			client.release();
		},
	};
	holds.push(held);
	return held;
}

/** Rows still held when a test ends, failed or not, are let go. */
const holds: { release: () => Promise<void> }[] = [];
afterEach(async () => {
	for (const held of holds.splice(0)) await held.release();
});

/** One script page view of the page, from a writer of its own. */
const replacing = (sessionId: string, at: Date) =>
	// It carries no session, so it never waits on the session's row before
	// the turn.
	writer().insertBatch([pageView(sessionId, at, { replacesRequest: true })]);

async function origins(sessionId: string) {
	const { rows } = await scratch().pool.query(
		`select origin, count(*)::int as n from events where session_id = $1
		 group by origin order by origin`,
		[sessionId],
	);
	return rows;
}

describe("writers that turn the same page request row at once (#282)", () => {
	it("one request row and two page views: turns the row once, and the second page view is a row of its own", async () => {
		const sessionId = randomUUID();
		const at = new Date(Date.now() - 10_000);
		await requests(sessionId, at, 1);
		// Both statements read the row as a request row and then wait for it.
		const held = await hold(sessionId, 0);
		const first = replacing(sessionId, at);
		const second = replacing(sessionId, at);
		await waiters(2);
		await held.release();
		// Each writer wrote one row. One turned the request row, and the
		// other wrote its page view as a row of its own.
		expect(await Promise.all([first, second])).toEqual([
			{ inserted: 1 },
			{ inserted: 1 },
		]);
		expect(await origins(sessionId)).toEqual([{ origin: "browser", n: 2 }]);
	});

	it("two request rows and two page views: turns both rows and writes no third", async () => {
		// Two server processes that each reported their own request of the
		// page, and the script's page view of each. Both writers pick the
		// first row. The one that waited tries again and takes the second.
		const sessionId = randomUUID();
		const at = new Date(Date.now() - 9_000);
		await requests(sessionId, at, 2);
		const held = await hold(sessionId, 0);
		const first = replacing(sessionId, at);
		const second = replacing(sessionId, at);
		await waiters(2);
		await held.release();
		expect(await Promise.all([first, second])).toEqual([
			{ inserted: 1 },
			{ inserted: 1 },
		]);
		expect(await origins(sessionId)).toEqual([{ origin: "browser", n: 2 }]);
	});

	it("three request rows and three page views: turns all three, one writer after another", async () => {
		// All three writers pick the first row. A writer that waited for a row
		// and found it turned keeps that row's lock until it commits, so the
		// two that lost it try again one after the other, and each sees what
		// the one before it committed.
		const sessionId = randomUUID();
		const at = new Date(Date.now() - 8_000);
		await requests(sessionId, at, 3);
		const held = await hold(sessionId, 0);
		const writes = [0, 1, 2].map(() => replacing(sessionId, at));
		await waiters(3);
		await held.release();
		expect(await Promise.all(writes)).toEqual([
			{ inserted: 1 },
			{ inserted: 1 },
			{ inserted: 1 },
		]);
		expect(await origins(sessionId)).toEqual([{ origin: "browser", n: 3 }]);
	});

	it("a third writer that turns the second row before the second writer's retry leaves one page counted twice (the stated limit)", async () => {
		// The order that one more try does not cover. The first writer turns
		// the first row. The second picked it too and waits. A third starts
		// after the first committed, picks the second row, turns it, and has
		// not committed when the second writer tries again and picks the
		// same row. The second writer has no try left, so its page view is a
		// row of its own. Connections stand in for the first writer and hold
		// rows so the order is the same on every run.
		const sessionId = randomUUID();
		const at = new Date(Date.now() - 7_000);
		await requests(sessionId, at, 3);
		const { rows } = await scratch().pool.query<{ id: string }>(
			"select id from events where session_id = $1 order by id",
			[sessionId],
		);
		const firstId = rows[0]?.id;
		await scratch().pool.query(
			`insert into site_latest_events (site_id, origin, at)
			 values ($1, 'browser', now()) on conflict do nothing`,
			[siteId],
		);
		const open = async () => {
			const client = await scratch().pool.connect();
			await client.query("begin");
			let done = false;
			const end = async (how: "commit" | "rollback") => {
				if (done) return;
				done = true;
				await client.query(how);
				client.release();
			};
			const held = {
				client,
				commit: () => end("commit"),
				release: () => end("rollback"),
			};
			holds.push(held);
			return held;
		};
		// The first writer turns the first row and has not committed.
		const first = await open();
		await first.client.query(
			"update events set origin = 'browser' where id = $1",
			[firstId],
		);
		// A row lock queued on the first row before the second writer, so the
		// second still waits on it after the first commits.
		const queued = await open();
		const queuedLock = queued.client.query(
			"select id from events where id = $1 for update",
			[firstId],
		);
		await waiters(1);
		const second = replacing(sessionId, at);
		await waiters(2);
		await first.commit();
		await queuedLock;
		// The third writer stops before its commit, on the stored latest time
		// of browser events.
		const latest = await open();
		await latest.client.query(
			"select at from site_latest_events where site_id = $1 and origin = 'browser' for update",
			[siteId],
		);
		const third = replacing(sessionId, at);
		await waiters(2);
		await queued.release();
		// The second writer's retry waits on the third writer, which waits on
		// the held time.
		const deadline = Date.now() + 10_000;
		for (;;) {
			const chained = await scratch().pool.query<{ n: number }>(
				`select count(*)::int as n from pg_stat_activity a
				 where a.datname = current_database() and a.wait_event_type = 'Lock'
				   and exists (select 1 from pg_stat_activity b
				     where b.pid = any(pg_blocking_pids(a.pid))
				       and b.wait_event_type = 'Lock')`,
			);
			if ((chained.rows[0]?.n ?? 0) >= 1) break;
			if (Date.now() > deadline) {
				throw new Error("The second writer's retry did not wait on the third.");
			}
			await new Promise((r) => setTimeout(r, 20));
		}
		await latest.release();
		expect(await Promise.all([second, third])).toEqual([
			{ inserted: 1 },
			{ inserted: 1 },
		]);
		// The first row turned by the first writer, the second by the third,
		// the second writer's page view a row of its own, and the third
		// request row left. Four rows for three pages.
		expect(await origins(sessionId)).toEqual([
			{ origin: "browser", n: 3 },
			{ origin: "request", n: 1 },
		]);
	});
});
