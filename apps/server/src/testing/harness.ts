import { randomBytes } from "node:crypto";
import pg from "pg";
import { silence } from "../db/pool.js";

/**
 * The integration test harness. Every test file gets its own scratch
 * database on the Postgres named by TEST_DATABASE_URL. The harness creates it
 * and drops it, and a last step fails the run if one is left behind.
 *
 * No message here carries the connection string. The string holds a password.
 */

export const SCRATCH_PREFIX = "mm_scratch_";

/** A name is a test database when "test" is a whole word in it. */
const TEST_NAME = /(^|[_-])test([_-]|$)/;
/** The only characters a generated or checked name may hold, so it is safe to quote. */
const SAFE_NAME = /^[a-z0-9_-]+$/;

function databaseName(url: string): string | null {
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
			return null;
		}
		return decodeURIComponent(parsed.pathname.replace(/^\//, ""));
	} catch {
		return null;
	}
}

/**
 * Returns the database name, or throws. A database whose name does not look
 * like a test database is refused, so a mistaken variable cannot point the
 * suite at real data.
 */
export function assertTestDatabaseName(url: string): string {
	const name = databaseName(url);
	if (name === null) {
		throw new Error(
			"TEST_DATABASE_URL is not a postgres:// or postgresql:// connection string.",
		);
	}
	if (!TEST_NAME.test(name) || !SAFE_NAME.test(name)) {
		throw new Error(
			`The database "${name.slice(0, 40)}" does not look like a test database. Its name must contain the word "test" between underscores or dashes, for example metrics_test. Integration tests create and drop databases, so they refuse anything else.`,
		);
	}
	return name;
}

/** The same server as the admin URL, with another database. */
export function urlForDatabase(adminUrl: string, database: string): string {
	const parsed = new URL(adminUrl);
	parsed.pathname = `/${database}`;
	return parsed.toString();
}

function quote(name: string): string {
	if (!SAFE_NAME.test(name)) throw new Error("Unsafe database name.");
	return `"${name}"`;
}

async function withAdmin<T>(
	adminUrl: string,
	work: (client: pg.Client) => Promise<T>,
): Promise<T> {
	const client = new pg.Client({ connectionString: adminUrl });
	// Keep the driver's own error text, which can name an address, out of the output.
	client.on("error", () => {});
	try {
		await client.connect();
	} catch {
		throw new Error(
			"Could not connect to the database in TEST_DATABASE_URL. Check that it is running and that the address is right.",
		);
	}
	try {
		return await work(client);
	} finally {
		await client.end().catch(() => {});
	}
}

export function newRunPrefix(): string {
	return `${SCRATCH_PREFIX}${randomBytes(4).toString("hex")}_`;
}

export async function createScratchDatabase(
	adminUrl: string,
	runPrefix: string,
): Promise<string> {
	assertTestDatabaseName(adminUrl);
	const name = `${runPrefix}${randomBytes(4).toString("hex")}`;
	await withAdmin(adminUrl, (client) =>
		client.query(`create database ${quote(name)}`),
	);
	return name;
}

export async function dropScratchDatabase(
	adminUrl: string,
	name: string,
): Promise<void> {
	assertTestDatabaseName(adminUrl);
	if (!name.startsWith(SCRATCH_PREFIX)) {
		throw new Error("Refusing to drop a database that is not a scratch one.");
	}
	await withAdmin(adminUrl, (client) =>
		client.query(`drop database if exists ${quote(name)} with (force)`),
	);
}

export async function listScratchDatabases(
	adminUrl: string,
	runPrefix: string,
): Promise<string[]> {
	return await withAdmin(adminUrl, async (client) => {
		const result = await client.query<{ datname: string }>(
			"select datname from pg_database where starts_with(datname, $1) order by datname",
			[runPrefix],
		);
		return result.rows.map((row) => row.datname);
	});
}

export interface Scratch {
	/** A pool on the scratch database. */
	pool: pg.Pool;
	url: string;
	name: string;
	/** Closes the pool and drops the database. */
	dispose: () => Promise<void>;
}

/**
 * Creates a scratch database with a generated name and a pool on it. Test
 * files use `useScratchDatabase` in `scratch.ts`, which calls this in
 * `beforeAll` and `dispose` in `afterAll`.
 */
export async function createScratch(
	adminUrl: string,
	runPrefix: string,
): Promise<Scratch> {
	const name = await createScratchDatabase(adminUrl, runPrefix);
	const url = urlForDatabase(adminUrl, name);
	const pool = new pg.Pool({ connectionString: url, max: 6 });
	// The server's own listeners, so a connection the server ends under a
	// checked-out client fails its statement and never the test worker.
	silence(pool);
	return {
		pool,
		url,
		name,
		dispose: async () => {
			await pool.end().catch(() => {});
			await dropScratchDatabase(adminUrl, name);
		},
	};
}
