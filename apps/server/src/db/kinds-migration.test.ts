import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ACTOR_KINDS } from "@folkstats/core";
import { describe, expect, it } from "vitest";

/**
 * Migration 0036 (#249). Its checks repeat the list of kinds of actor,
 * because a check cannot read code, and its indexes are split by the kind.
 * A kind added to the list, or taken out, fails here until a new migration
 * changes the checks with it, and so does an index that loses its half of
 * the split.
 */
const file = resolve(
	import.meta.dirname,
	"../../../../db/migrations/0036_actor_kinds.sql",
);
const sql = readFileSync(file, "utf8")
	.split("\n")
	.filter((line) => !line.trimStart().startsWith("--"))
	.join("\n");

/** Every `create index` of the file: its name, key columns and condition. */
const made = [
	...sql.matchAll(
		/create index (\w+)\s+on (\w+) \(([^)]*)\)(?:\s*include\s*\([^)]*\))?(?:\s*where ([^;]*))?;/g,
	),
].map((match) => ({
	name: match[1] as string,
	table: match[2] as string,
	keys: (match[3] as string).split(",").map((key) => key.trim()),
	where: (match[4] ?? "").replace(/\s+/g, " ").trim(),
}));

describe("migration 0036", () => {
	it("checks the kinds of the one list, on both tables", () => {
		const checks = [...sql.matchAll(/check \(kind in \(([^)]*)\)\)/g)].map(
			(match) =>
				(match[1] as string)
					.split(",")
					.map((value) => value.trim().replace(/^'|'$/g, "")),
		);
		expect(checks).toHaveLength(2);
		for (const kinds of checks) expect(kinds).toEqual([...ACTOR_KINDS]);
	});

	it("splits each index it makes: people with no kind among the columns, and a twin with the kind after the site", () => {
		const people = made.filter((index) => !index.name.endsWith("_other"));
		const twins = made.filter((index) => index.name.endsWith("_other"));
		expect(people.map((index) => index.name).sort()).toEqual([
			"events_site_name_time",
			"events_site_path_visitor",
			"events_site_time_cover",
			"events_site_time_no_session",
			"sessions_site_exit_page",
			"sessions_site_landing_page",
			"sessions_site_started_cover",
		]);
		for (const index of people) {
			expect(index.where, index.name).toMatch(/(^|and )kind = 'person'$/);
			expect(index.keys, index.name).not.toContain("kind");
			const twin = twins.find((one) => one.name === `${index.name}_other`);
			expect(twin, index.name).toBeDefined();
			if (twin === undefined) continue;
			expect(twin.table).toBe(index.table);
			// The same columns with the kind after the site.
			expect(twin.keys).toEqual([
				"site_id",
				"kind",
				...index.keys.filter((key) => key !== "site_id"),
			]);
			expect(twin.where, twin.name).toBe(
				index.where.replace("kind = 'person'", "kind <> 'person'"),
			);
		}
		expect(twins).toHaveLength(people.length);
	});
});
