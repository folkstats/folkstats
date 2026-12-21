import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { describeError, type Logger } from "../log.js";
import {
	checkMigrationNames,
	formatNumber,
	MIGRATION_NAME,
	MigrationFolderError,
} from "./migrations-check.js";
import {
	type CloudTarget,
	inspectTarget,
	requireEmpty,
	verifyWorkspace,
	WorkspaceError,
} from "./workspace.js";

const WORKSPACE_MIGRATION = 67;

class MigrationHistoryError extends Error {}

export class MigrationAheadError extends MigrationHistoryError {
	override name = "MigrationAheadError";
}

export interface Migration {
	number: number;
	name: string;
	sql: string;
}

export interface RunOptions {
	pool: pg.Pool;
	directory: string;
	cloud?: CloudTarget | undefined;
}

/** Reads the folder and checks its numbering. The README is not a migration. */
export function loadMigrations(directory: string): Migration[] {
	const names = readdirSync(directory).filter((name) => name !== "README.md");
	checkMigrationNames(names);
	if (names.length === 0)
		throw new MigrationFolderError("The db/migrations folder is empty.");
	return names.sort().map((file) => {
		const match = MIGRATION_NAME.exec(file) as RegExpExecArray;
		return {
			number: Number(match[1]),
			name: match[2] as string,
			sql: readFileSync(join(directory, file), "utf8"),
		};
	});
}

/**
 * Finds `db/migrations` by walking up from this file. It sits three levels up
 * from `apps/server/dist` in the repository and beside `dist` in the image,
 * so no setting is needed.
 */
export function resolveMigrationsDirectory(
	from: string = dirname(fileURLToPath(import.meta.url)),
): string {
	let dir = from;
	for (;;) {
		const candidate = join(dir, "db", "migrations");
		try {
			readdirSync(candidate);
			return candidate;
		} catch {
			// Not here. Try the parent.
		}
		const parent = dirname(dir);
		if (parent === dir) {
			throw new MigrationFolderError(
				"The db/migrations folder was not found. It should sit beside the server, in the repository or in the image.",
			);
		}
		dir = parent;
	}
}

// A recorded migration has always stored the short name (events for
// 0001_events.sql). Only an exact prefix can safely be resumed. In
// particular never interpolate a value from a malformed column into logs.
async function pending(
	client: pg.PoolClient,
	migrations: Migration[],
): Promise<Migration[]> {
	const { rows } = await client.query<{ number: number; name: string }>(
		"select number, name from public.schema_migrations order by number",
	);
	const malformed = () =>
		new MigrationHistoryError(
			"The database migration history does not match the migration files. Check the installed version and restore a verified backup if needed.",
		);
	if (
		rows.some(
			({ number }) => !Number.isInteger(number) || number < 1 || number > 9999,
		)
	)
		throw malformed();
	const unknown = rows.filter((row) => row.number > migrations.length);
	if (unknown.length > 0) {
		throw new MigrationAheadError(
			`The database holds migration ${unknown.map((row) => formatNumber(row.number)).join(", ")} that this version of the code does not have. It was probably migrated by a newer version. Update Folkstats, or restore a database from before that version.`,
		);
	}
	if (
		rows.some(
			({ number, name }, i) => number !== i + 1 || name !== migrations[i]?.name,
		)
	)
		throw malformed();
	return migrations.slice(rows.length);
}

/** The caller owns the transaction. Hold the shared migration lock through
 * the checks and any work performed on this client. */
export async function requireCurrentTransaction(
	client: pg.PoolClient,
	migrations: Migration[],
	cloud?: CloudTarget,
): Promise<void> {
	const lock = await client.query<{ ready: boolean }>(
		"select pg_try_advisory_xact_lock_shared(hashtext('molted-metrics:migrations')) as ready",
	);
	if (lock.rows[0]?.ready !== true)
		throw new MigrationHistoryError(
			"A database migration is running. Wait for it to finish before starting the server.",
		);
	const target = await inspectTarget(client, cloud);
	if (!target.ledger || (await pending(client, migrations)).length > 0) {
		throw new MigrationHistoryError(
			"Database migrations are pending. Run node dist/migrate.js before starting the server.",
		);
	}
	if (!target.workspace || migrations.length < WORKSPACE_MIGRATION)
		throw new WorkspaceError();
	await verifyWorkspace(client, cloud);
}

