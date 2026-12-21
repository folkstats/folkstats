import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it } from "vitest";
import { newKeyId } from "../auth/keys.js";
import { runCli } from "../demo/cli.js";
import { runOwnerReset } from "../owner/reset.js";
import { PgOwnerStore } from "../store/pg-owner-store.js";
import { ownerSession } from "../test-helpers.js";
import { insertLegacySite } from "../testing/legacy-site.js";
import { useScratchDatabase } from "../testing/scratch.js";
import {
	loadMigrations,
	requireCurrent,
	resolveMigrationsDirectory,
	runMigrations,
} from "./migrate.js";

const scratch = useScratchDatabase();
const directory = resolveMigrationsDirectory();
const migrations = loadMigrations(directory);

beforeEach(async () => {
	await scratch().pool.query(
		"drop schema if exists other cascade; drop schema public cascade; create schema public",
	);
});

async function target() {
	const { pool, name } = scratch();
	const { rows } = await pool.query<{ role: string }>(
		"select current_user as role",
	);
	return {
		database: name,
		role: rows[0]?.role ?? "",
		workspaceId: randomUUID(),
	};
}

it("creates one unclaimed local workspace, immutable even before the first site", async () => {
	const { pool } = scratch();
	await runMigrations({ pool, directory });
	await requireCurrent(pool, migrations);
	const owners = new PgOwnerStore(pool);
	expect(await owners.hasOwner()).toBe(false);
	for (const change of [
		"update workspace set mode='cloud'",
		"update workspace set id=gen_random_uuid()",
		"delete from workspace",
		"truncate workspace cascade",
	]) {
		await expect(pool.query(change)).rejects.toMatchObject({ code: "P0001" });
	}
	await ownerSession(owners);
	expect(await owners.hasOwner()).toBe(true);
	await insertLegacySite(pool, "first");
	await expect(
		pool.query("update sites set workspace_slot=2"),
	).rejects.toMatchObject({ code: "23503" });
	expect(
		(
			await pool.query(
				"select count(*)::int as n from owner join workspace on owner.id=slot join sites on sites.workspace_slot=slot where mode='self_hosted'",
			)
		).rows,
	).toEqual([{ n: 1 }]);
});

it("upgrades 0066 once and preserves owner, session, site, key scopes and delegation", async () => {
	const { pool } = scratch();
	const before = mkdtempSync(join(tmpdir(), "mm-before-0067-"));
	try {
		for (const file of readdirSync(directory)) {
			if (file.endsWith(".sql") && file < "0067")
				cpSync(join(directory, file), join(before, file));
		}
		await runMigrations({ pool, directory: before });
	} finally {
		rmSync(before, { recursive: true, force: true });
	}
	await ownerSession(new PgOwnerStore(pool));
	const site = await insertLegacySite(pool, "legacy");
	await pool.query(
		`insert into api_keys(id,name,key_hash,scopes,site_id,created_by_key_id) values
		($1,'parent',$2,'{read,manage}',null,null),($3,'child',$4,'{read}',$5,$1)`,
		[newKeyId(), randomBytes(32), newKeyId(), randomBytes(32), site.id],
	);
	// Compare all the synthetic values without putting credentials or
	// session data into a failed assertion.
	const snapshot = async () =>
		(
			await pool.query(`
			select sha256(convert_to(jsonb_build_array(o,s,sites.id,site_key,k)::text,'UTF8')) as digest
			from owner o cross join owner_sessions s cross join sites cross join api_keys k order by k.id`)
		).rows;
	const prior = await snapshot();
	expect(prior).toHaveLength(2);
	await expect(
		runMigrations({ pool, directory, cloud: await target() }),
	).rejects.toThrow();
	expect(await runMigrations({ pool, directory })).toContain(67);
	const workspace = await pool.query(
		"select id from workspace where mode='self_hosted'",
	);
	expect(workspace.rowCount).toBe(1);
	expect(await runMigrations({ pool, directory })).toEqual([]);
	expect((await pool.query("select id from workspace")).rows).toEqual(
		workspace.rows,
	);
	expect(await snapshot()).toEqual(prior);
});

it("rejects mismatched provisioning instructions before even creating a ledger", async () => {
	const { pool } = scratch();
	const valid = await target();
	for (const change of [
		{ database: "wrong" },
		{ role: "wrong" },
		{ workspaceId: "" },
		{ workspaceId: "invalid" },
	]) {
		await expect(
			runMigrations({ pool, directory, cloud: { ...valid, ...change } }),
		).rejects.toThrow();
		expect(
			(
				await pool.query(
					"select to_regclass('public.schema_migrations') as ledger",
				)
			).rows[0].ledger,
		).toBeNull();
	}
});

