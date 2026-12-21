import pg from "pg";
import { afterEach, describe, expect, inject, it } from "vitest";
import { useScratchDatabase } from "./scratch.js";
import { leafTables, stopAutovacuum, vacuumForPlans } from "./vacuum.js";

/**
 * The vacuum of the plan tests (#276). What keeps a vacuum from marking
 * pages, held on purpose. A transaction is open in another database of the
 * server, as one of another test file often is, and a snapshot of the
 * scratch database is taken while it is open, as an autovacuum worker's is
 * when it analyzes a table there. The rows written after that transaction
 * began are then too new for the vacuum to mark.
 */
const scratch = useScratchDatabase();

const clients: pg.Client[] = [];
afterEach(async () => {
	for (const client of clients.splice(0)) {
		await client.query("rollback").catch(() => {});
		await client.end().catch(() => {});
	}
});

async function open(url: string): Promise<pg.Client> {
	const client = new pg.Client({ connectionString: url });
	client.on("error", () => {});
	await client.connect();
	clients.push(client);
	return client;
}

/** A transaction with an id in another database, then a table filled after it, then a snapshot of this database. */
async function holdBack(table: string): Promise<pg.Client> {
	const other = await open(inject("adminUrl"));
	await other.query("begin");
	await other.query("select txid_current()");
	const pool = scratch().pool;
	await pool.query(
		`create table ${pg.escapeIdentifier(table)} (id int, pad text)`,
	);
	await stopAutovacuum(pool, [table]);
	await pool.query(
		`insert into ${pg.escapeIdentifier(table)} select g, repeat('x', 100) from generate_series(1, 20000) g`,
	);
	const own = await open(scratch().url);
	await own.query("begin isolation level repeatable read");
	await own.query("select 1");
	return own;
}

async function visibility(table: string) {
	const { rows } = await scratch().pool.query<{
		pages: number;
		visible: number;
	}>(
		"select relpages as pages, relallvisible as visible from pg_class where relname = $1",
		[table],
	);
	return rows[0];
}

describe("the vacuum of the plan tests", () => {
	it("vacuums again once a snapshot of its own database has ended, and marks every page", async () => {
		const own = await holdBack("held_then_released");
		const done = await vacuumForPlans(scratch().pool, ["held_then_released"], {
			// The first round has run and left the pages unmarked. Ending the
			// snapshot now is what an autovacuum worker does when its analyze
			// finishes.
			onUnmarked: async () => {
				await own.query("rollback");
			},
		});
		expect(done.tables).toEqual(["held_then_released"]);
		expect(done.rounds).toBeGreaterThanOrEqual(2);
		expect(done.holders).toContainEqual({
			backendType: "client backend",
			query: "select 1",
		});
		const state = await visibility("held_then_released");
		expect(state?.pages).toBeGreaterThan(100);
		expect(state?.visible).toBe(state?.pages);
	});

	it("fails after its bound and names the tables and what held them", async () => {
		await holdBack("held_throughout");
		await expect(
			vacuumForPlans(scratch().pool, ["held_throughout"], { boundMs: 500 }),
		).rejects.toThrow(
			/held_throughout has 0 of \d+ pages all-visible\. Held by .*client backend \(select 1\)/,
		);
	});

	it("switches autovacuum off on every partition of a partitioned table", async () => {
		const pool = scratch().pool;
		await pool.query(
			"create table split (a int) partition by range (a);" +
				"create table split_low partition of split for values from (0) to (10);" +
				"create table split_high partition of split for values from (10) to (20)",
		);
		await pool.query("create table plain (a int)");
		expect(await leafTables(pool, ["plain", "split"])).toEqual([
			"plain",
			"split_high",
			"split_low",
		]);
		expect(await leafTables(pool, ["split_low"])).toEqual(["split_low"]);
		await stopAutovacuum(pool, ["split"]);
		const { rows } = await pool.query<{ name: string; options: string[] }>(
			"select relname as name, reloptions as options from pg_class where relname like 'split%' order by relname",
		);
		expect(rows).toEqual([
			{ name: "split", options: null },
			{ name: "split_high", options: ["autovacuum_enabled=off"] },
			{ name: "split_low", options: ["autovacuum_enabled=off"] },
		]);
	});
});