/** The listener never creates or updates the ledger. */
export async function requireCurrent(
	pool: pg.Pool,
	migrations: Migration[],
	cloud?: CloudTarget,
): Promise<void> {
	const client = await pool.connect();
	try {
		await client.query("begin read only");
		await requireCurrentTransaction(client, migrations, cloud);
		await client.query("commit");
	} catch (error) {
		await client.query("rollback").catch(() => {});
		throw error;
	} finally {
		client.release();
	}
}

/** Folder errors may include a filename and driver errors may include the URL. */
export function logMigrationFailure(logger: Logger, error: unknown): void {
	if (
		error instanceof MigrationHistoryError ||
		error instanceof WorkspaceError
	) {
		logger.log({
			level: "error",
			event: "migrations_failed",
			message: error.message,
		});
	} else if (error instanceof MigrationFolderError) {
		logger.log({
			level: "error",
			event: "migrations_failed",
			message:
				"Check that db/migrations is present and contains the complete numbered migration files.",
		});
	} else {
		logger.log({
			level: "error",
			event: "migrations_failed",
			message:
				"The database migrations failed. Check that the database is running and that METRICS_DATABASE_URL is right.",
			...describeError(error),
		});
	}
}

/**
 * Applies the pending migrations in order. It runs in one transaction under
 * an advisory lock, so a second instance that starts at the same moment
 * waits, then finds nothing left to do. Returns the numbers it applied.
 *
 * It throws a MigrationAheadError when the database holds a migration this
 * folder does not have, and it applies nothing in that case.
 */
export async function runMigrations(options: RunOptions): Promise<number[]> {
	const migrations = loadMigrations(options.directory);
	const cloud = options.cloud === undefined ? undefined : { ...options.cloud };
	const client = await options.pool.connect();
	const applied: number[] = [];
	try {
		await client.query("begin");
		await client.query(
			"select pg_advisory_xact_lock(hashtext('molted-metrics:migrations'))",
		);
		const target = await inspectTarget(client, cloud);
		const remaining = target.ledger
			? await pending(client, migrations)
			: migrations;
		const recorded = migrations.length - remaining.length;
		const hasWorkspace = recorded >= WORKSPACE_MIGRATION;
		if (target.workspace !== hasWorkspace) throw new WorkspaceError();
		if (target.workspace) {
			await verifyWorkspace(client, cloud);
		} else if (
			cloud !== undefined &&
			(target.ledger || migrations.length < WORKSPACE_MIGRATION)
		) {
			throw new WorkspaceError();
		}
		if (recorded === 0) await requireEmpty(client, target.ledger);
		if (!target.ledger) {
			await client.query(
				`create table public.schema_migrations (
				number integer primary key,
				name text not null,
				applied_at timestamptz not null default now()
			)`,
			);
		}
		for (const migration of remaining) {
			if (migration.number === WORKSPACE_MIGRATION) {
				await client.query(
					"select set_config('folkstats.provision_workspace',$1,true)",
					[cloud?.workspaceId ?? ""],
				);
			}
			await client.query(migration.sql);
			if (migration.number === WORKSPACE_MIGRATION)
				await verifyWorkspace(client, cloud);
			await client.query(
				"insert into public.schema_migrations (number, name) values ($1, $2)",
				[migration.number, migration.name],
			);
			applied.push(migration.number);
		}
		await client.query("commit");
		return applied;
	} catch (error) {
		await client.query("rollback").catch(() => {});
		throw error;
	} finally {
		client.release();
	}
}
