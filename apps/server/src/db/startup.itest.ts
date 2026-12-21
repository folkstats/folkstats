import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { beforeEach, expect, it } from "vitest";
import { useScratchDatabase } from "../testing/scratch.js";
import { loadMigrations, resolveMigrationsDirectory } from "./migrate.js";

const scratch = useScratchDatabase();
const migrations = loadMigrations(resolveMigrationsDirectory());

beforeEach(async () => {
	await scratch().pool.query(
		"drop schema public cascade; create schema public",
	);
});

function migrate(url: string | null = scratch().url, args: string[] = []) {
	const result = spawnSync(
		process.execPath,
		[resolve(import.meta.dirname, "../../dist/migrate.js"), ...args],
		{
			env: url === null ? {} : { METRICS_DATABASE_URL: url },
			encoding: "utf8",
			timeout: 10000,
		},
	);
	expect(result.stdout === "").toBe(true);
	expect(result.stderr.includes('"event":"listening"')).toBe(false);
	if (url) expect(result.stderr.includes(url)).toBe(false);
	return result;
}

it("refuses a fresh database without creating even the history table", async () => {
	const output = await refuseStartup();
	expect(output.includes("node dist/migrate.js")).toBe(true);
	expect(
		(
			await scratch().pool.query(
				"select to_regclass('schema_migrations') as table_name",
			)
		).rows[0].table_name,
	).toBeNull();
});

it("applies the carried migrations once with only the database URL", async () => {
	const first = migrate();
	expect(first.status).toBe(0);
	expect(JSON.parse(first.stderr)).toMatchObject({
		event: "migrations_applied",
		count: migrations.length,
	});
	const { rows } = await scratch().pool.query(
		"select number,name from schema_migrations order by number",
	);
	expect(rows).toEqual(
		migrations.map(({ number, name }) => ({ number, name })),
	);
	const second = migrate();
	expect(second.status).toBe(0);
	expect(JSON.parse(second.stderr)).toMatchObject({
		event: "migrations_applied",
		count: 0,
	});
});

it("rejects malformed configuration and arguments without echoing either", () => {
	const marker = randomBytes(16).toString("hex");
	for (const result of [
		migrate(null),
		migrate(marker),
		migrate(scratch().url, [marker]),
	]) {
		expect(result.status).toBe(2);
		expect(result.stderr.includes(marker)).toBe(false);
		expect(result.stderr.includes('"event":"env_invalid"')).toBe(true);
		expect(result.stderr.includes("METRICS_DATABASE_URL")).toBe(true);
	}
});

it("refuses pending work without applying it at server startup", async () => {
	const { pool } = scratch();
	await pool.query(
		"create table schema_migrations (number integer primary key,name text not null,applied_at timestamptz not null default now())",
	);
	const first = migrations[0];
	if (!first) throw new Error("Missing first migration");
	await pool.query(first.sql);
	await pool.query(
		"insert into schema_migrations (number,name) values (1,'events')",
	);
	const output = await refuseStartup();
	expect(output.includes("node dist/migrate.js")).toBe(true);
	expect(
		(await pool.query("select number from schema_migrations")).rows,
	).toEqual([{ number: 1 }]);
	const upgrade = migrate();
	expect(upgrade.status).toBe(0);
	expect(JSON.parse(upgrade.stderr)).toMatchObject({
		event: "migrations_applied",
		count: migrations.length - 1,
	});
});

it("refuses a corrupted history even if every number is recorded", async () => {
	const { pool } = scratch();
	expect(migrate().status).toBe(0);
	const marker = randomBytes(16).toString("hex");
	await pool.query("update schema_migrations set name=$1 where number=1", [
		marker,
	]);
	const output = await refuseStartup();
	expect(output.includes(marker)).toBe(false);
	const retry = migrate();
	expect(retry.status).toBe(1);
	expect(retry.stderr.includes(marker)).toBe(false);
	expect(retry.stderr.includes('"event":"migrations_failed"')).toBe(true);
});

