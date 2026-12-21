import { resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { silence } from "../db/pool.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { maintenanceJobs } from "./schedules.js";

/**
 * The `partitions_ahead` job on a real Postgres (#63, review). Making a
 * partition of `events` takes an AccessExclusiveLock on `events`, and while
 * the job waits for it every insert into `events` queues behind it. So the
 * job's transaction gives up after a short lock timeout, fails and is
 * retried with backoff, and ingest never waits on it for longer.
 *
 * The guard was taken out once on purpose. The job then waited for the read
 * as long as it lasted, the insert queued behind it, and the insert's own
 * lock timeout below fired, so the test failed instead of hanging.
 */

const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");
let other: pg.Pool;

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	// Ingest's stand-in. Its own lock timeout turns a wait behind the job
	// into a failure of this test, never a hang. It is longer than the
	// job's, so only a job that does not give up makes it fire.
	siteId = (
		await new PgSiteStore(scratch().pool).create({
			slug: "p",
			name: "P",
			hostnames: ["p.test"],
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: {},
		})
	).id;
	other = new pg.Pool({
		connectionString: scratch().url,
		max: 2,
		options: "-c lock_timeout=8000",
	});
	silence(other);
});
afterAll(async () => {
	await other.end();
});

/** Far beyond the 24 months migration 0004 makes, so the months are missing. */
const LATER = new Date("2035-01-15T12:00:00.000Z");

async function partitionNames(): Promise<string[]> {
	const found = await scratch().pool.query(
		"select c.relname as name from pg_inherits i join pg_class c on c.oid = i.inhrelid where i.inhparent = 'events'::regclass order by 1",
	);
	return found.rows.map((r) => r.name as string);
}

function partitionsJob() {
	const job = maintenanceJobs({ store: new PgEventStore(scratch().pool) }).find(
		(j) => j.name === "partitions_ahead",
	);
	if (job === undefined) throw new Error("no partitions_ahead job");
	return job;
}

let siteId = "";

/** One event of now, as ingest writes it, through its own connection. */
async function insertOneEvent(pool: pg.Pool) {
	await pool.query(
		"insert into events (received_at, type, site_id, name, properties) values (now(), 'event', $1, 'n', '{}')",
		[siteId],
	);
}

describe("partitions_ahead", () => {
	it("gives up on its lock while a read holds events, and an insert made meanwhile goes through", async () => {
		const reader = await other.connect();
		try {
			// A slow report, or a transaction left open, holds a read on events.
			await reader.query("begin");
			await reader.query("select count(*) from events");
			const job = partitionsJob().run({ now: LATER });
			// Ingest, while the job waits for its lock.
			const insert = insertOneEvent(other);
			const failure = await job.then(
				() => null,
				(error: { code?: string }) => error,
			);
			expect(failure?.code).toBe("55P03");
			await insert;
			expect(await partitionNames()).not.toContain("events_2035_01");
		} finally {
			await reader.query("rollback");
			reader.release();
		}
	});

	it("makes the months once the lock is free", async () => {
		await partitionsJob().run({ now: LATER });
		const names = await partitionNames();
		for (const month of ["2035_01", "2035_02", "2035_03", "2035_04"]) {
			expect(names).toContain(`events_${month}`);
		}
	});

	it("stops a slow scan of the default partition under its lock with a time limit, and makes the month with time enough", async () => {
		// Half a million rows of a year with no partition sit in the default
		// partition. Making any month's partition scans all of them while it
		// holds the lock on events, which no index can shorten.
		await scratch().pool.query(
			"insert into events (received_at, type, site_id, name, properties) select timestamptz '2040-01-01' + i * interval '1 second', 'event', $1, 'n', '{}' from generate_series(1, 500000) as i",
			[siteId],
		);
		const store = new PgEventStore(scratch().pool);
		const from = new Date("2036-01-15T00:00:00Z");
		const to = new Date("2036-02-01T00:00:00Z");
		// A limit no scan of that many rows can meet.
		const failure = await store
			.ensurePartitions(from, to, {
				lockTimeoutMs: 2_000,
				statementTimeoutMs: 5,
			})
			.then(
				() => null,
				(error: { code?: string }) => error,
			);
		expect(failure?.code).toBe("57014");
		expect(await partitionNames()).not.toContain("events_2036_01");
		// The same statement with time enough makes it, so the limit was the cause.
		await store.ensurePartitions(from, to, {
			lockTimeoutMs: 2_000,
			statementTimeoutMs: 120_000,
		});
		expect(await partitionNames()).toContain("events_2036_01");
	});
});
