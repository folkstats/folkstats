import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { PgEventStore } from "./pg-event-store.js";
import { PgSiteStore } from "./pg-site-store.js";

/**
 * The partition check on a real database. The migration made 24 months. The
 * test drops one and sees the check name it.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");
let siteId = "";

const two = (n: number) => String(n).padStart(2, "0");
/** `[table name, YYYY-MM]` of the month `offset` months from now, in UTC. */
function month(now: Date, offset: number): [string, string] {
	const at = new Date(
		Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1),
	);
	const y = at.getUTCFullYear();
	const m = two(at.getUTCMonth() + 1);
	return [`events_${y}_${m}`, `${y}-${m}`];
}

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	siteId = (
		await new PgSiteStore(scratch().pool).create({
			slug: "p",
			name: "P",
			hostnames: ["p.test"],
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: {} as Record<string, never>,
		})
	).id;
});

describe("the partition check", () => {
	it("finds nothing wrong on a fresh database", async () => {
		const check = await new PgEventStore(scratch().pool).checkPartitions(
			new Date(),
			3,
		);
		expect(check).toEqual({ missingMonths: [], defaultPartitionRows: 0 });
	});

	it("looks the asked number of months ahead and no further", async () => {
		const now = new Date();
		const store = new PgEventStore(scratch().pool);
		// 24 months exist, the current one and 23 after it.
		expect((await store.checkPartitions(now, 23)).missingMonths).toEqual([]);
		expect((await store.checkPartitions(now, 24)).missingMonths).toEqual([
			month(now, 24)[1],
		]);
		expect((await store.checkPartitions(now, 26)).missingMonths).toEqual([
			month(now, 24)[1],
			month(now, 25)[1],
			month(now, 26)[1],
		]);
		expect((await store.checkPartitions(now, 0)).missingMonths).toEqual([]);
	});

	it("names a month whose partition was dropped", async () => {
		const now = new Date();
		const [table, label] = month(now, 2);
		await scratch().pool.query(`drop table ${table}`);
		const check = await new PgEventStore(scratch().pool).checkPartitions(
			now,
			3,
		);
		expect(check.missingMonths).toEqual([label]);
	});

	it("names a month whose partition is detached", async () => {
		const now = new Date();
		const [table, label] = month(now, 1);
		await scratch().pool.query(`alter table events detach partition ${table}`);
		const check = await new PgEventStore(scratch().pool).checkPartitions(
			now,
			3,
		);
		expect(check.missingMonths).toEqual([month(now, 1)[1], month(now, 2)[1]]);
		expect(label).toBe(month(now, 1)[1]);
	});

	it("counts the rows in the default partition and sees time pass", async () => {
		const { pool } = scratch();
		const store = new PgEventStore(pool);
		await pool.query(
			"insert into events (received_at, type, site_id) values ('2001-01-01', 'pageview', $1), ('2090-01-01', 'pageview', $1)",
			[siteId],
		);
		expect(
			(await store.checkPartitions(new Date(), 0)).defaultPartitionRows,
		).toBe(2);
		// A clock three years on: the months that have passed have no job to add
		// more, so the check reports them.
		const later = new Date(Date.UTC(new Date().getUTCFullYear() + 3, 0, 15));
		const aged = await store.checkPartitions(later, 3);
		expect(aged.missingMonths).toHaveLength(4);
	});

	it("reads a month by the table's name and not by its bounds", async () => {
		// A table with the right name and the wrong bounds passes. The check
		// does not read bounds. This test records that, so a change to it is a
		// decision and not an accident.
		const { pool } = scratch();
		const now = new Date();
		const [table] = month(now, 2);
		await pool.query(
			`create table ${table} partition of events for values from ('2200-01-01') to ('2200-02-01')`,
		);
		const check = await new PgEventStore(pool).checkPartitions(now, 3);
		expect(check.missingMonths).toEqual([month(now, 1)[1]]);
	});
});
