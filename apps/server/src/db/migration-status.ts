import type pg from "pg";
import { loadMigrations, requireCurrent } from "./migrate.js";

/**
 * What `GET /v1/migrations` reads (#97). `carried` is the numbers of the
 * migration files this server holds, read once when it starts, and `applied`
 * asks the database which numbers it has applied, each time. The two are
 * compared by the caller, so a server that started and was then pointed at
 * another database, or a database changed by hand, is seen.
 */
export interface MigrationStatusSource {
	carried: readonly number[];
	applied: () => Promise<number[]>;
}

export function createMigrationStatusSource(
	pool: pg.Pool,
	directory: string,
): MigrationStatusSource & { requireCurrent(): Promise<void> } {
	const migrations = loadMigrations(directory);
	return {
		requireCurrent: () => requireCurrent(pool, migrations),
		carried: migrations.map((migration) => migration.number),
		applied: async () => {
			// A database that was never migrated has no table, which is no
			// migration applied and not an error.
			const table = await pool.query<{ found: string | null }>(
				"select to_regclass('schema_migrations') as found",
			);
			if (table.rows[0]?.found == null) return [];
			const result = await pool.query<{ number: number }>(
				"select number from schema_migrations order by number",
			);
			return result.rows.map((row) => row.number);
		},
	};
}
