import type { Shutdown } from "./shutdown.js";

/**
 * The server's shutdown handlers, in the order they are registered (#63,
 * review). The hook runs them in reverse, so the job runner stops claiming
 * first, the tracking plans, the key writes, the test marks, the event buffer
 * and the drop counts drain as before, and only then does the server wait for
 * the job in hand, with a bound of its own, just before the pools close. A job
 * that waits on a lock can no longer use up the time the buffer needs.
 */

/**
 * How long shutdown waits for the job in hand, after the buffer has drained.
 * Well under the shutdown limit of 8 seconds. A job still running then gives
 * its claim back, so a restart does not wait out the lease.
 */
export const JOB_WAIT_LIMIT_MS = 2_000;

export interface ShutdownParts {
	pool: { end(): Promise<void> };
	queryPool: { end(): Promise<void> };
	drops: { drain(): Promise<void> };
	/** The counts of declared bots (#57), drained like the drop counts. */
	botCounts: { drain(): Promise<void> };
	/** The counts of the traffic rules (#114), drained like the bot counts. */
	trafficCounts: { drain(): Promise<void> };
	buffer: { drain(): Promise<void> };
	testMarks: { drain(): Promise<void> };
	keyUses: { drain(): Promise<void> };
	/** The times of failed Stripe signatures (#42), drained like the key writes. */
	stripeFailures: { drain(): Promise<void> };
	plans: { stop(): void | Promise<void> };
	/** The job runner, or null on a server with METRICS_JOBS off. */
	jobs: {
		halt(): void;
		settle(limitMs: number): Promise<unknown>;
	} | null;
}

export function registerShutdown(
	shutdown: Pick<Shutdown, "register">,
	parts: ShutdownParts,
): void {
	// Registered first, so they are torn down last.
	shutdown.register("database pool", () => parts.pool.end());
	shutdown.register("query pool", () => parts.queryPool.end());
	const { jobs } = parts;
	if (jobs !== null) {
		// After the buffer has drained and before the pools close.
		shutdown.register("jobs: wait for the job in hand", async () => {
			await jobs.settle(JOB_WAIT_LIMIT_MS);
		});
	}
	// Registered before the buffer, so it drains after it: the buffer's drain
	// can still drop an event it cannot store, and that drop is counted too.
	shutdown.register("drop counts", () => parts.drops.drain());
	shutdown.register("bot counts", () => parts.botCounts.drain());
	shutdown.register("traffic counts", () => parts.trafficCounts.drain());
	// The listener has stopped by then, so nothing new is added while it drains.
	shutdown.register("event buffer", () => parts.buffer.drain());
	shutdown.register("test event marks", () => parts.testMarks.drain());
	shutdown.register("key last-used writes", () => parts.keyUses.drain());
	shutdown.register("stripe failed-signature writes", () =>
		parts.stripeFailures.drain(),
	);
	shutdown.register("tracking plans", () => parts.plans.stop());
	if (jobs !== null) {
		// Registered last, so it runs first.
		shutdown.register("jobs: stop claiming", () => jobs.halt());
	}
}
