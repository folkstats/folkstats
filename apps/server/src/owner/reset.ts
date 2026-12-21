import {
	hashPassword,
	MIN_PASSWORD_CHARACTERS,
	strongEnough,
} from "../auth/password.js";
import {
	loadMigrations,
	requireCurrent,
	resolveMigrationsDirectory,
} from "../db/migrate.js";
import { createPool } from "../db/pool.js";
import { describeError } from "../log.js";
import { PgOwnerStore } from "../store/pg-owner-store.js";

/**
 * The owner's password reset (#47), a command run on the machine that runs
 * the server. In the compose stack:
 *
 *   read -rs METRICS_OWNER_PASSWORD; export METRICS_OWNER_PASSWORD
 *   docker compose exec -e METRICS_OWNER_PASSWORD server node dist/owner-reset.js
 *
 * It reads the new password from METRICS_OWNER_PASSWORD and the database from
 * METRICS_DATABASE_URL, never from an argument, and prints neither. It sets
 * the new hash and deletes every session in one transaction, so every
 * browser that was signed in has to sign in again. It sends no email. There
 * is no email in this tool yet, and a reset never needs one.
 */

export interface ResetIo {
	out(line: string): void;
	err(line: string): void;
}

const MAX_PASSWORD = 1024;

function isPostgresUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return (
			(url.protocol === "postgres:" || url.protocol === "postgresql:") &&
			url.hostname !== ""
		);
	} catch {
		return false;
	}
}

export async function runOwnerReset(
	argv: string[],
	env: Record<string, string | undefined>,
	io: ResetIo,
): Promise<number> {
	if (argv.length > 0) {
		// The argument is never printed. A person may have typed the password there.
		io.err(
			"This command takes no arguments. Put the new password in METRICS_OWNER_PASSWORD and run it again.",
		);
		return 2;
	}
	const password = env.METRICS_OWNER_PASSWORD;
	const url = env.METRICS_DATABASE_URL;
	if (password === undefined || password === "") {
		io.err(
			"METRICS_OWNER_PASSWORD is missing. Set it to the new password in the environment of this command.",
		);
		return 2;
	}
	if (!strongEnough(password) || password.length > MAX_PASSWORD) {
		io.err(
			`METRICS_OWNER_PASSWORD is malformed. The password needs at least ${MIN_PASSWORD_CHARACTERS} characters that are not white space, and at most ${MAX_PASSWORD} in all.`,
		);
		return 2;
	}
	if (url === undefined || url === "") {
		io.err("METRICS_DATABASE_URL is missing.");
		return 2;
	}
	if (!isPostgresUrl(url)) {
		io.err(
			"METRICS_DATABASE_URL is malformed (expected a postgres:// or postgresql:// connection string).",
		);
		return 2;
	}

	const pool = createPool(url);
	try {
		const table = await pool.query<{ ready: boolean }>(
			"select to_regclass('owner_sessions') is not null as ready",
		);
		if (table.rows[0]?.ready !== true) {
			io.err(
				"The database is not migrated. Run node dist/migrate.js first, then run this again.",
			);
			return 1;
		}
		await requireCurrent(pool, loadMigrations(resolveMigrationsDirectory()));
		const store = new PgOwnerStore(pool);
		const done = await store.resetPassword(await hashPassword(password));
		if (done === null) {
			io.err(
				"No owner exists yet. Claim the install first, on the sign-in page or with POST /v1/claim.",
			);
			return 1;
		}
		io.out(
			`The owner's password was changed and ${done.sessions} ${done.sessions === 1 ? "session was" : "sessions were"} signed out. No email was sent.`,
		);
		return 0;
	} catch (error) {
		// A driver error can carry the address, so only its class and code are shown.
		const { error_class, error_code } = describeError(error);
		io.err(
			`The command could not reach the database or the change failed (${error_class}${error_code === undefined ? "" : ` ${error_code}`}). Nothing was changed.`,
		);
		return 1;
	} finally {
		await pool.end().catch(() => {});
	}
}