it("refuses an unmarked, nonempty database including objects outside public", async () => {
	const { pool } = scratch();
	await pool.query(
		"create schema other; create table other.unrelated(i integer)",
	);
	await expect(
		runMigrations({ pool, directory, cloud: await target() }),
	).rejects.toThrow();
	await expect(runMigrations({ pool, directory })).rejects.toThrow();
	expect(
		(
			await pool.query(
				"select to_regclass('public.schema_migrations') as ledger",
			)
		).rows[0].ledger,
	).toBeNull();
});

it("refuses to take over unrelated tables alongside an empty ledger", async () => {
	const { pool } = scratch();
	await pool.query(
		"create table schema_migrations(number integer primary key,name text not null,applied_at timestamptz not null default now()); create table unrelated(i integer)",
	);
	await expect(runMigrations({ pool, directory })).rejects.toThrow();
	expect(
		(await pool.query("select number from schema_migrations")).rowCount,
	).toBe(0);
});

it("refuses a view in place of the workspace or ledger", async () => {
	const { pool } = scratch();
	await runMigrations({ pool, directory });
	for (const name of ["workspace", "schema_migrations"]) {
		await pool.query(
			`alter table ${name} rename to original; create view ${name} as select * from original`,
		);
		await expect(requireCurrent(pool, migrations)).rejects.toThrow();
		await expect(runMigrations({ pool, directory })).rejects.toThrow();
		await pool.query(
			`drop view ${name}; alter table original rename to ${name}`,
		);
	}
});

it("refuses an identity with missing relationships or a disabled guard", async () => {
	const { pool } = scratch();
	await runMigrations({ pool, directory });
	await pool.query("alter table workspace disable trigger immutable_workspace");
	await expect(requireCurrent(pool, migrations)).rejects.toThrow();
	await pool.query(
		"alter table workspace enable trigger immutable_workspace; alter table owner drop constraint owner_workspace",
	);
	await expect(runMigrations({ pool, directory })).rejects.toThrow();
});

it("checks the Cloud identity on every migration and startup in both modes", async () => {
	const { pool } = scratch();
	const cloud = await target();
	await runMigrations({ pool, directory, cloud });
	await requireCurrent(pool, migrations, cloud);
	expect(await runMigrations({ pool, directory, cloud })).toEqual([]);
	for (const wrong of [
		undefined,
		{ ...cloud, workspaceId: randomUUID() },
		{ ...cloud, database: "wrong" },
		{ ...cloud, role: "wrong" },
	]) {
		await expect(requireCurrent(pool, migrations, wrong)).rejects.toThrow();
		await expect(
			runMigrations({ pool, directory, cloud: wrong }),
		).rejects.toThrow();
	}
	expect((await pool.query("select id,mode from workspace")).rows).toEqual([
		{ id: cloud.workspaceId, mode: "cloud" },
	]);
});

it("keeps local owner and demo reset out of a Cloud database", async () => {
	const { pool, url } = scratch();
	await runMigrations({ pool, directory, cloud: await target() });
	await ownerSession(new PgOwnerStore(pool));
	await insertLegacySite(pool, "first");
	await pool.query("update sites set is_demo=true");
	const io = { out: () => {}, err: () => {} };
	const env = {
		METRICS_DATABASE_URL: url,
		METRICS_OWNER_PASSWORD: randomBytes(18).toString("base64url"),
	};
	expect.soft(await runOwnerReset([], env, io)).toBe(1);
	expect.soft(await runCli(["reset"], env, io)).toBe(1);
	expect(
		(
			await pool.query(
				"select count(*)::int as n from owner_sessions cross join sites",
			)
		).rows,
	).toEqual([{ n: 1 }]);
});

it("refuses missing, duplicate and malformed identity even with a complete ledger", async () => {
	const { pool } = scratch();
	await runMigrations({ pool, directory });
	await pool.query("drop table if exists workspace cascade");
	for (const change of [
		"select 1",
		"create table workspace(slot smallint, id uuid, mode text)",
		"insert into workspace values(1,gen_random_uuid(),'unknown')",
		"update workspace set mode='self_hosted',id=null",
		"update workspace set id=gen_random_uuid(); insert into workspace select * from workspace",
	]) {
		await pool.query(change);
		await expect(requireCurrent(pool, migrations)).rejects.toThrow();
		await expect(runMigrations({ pool, directory })).rejects.toThrow();
	}
});
