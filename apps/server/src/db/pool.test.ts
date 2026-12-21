import { afterEach, describe, expect, it } from "vitest";
import {
	createPool,
	createQueryPool,
	QUERY_POOL_IDLE_MS,
	QUERY_POOL_SIZE,
	QUERY_POOL_WAIT_MS,
} from "./pool.js";

/**
 * The options of the two pools. No connection is made: a pool connects when
 * it is first asked for a client, and nothing here asks.
 */
describe("the pools", () => {
	const made: { end: () => Promise<void> }[] = [];
	afterEach(async () => {
		for (const pool of made.splice(0)) await pool.end();
	});
	// Built at run time. Nothing listens there and nothing is connected.
	const address = `postgres://nobody@127.0.0.1:${9}/nothing_test`;

	it("keeps an idle query connection for ten minutes, not for thirty seconds", () => {
		// A new connection cost 25 to 120 ms on half a core (measured
		// 2026-12-08), and after 30 seconds of quiet every request of a page
		// paid it. See the comment on the constant.
		const pool = createQueryPool(address);
		made.push(pool);
		expect(QUERY_POOL_IDLE_MS).toBe(10 * 60_000);
		expect(pool.options.idleTimeoutMillis).toBe(QUERY_POOL_IDLE_MS);
		expect(pool.options.max).toBe(QUERY_POOL_SIZE);
		expect(pool.options.connectionTimeoutMillis).toBe(QUERY_POOL_WAIT_MS);
	});

	it("leaves the server's other pool as it was", () => {
		const pool = createPool(address);
		made.push(pool);
		expect(pool.options.idleTimeoutMillis).toBe(30_000);
		expect(pool.options.max).toBe(10);
	});
});
