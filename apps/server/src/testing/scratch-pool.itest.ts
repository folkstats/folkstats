import { describe, expect, it } from "vitest";
import { useScratchDatabase } from "./scratch.js";

/**
 * The scratch pool of every integration file (review of #24). A connection
 * that the server ends while a client is checked out, as a time limit of a
 * transaction or a restart does, must fail the statement that uses it and
 * never become an uncaught error that stops the test worker. The pool keeps
 * the server's own listener on each client (`db/pool.ts`), so an uncaught
 * error here would fail this file and the run.
 */
const scratch = useScratchDatabase();

describe("the scratch pool", () => {
	it("turns a connection the server ended under a checked-out client into a rejected query", async () => {
		const client = await scratch().pool.connect();
		let broken = false;
		try {
			const pid = (await client.query("select pg_backend_pid() as pid")).rows[0]
				.pid as number;
			const ended = new Promise((done) => client.once("end", done));
			// Another connection ends this client's session, as Postgres does when
			// a transaction runs past `transaction_timeout`.
			await scratch().pool.query("select pg_terminate_backend($1)", [pid]);
			await ended;
			await expect(client.query("select 1")).rejects.toThrow();
			broken = true;
		} finally {
			client.release(broken);
		}
		// The pool still serves queries on a new connection.
		const { rows } = await scratch().pool.query("select 1 as one");
		expect(rows[0].one).toBe(1);
	});
});
