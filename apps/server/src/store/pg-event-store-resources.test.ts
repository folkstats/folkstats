import type pg from "pg";
import { describe, expect, it } from "vitest";
import { QueryBusyError } from "./event-store.js";
import { PgEventStore } from "./pg-event-store.js";

/**
 * A driver error whose SQLSTATE is in class 53 (insufficient resources) is
 * what Postgres says when it is out of shared memory, disk, memory or
 * connections (#157). A read answers it as `QueryBusyError`, with the code,
 * and never as the raw driver error, which the routes would answer 500.
 * The pool here is a double that fails the way the driver does.
 */

function poolFailingWith(code: string | undefined): pg.Pool {
	const client = {
		query: async () => {
			throw Object.assign(new Error("could not resize shared memory segment"), {
				...(code === undefined ? {} : { code }),
			});
		},
		release: () => {},
	};
	return { connect: async () => client } as unknown as pg.Pool;
}

const range = {
	from: new Date("2026-12-01T00:00:00Z"),
	to: new Date("2026-12-02T00:00:00Z"),
};

async function reads(store: PgEventStore) {
	return [
		() =>
			store.liveVisitors({ siteId: "x", since: range.from, until: range.to }),
		() => store.siteActivity({ siteIds: [], now: range.to }),
	];
}

describe("a read that Postgres refuses for lack of a resource", () => {
	for (const code of ["53000", "53100", "53200", "53300", "53400"]) {
		it(`becomes QueryBusyError for ${code}, and keeps the code`, async () => {
			const store = new PgEventStore(poolFailingWith(code));
			for (const read of await reads(store)) {
				const error = await read().catch((e: unknown) => e);
				expect(error).toBeInstanceOf(QueryBusyError);
				expect((error as QueryBusyError).code).toBe(code);
			}
		});
	}

	it("leaves an error of another class, and one with no code, as it is", async () => {
		for (const code of ["42P01", "08006", "XX000", undefined]) {
			const store = new PgEventStore(poolFailingWith(code));
			for (const read of await reads(store)) {
				const error = await read().catch((e: unknown) => e);
				expect(error, String(code)).not.toBeInstanceOf(QueryBusyError);
			}
		}
	});
});
