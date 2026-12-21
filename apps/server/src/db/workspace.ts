import type pg from "pg";

/** Internal provisioning record. No CLI, environment or HTTP path constructs it. */
export interface CloudTarget {
	readonly database: string;
	readonly role: string;
	readonly workspaceId: string;
}

const UUID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Fixed text only. Never include a database, role, UUID or driver message. */
export class WorkspaceError extends Error {
	constructor() {
		super("The database does not match the expected workspace.");
	}
}

/** Under the migration lock, before any schema change. Check both the
 * authenticated login and effective role. A local installation gets its
 * target from the same configured connection as before. */
export async function inspectTarget(
	client: pg.PoolClient,
	cloud?: CloudTarget,
) {
	if (
		cloud !== undefined &&
		(typeof cloud?.workspaceId !== "string" || !UUID.test(cloud.workspaceId))
	)
		throw new WorkspaceError();
	const database = cloud === undefined ? client.database : cloud.database;
	const role = cloud === undefined ? client.user : cloud.role;
	const {
		rows: [row],
	} = await client.query<{
		database: string;
		login: string;
		role: string;
		schema: string;
		ledger: boolean;
		workspace: boolean;
		invalid: boolean;
	}>(`select current_database() as database, session_user as login, current_user as role,
		current_schema() as schema, to_regclass('public.schema_migrations') is not null as ledger,
		to_regclass('public.workspace') is not null as workspace,
		exists (select from pg_catalog.pg_class
			where oid in (to_regclass('public.schema_migrations'),to_regclass('public.workspace'))
			and (relkind <> 'r' or relpersistence <> 'p')) as invalid`);
	if (
		!row ||
		row.database !== database ||
		row.login !== role ||
		row.role !== role ||
		row.schema !== "public" ||
		row.invalid
	)
		throw new WorkspaceError();
	await client.query("set local search_path to public, pg_temp");
	return row;
}

/** Never claim a different application or a partially restored database.
 * Check the catalogs rather than the objects visible through a user's grants. */
export async function requireEmpty(client: pg.PoolClient, bareLedger: boolean) {
	// A local migration rehearsal can preinstall the empty ledger with
	// its own trigger. It cannot provide any other application tables.
	const { rows } = await client.query<{ empty: boolean }>(
		`
		select not exists (
			select from pg_namespace where nspname not in ('public','information_schema') and nspname !~ '^pg_'
			union all select from pg_class where relnamespace='public'::regnamespace
				and relkind <> 'i' and relname <> 'schema_migrations'
			union all select from pg_proc where pronamespace='public'::regnamespace and not $1
			union all select from pg_type where typnamespace='public'::regnamespace and not $1
			union all select from pg_extension where extname <> 'plpgsql'
			union all select from pg_largeobject_metadata
		) as empty`,
		[bareLedger],
	);
	if (rows[0]?.empty !== true) throw new WorkspaceError();
}

/** Require exactly one row. The schema-qualified name cannot resolve to a
 * temporary table left behind on a reused connection. */
export async function verifyWorkspace(
	client: pg.PoolClient,
	cloud?: CloudTarget,
) {
	const { rows } = await client.query<{
		slot: number;
		id: string;
		mode: string;
		bound: boolean;
	}>(`select slot,id,mode,
		exists (select from pg_trigger where tgrelid='public.workspace'::regclass
			and tgname='immutable_workspace' and tgenabled in ('O','A'))
		and (select count(distinct conrelid) from pg_constraint
			where confrelid='public.workspace'::regclass and contype='f' and convalidated
			and conrelid in ('public.owner'::regclass,'public.sites'::regclass))=2 as bound
		from public.workspace limit 2`);
	const row = rows[0];
	if (
		rows.length !== 1 ||
		row?.slot !== 1 ||
		!row.bound ||
		typeof row.id !== "string" ||
		!UUID.test(row.id) ||
		row.mode !== (cloud === undefined ? "self_hosted" : "cloud") ||
		(cloud !== undefined && row.id !== cloud.workspaceId)
	)
		throw new WorkspaceError();
}
