import { envSchema } from "@folkstats/core";
import {
	logMigrationFailure,
	resolveMigrationsDirectory,
	runMigrations,
} from "./db/migrate.js";
import { createPool } from "./db/pool.js";
import { installFatalHandlers } from "./fatal.js";
import { createLogger } from "./log.js";

const logger = createLogger();
installFatalHandlers({
	logger,
	target: process,
	exit: (code) => process.exit(code),
});

// A one-off command with no listener, jobs, dashboard or owner credentials.
async function migrate(): Promise<number> {
	const url = envSchema.shape.METRICS_DATABASE_URL.safeParse(
		process.env.METRICS_DATABASE_URL,
	);
	if (process.argv.length !== 2 || !url.success) {
		logger.log({
			level: "error",
			event: "env_invalid",
			message:
				"The migration command takes no arguments. Set METRICS_DATABASE_URL to a valid PostgreSQL connection string.",
		});
		return 2;
	}
	try {
		const pool = createPool(url.data);
		let count: number;
		try {
			const applied = await runMigrations({
				pool,
				directory: resolveMigrationsDirectory(),
			});
			count = applied.length;
		} finally {
			await pool.end();
		}
		logger.log({ level: "info", event: "migrations_applied", count });
		return 0;
	} catch (error) {
		logMigrationFailure(logger, error);
		return 1;
	}
}

process.exitCode = await migrate();
