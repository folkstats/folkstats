import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useScratchDatabase } from "../testing/scratch.js";
import { MigrationAheadError, runMigrations } from "./migrate.js";

const scratch = useScratchDatabase();
const dirs: string[] = [];

// One scratch database serves the whole file, so each test starts from an empty schema.
beforeEach(async () => {
	await scratch().pool.query(
		"drop schema public cascade; create schema public;",
	);
});

afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function folder(files: Record<string, string>): string {
	const dir = mkdtempSync(join(tmpdir(), "mm-run-"));
	dirs.push(dir);
	for (const [name, sql] of Object.entries(files)) {
		writeFileSync(join(dir, name), sql);
	}
	return dir;
}

const FIXTURE = {
	"0001_things.sql": "create table things (n int not null);",
	// The sleep keeps the lock held long enough for a second runner to arrive.
	"0002_first_row.sql":
		"select pg_sleep(0.4); insert into things (n) values (2);",
	"0003_second_row.sql": "insert into things (n) values (3);",
};

describe("the migration runner", () => {
	it("applies each migration once when two runners start together", async () => {
		const { pool } = scratch();
		const directory = folder(FIXTURE);

		const results = await Promise.all([
			runMigrations({ pool, directory }),
			runMigrations({ pool, directory }),
		]);

		const applied = results.map((r) => r.length).sort();
		expect(applied).toEqual([0, 3]);
		const recorded = await pool.query(
			"select number from schema_migrations order by number",
		);
		expect(recorded.rows.map((r) => r.number)).toEqual([1, 2, 3]);
		const rows = await pool.query("select n from things order by n");
		expect(rows.rows.map((r) => r.n)).toEqual([2, 3]);
	});

	it("applies only what is new on a later start", async () => {
		const { pool } = scratch();
		expect(await runMigrations({ pool, directory: folder(FIXTURE) })).toEqual([
			1, 2, 3,
		]);
		const directory = folder({
			...FIXTURE,
			"0004_third_row.sql": "insert into things (n) values (4);",
		});
		expect(await runMigrations({ pool, directory })).toEqual([4]);
		expect(await runMigrations({ pool, directory })).toEqual([]);
	});

	it("refuses when the database holds a migration the folder lacks", async () => {
		const { pool } = scratch();
		// Recorded as applied by a newer version of the code.
		await pool.query(
			"create table schema_migrations (number int primary key, name text not null, applied_at timestamptz not null default now())",
		);
		await pool.query(
			"insert into schema_migrations (number, name) values (9, 'from_the_future')",
		);
		const directory = folder(FIXTURE);

		const attempt = runMigrations({ pool, directory });
		await expect(attempt).rejects.toBeInstanceOf(MigrationAheadError);
		await expect(attempt).rejects.toThrow(/0009/);
		// Nothing of this folder was applied.
		const found = await pool.query("select to_regclass('things') as t");
		expect(found.rows[0].t).toBeNull();
	});

	it("rolls everything back when one migration fails", async () => {
		const { pool } = scratch();
		const directory = folder({
			"0001_ok.sql": "create table rolled (n int);",
			"0002_bad.sql": "select * from no_such_table;",
		});
		await expect(runMigrations({ pool, directory })).rejects.toThrow();
		const found = await pool.query("select to_regclass('rolled') as t");
		expect(found.rows[0].t).toBeNull();
	});

	it("refuses a folder with a gap before it touches the database", async () => {
		const { pool } = scratch();
		const directory = folder({
			"0001_a.sql": "select 1;",
			"0003_c.sql": "select 1;",
		});
		await expect(runMigrations({ pool, directory })).rejects.toThrow(/0002/);
	});

	it("rejects a gap in the recorded history before running any pending SQL", async () => {
		const { pool } = scratch();
		const directory = folder(FIXTURE);
		await pool.query(
			"create table schema_migrations(number integer primary key, name text not null)",
		);
		await pool.query("insert into schema_migrations values (2,'first_row')");
		await expect(runMigrations({ pool, directory })).rejects.toThrow(/history/);
		expect(
			(await pool.query("select to_regclass('things') as t")).rows[0].t,
		).toBeNull();
	});

	it("refuses an empty migration distribution before creating the history table", async () => {
		const { pool } = scratch();
		await expect(
			runMigrations({ pool, directory: folder({}) }),
		).rejects.toThrow(/empty/);
		expect(
			(await pool.query("select to_regclass('schema_migrations') as t")).rows[0]
				.t,
		).toBeNull();
	});
});
