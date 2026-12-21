import { expect, it } from "vitest";
import { seedEmbedded } from "../../apps/server/src/testing/embedded-fixture.mjs";

it("loads a dated history once and reads fresh counters on each sample", () => {
	const statements = [];
	const answers = [
		"PostgreSQL 19.0",
		"",
		"13",
		'[{"page_id":"p_01"}]',
		'{"stored":0,"drops":0}',
		'{"stored":8,"drops":1}',
	];
	const { postgres, exclusiveEnd, partitions, distribution, counters } =
		seedEmbedded((statement) => {
			statements.push(statement);
			return answers.shift();
		});
	expect(postgres).toBe("PostgreSQL 19.0");
	expect(statements).toHaveLength(4);
	expect(statements[1]).toContain(`date '${exclusiveEnd}' - 366`);
	expect(statements[1]).not.toContain("__END__");
	expect(partitions).toBe(13);
	expect(distribution).toEqual([{ page_id: "p_01" }]);
	expect(counters()).toEqual({ stored: 0, drops: 0 });
	expect(counters()).toEqual({ stored: 8, drops: 1 });
	expect(statements[4]).toContain("path='/live'");
	expect(statements[5]).toBe(statements[4]);
});
