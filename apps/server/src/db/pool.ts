import pg from "pg";

/**
 * The server's one pool. The driver's own errors can carry an address, so a
 * dropped idle connection is swallowed here and never printed.
 */
export function createPool(connectionString: string): pg.Pool {
	const pool = new pg.Pool({
		connectionString,
		max: 10,
		connectionTimeoutMillis: 5_000,
		idleTimeoutMillis: 30_000,
	});
	silence(pool);
	return pool;
}

/**
 * The driver's own errors can carry an address, so none is printed. An idle
 * client's error goes to the pool. A client that is checked out has no
 * listener from the pool, and the server ending its session (a time limit, a
 * restart) would then be an uncaught exception that stops the process. Each
 * client keeps one listener of its own for its whole life, so that error
 * reaches the statement that is running, or nothing, and never the process.
 * The integration tests' scratch pools take the same listeners
 * (`testing/harness.ts`).
 */
export function silence(pool: pg.Pool): void {
	pool.on("error", () => {});
	pool.on("connect", (client) => {
		client.on("error", () => {});
	});
}

/**
 * How many connections the query routes may hold at once. Four, for three
 * reasons. A query reads many rows and keeps one core of the database busy
 * for as long as it runs, so a few at a time is all a small host can do
 * beside ingest. A dashboard page asks for about as many numbers as that, and
 * the rest of a burst waits a moment. And the query pool is a pool of its
 * own, apart from the ten of the server's other work, so the two together stay
 * far below the default of a hundred connections a Postgres allows. A read
 * never takes a connection from ingest, the site routes or `/health`.
 */
export const QUERY_POOL_SIZE = 4;

/**
 * How long a query waits for a free connection before the server answers 503
 * `busy`. Two seconds is short enough that a client is told at once that the
 * server is full, and long enough that a burst from one dashboard page, whose
 * queries each take a fraction of a second, is served in turn.
 */
export const QUERY_POOL_WAIT_MS = 2_000;

/**
 * How long an idle connection of the query pool is kept. Ten minutes, where
 * the server's other pool keeps one for thirty seconds. A new connection has
 * to be opened and signed in, which took 25 to 120 ms on the half core the
 * server is sized for (measured 2026-12-08: the live count answered in 34 to
 * 133 ms after 35 seconds of quiet and in 10 to 12 ms otherwise). A page
 * that is looked at now and then paid that on every request it made. The
 * cost is at most four idle sessions in Postgres for ten minutes after the
 * last query, a few megabytes each.
 */
export const QUERY_POOL_IDLE_MS = 10 * 60_000;

/**
 * True for the error `pg` throws when no connection was free in the wait of
 * `connectionTimeoutMillis`. The driver gives it no code, so its fixed text
 * is the only mark. A test saturates a real pool and sees this text, so a
 * driver that changes it fails that test.
 */
export function isPoolWaitTimeout(error: unknown): boolean {
	return (
		error instanceof Error &&
		error.message === "timeout exceeded when trying to connect"
	);
}

/**
 * The pool of the query routes. Same driver, same silence about its errors.
 * The caller registers `end` with the shutdown hook.
 */
export function createQueryPool(
	connectionString: string,
	options: { waitMs?: number } = {},
): pg.Pool {
	const pool = new pg.Pool({
		connectionString,
		max: QUERY_POOL_SIZE,
		connectionTimeoutMillis: options.waitMs ?? QUERY_POOL_WAIT_MS,
		idleTimeoutMillis: QUERY_POOL_IDLE_MS,
	});
	silence(pool);
	return pool;
}
