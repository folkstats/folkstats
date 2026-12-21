import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Migration `0014` (#73) adds three checks to `events`, the largest table.
 * Postgres validates the new constraints of one `ALTER TABLE` in one pass over
 * each partition, under the lock that statement holds. Two statements would
 * read every partition twice, each time under an `ACCESS EXCLUSIVE` lock. So
 * the three checks are in one statement, and its comment says what it costs.
 */
const file = resolve(
	import.meta.dirname,
	"../../../../db/migrations/0014_server_events.sql",
);
const text = readFileSync(file, "utf8");
const statements = text
	.split("\n")
	.filter((line) => !line.trim().startsWith("--"))
	.join("\n")
	.split(";")
	.map((s) => s.trim())
	.filter((s) => s !== "");

describe("migration 0014", () => {
	it("adds every check of events in one ALTER TABLE", () => {
		const alters = statements.filter((s) => /^alter table events\b/i.test(s));
		expect(alters).toHaveLength(1);
		const alter = alters[0] ?? "";
		expect(alter).toMatch(/add column origin\b/i);
		expect(alter).toMatch(/add column user_id\b/i);
		expect(alter).toMatch(/add constraint events_server_has_no_visit\b/i);
		expect(alter.match(/\bcheck\s*\(/gi)).toHaveLength(3);
	});

	it("says what the statement and the index cost, and no longer claims two checks", () => {
		expect(text).not.toMatch(/The two checks/);
		expect(text).toMatch(/ACCESS EXCLUSIVE/);
		expect(text).toMatch(/one pass/);
	});
});
