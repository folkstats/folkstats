import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Migration `0028` (#89) replaces the checks of `events` on its origin.
 * Postgres validates the new constraints of one `ALTER TABLE` in one pass over
 * each partition, under the lock that statement holds, so all of them are in
 * one statement, as in `0014`.
 */
const file = resolve(
	import.meta.dirname,
	"../../../../db/migrations/0028_page_requests.sql",
);
const text = readFileSync(file, "utf8");
const statements = text
	.split("\n")
	.filter((line) => !line.trim().startsWith("--"))
	.join("\n")
	.split(";")
	.map((s) => s.trim())
	.filter((s) => s !== "");

describe("migration 0028", () => {
	it("replaces every check of events in one ALTER TABLE", () => {
		const alters = statements.filter((s) => /^alter table events\b/i.test(s));
		expect(alters).toHaveLength(1);
		const alter = alters[0] ?? "";
		expect(alter).toMatch(/drop constraint events_origin_check\b/i);
		expect(alter).toMatch(/drop constraint events_server_has_no_visit\b/i);
		expect(alter).toMatch(/add constraint events_request_has_visit\b/i);
		expect(alter.match(/\bcheck\s*\(/gi)).toHaveLength(3);
	});

	it("adds no column, so no row is rewritten", () => {
		expect(statements.join("\n")).not.toMatch(/add column/i);
	});

	it("says what the statement and the index cost", () => {
		expect(text).toMatch(/ACCESS EXCLUSIVE/);
		expect(text).toMatch(/one pass/);
	});
});