it("refuses malformed migration numbers without logging stored text", async () => {
	const { pool } = scratch();
	await pool.query(
		"create table schema_migrations (number text primary key,name text not null)",
	);
	const marker = randomBytes(16).toString("hex");
	await pool.query("insert into schema_migrations values ($1,'events')", [
		marker,
	]);
	const output = await refuseStartup();
	expect(output.includes(marker)).toBe(false);
	const retry = migrate();
	expect(retry.status).toBe(1);
	expect(retry.stderr.includes(marker)).toBe(false);
});

// Exercise the actual entry point before it starts a listener or a job.
async function refuseStartup() {
	const probe = createServer();
	await new Promise<void>((done, fail) => {
		probe.on("error", fail);
		probe.listen(0, "127.0.0.1", done);
	});
	const address = probe.address();
	await new Promise<void>((done) => probe.close(() => done()));
	if (!address || typeof address === "string") throw new Error("Missing port");
	const result = spawnSync(
		process.execPath,
		[resolve(import.meta.dirname, "../../dist/main.js")],
		{
			env: {
				METRICS_DATABASE_URL: scratch().url,
				METRICS_LISTEN_HOST: "127.0.0.1",
				METRICS_LISTEN_PORT: String(address.port),
				METRICS_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
				METRICS_BOOTSTRAP_TOKEN: randomBytes(32).toString("hex"),
			},
			encoding: "utf8",
			timeout: 10000,
		},
	);
	const output = result.stderr + result.stdout;
	expect(output.includes('"event":"listening"')).toBe(false);
	expect(output.includes('"event":"migrations_applied"')).toBe(false);
	expect(output.includes(scratch().url)).toBe(false);
	expect(result.status).toBe(1);
	expect(output.includes('"event":"migrations_failed"')).toBe(true);
	return output;
}

it("refuses a newer database before listening or applying any SQL file", async () => {
	const { pool } = scratch();
	await pool.query(
		"create table schema_migrations (number integer primary key, name text not null)",
	);
	const marker = randomBytes(16).toString("hex");
	await pool.query("insert into schema_migrations values (9999, $1)", [marker]);
	const output = await refuseStartup();
	expect(output.includes("9999")).toBe(true);
	const retry = migrate();
	expect(retry.status).toBe(1);
	expect(retry.stderr.includes("9999")).toBe(true);
	expect(retry.stderr.includes(marker)).toBe(false);
	expect(output.includes(marker)).toBe(false);
	expect(
		(await pool.query("select number from schema_migrations")).rows,
	).toEqual([{ number: 9999 }]);
});

it("refuses startup while another connection holds the migration lock", async () => {
	const { pool } = scratch();
	expect(migrate().status).toBe(0);
	const client = await pool.connect();
	try {
		await client.query("begin");
		await client.query(
			"select pg_advisory_xact_lock(hashtext('molted-metrics:migrations'))",
		);
		const output = await refuseStartup();
		expect(output.includes("migration is running")).toBe(true);
	} finally {
		await client.query("rollback");
		client.release();
	}
});

it("rolls back a failed upgrade without printing the driver message", async () => {
	const { pool } = scratch();
	const marker = randomBytes(16).toString("hex");
	await pool.query(`
		create table schema_migrations (
			number integer primary key, name text not null,
			applied_at timestamptz not null default now()
		);
		create function fail_second() returns trigger language plpgsql as $$
		begin
			raise exception '${marker}';
		end $$;
		create trigger reject_second before insert on schema_migrations
			for each row when (new.number = 2) execute function fail_second();`);
	const result = migrate();
	expect(result.status).toBe(1);
	expect(result.stderr.includes(marker)).toBe(false);
	expect(JSON.parse(result.stderr)).toMatchObject({
		event: "migrations_failed",
		error_code: "P0001",
	});
	expect(
		(await pool.query("select number from schema_migrations")).rows,
	).toEqual([]);
	expect(
		(await pool.query("select to_regclass('events') as t")).rows[0].t,
	).toBeNull();
});
