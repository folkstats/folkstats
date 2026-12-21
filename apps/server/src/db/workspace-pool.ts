import pg from "pg";
import {
	loadMigrations,
	requireCurrentTransaction,
	resolveMigrationsDirectory,
} from "./migrate.js";
import { silence } from "./pool.js";
import type { CloudTarget } from "./workspace.js";

type Binding = Readonly<CloudTarget & { generation: number }>;

export interface WorkspaceSQL {
	query<Row extends pg.QueryResultRow = pg.QueryResultRow>(
		text: string,
		values?: unknown[],
	): Promise<pg.QueryResult<Row>>;
}

function unavailable() {
	return new Error("Workspace unavailable.");
}

// Provisioning owns the grants. Refuse an owner, a role with elevated
// privileges or membership, a database still open to PUBLIC, and mutable
// identity or ledger grants. Only the operator can audit the other databases.
export async function requireRuntime(client: pg.PoolClient) {
	const { rows } = await client.query<{ safe: boolean }>(`
		select not (r.rolsuper or r.rolcreatedb or r.rolcreaterole or r.rolreplication or r.rolbypassrls)
			and not exists (select from pg_auth_members where member = r.oid)
			and not exists (
				select from aclexplode(coalesce(d.datacl, acldefault('d', d.datdba)))
				where grantee = 0 and privilege_type in ('CONNECT','TEMPORARY')
			)
			and r.rolcanlogin and has_database_privilege(d.oid, 'CONNECT')
			and not has_database_privilege(d.oid, 'CREATE, TEMPORARY')
			and not exists (select from pg_namespace where has_schema_privilege(oid, 'CREATE'))
			and not exists (
				select from pg_class c where c.oid in ('public.workspace'::regclass, 'public.schema_migrations'::regclass)
				and (has_table_privilege(c.oid, 'DELETE, TRUNCATE, TRIGGER')
					or has_any_column_privilege(c.oid, 'INSERT, UPDATE'))
			) as safe
		from pg_roles r join pg_database d on d.datname = current_database()
		where r.rolname = current_user and r.oid <> d.datdba`);
	if (rows[0]?.safe !== true) throw unavailable();
}

export function requireWorkspaceCredentials(
	connectionString: string,
	binding: Binding,
) {
	// pg fills missing credentials from the environment. Require an explicit
	// target and reject query overrides before opening even one connection.
	const url = URL.parse(connectionString);
	if (
		!url ||
		!["postgres:", "postgresql:"].includes(url.protocol) ||
		!url.hostname ||
		!url.username ||
		!url.password ||
		url.pathname.length < 2 ||
		url.search ||
		url.hash ||
		!Number.isSafeInteger(binding.generation) ||
		binding.generation < 1
	)
		throw unavailable();
	return url;
}

/**
 * Internal only. A trusted directory supplies one immutable binding and
 * its credential. Each attempt checks that binding afresh. Never retry
 * implicitly, especially after an uncertain commit. Callers supply trusted
 * application SQL, with data as parameters, and await it within work.
 */
export function createWorkspacePool(
	connectionString: string,
	target: Binding,
	isActive: (binding: Binding) => Promise<boolean>,
) {
	const binding = Object.freeze({ ...target });
	requireWorkspaceCredentials(connectionString, binding);
	const migrations = loadMigrations(resolveMigrationsDirectory());
	const pool = new pg.Pool({
		connectionString,
		max: 1,
		connectionTimeoutMillis: 5_000,
		idleTimeoutMillis: 30_000,
	});
	silence(pool);

	async function transaction<T>(
		work: (sql: WorkspaceSQL) => Promise<T>,
	): Promise<T> {
		const client = await pool.connect().catch(() => {
			throw unavailable();
		});
		let discard = false;
		let open = false;
		try {
			await client.query("begin");
			await requireCurrentTransaction(client, migrations, binding);
			await requireRuntime(client);
			if ((await isActive(binding)) !== true) throw unavailable();
			open = true;
			const result = await work({
				async query<Row extends pg.QueryResultRow>(
					text: string,
					values?: unknown[],
				) {
					if (!open || client.getTransactionStatus() !== "T")
						throw unavailable();
					return client.query<Row>(text, values);
				},
			});
			open = false;
			if (
				client.getTransactionStatus() !== "T" ||
				(await isActive(binding)) !== true
			)
				throw unavailable();
			const commit = await client.query("commit");
			if (commit.command !== "COMMIT") throw unavailable();
			return result;
		} catch (error) {
			open = false;
			try {
				await client.query("rollback");
			} catch {
				discard = true;
			}
			throw error;
		} finally {
			// A reset failure after COMMIT cannot make the write retryable.
			if (!discard) {
				try {
					await client.query("discard all");
				} catch {
					discard = true;
				}
			}
			client.release(discard);
		}
	}
	return { transaction, end: () => pool.end() };
}
