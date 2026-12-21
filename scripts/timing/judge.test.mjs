import { describe, expect, it } from "vitest";
import { judge } from "./judge.mjs";

const mark = {
	runs: { warm_up: 3, counted: 3 },
	cold_limit_ms: 10000,
	lines: [
		{ name: "totals", kind: "single", limit_ms: 1000 },
		{ name: "overview_load", kind: "group", limit_ms: 2000 },
	],
	recorded: ["totals_7d"],
};

const ok = (ms) => ({ ms, status: 200 });
const runs = (...list) => list.map((x) => (typeof x === "number" ? ok(x) : x));
const good = () => ({
	warm: {
		totals: runs(100, 200, 300),
		overview_load: runs(900, 1000, 1999),
	},
	cold: { totals: ok(4000), overview_load: ok(9000) },
});
const verdictOf = (report, name) =>
	report.lines.find((line) => line.name === name);

describe("judge", () => {
	it("passes when every counted run is under its limit", () => {
		const report = judge(mark, good());
		expect(report.overall).toBe("pass");
		expect(verdictOf(report, "totals")).toMatchObject({
			verdict: "pass",
			slowest_ms: 300,
			median_ms: 200,
		});
	});

	it("is a miss when one run is over the limit, and says which line", () => {
		const results = good();
		results.warm.totals = runs(100, 1500, 300);
		const report = judge(mark, results);
		expect(report.overall).toBe("miss");
		expect(verdictOf(report, "totals").verdict).toBe("miss");
		expect(verdictOf(report, "overview_load").verdict).toBe("pass");
	});

	it("is a miss when a run is exactly on the limit", () => {
		const results = good();
		results.warm.totals = runs(100, 1000, 300);
		expect(verdictOf(judge(mark, results), "totals").verdict).toBe("miss");
	});

	it("uses the group's own limit", () => {
		const results = good();
		results.warm.overview_load = runs(900, 2000, 100);
		expect(verdictOf(judge(mark, results), "overview_load").verdict).toBe(
			"miss",
		);
	});

	it.each([
		[503, "busy"],
		[504, "query_timeout"],
		[500, "an error"],
		[404, "a missing site"],
	])("is a miss when a fast run answered %i (%s)", (status) => {
		const results = good();
		results.warm.totals = runs(100, { ms: 5, status }, 300);
		const line = verdictOf(judge(mark, results), "totals");
		expect(line.verdict).toBe("miss");
		expect(line.reasons.join(" ")).toContain(String(status));
	});

	it("is a miss when a line of the mark has no result", () => {
		const results = good();
		delete results.warm.totals;
		const line = verdictOf(judge(mark, results), "totals");
		expect(line.verdict).toBe("miss");
		expect(line.reasons.join(" ")).toContain("no result");
	});

	it("is a miss when fewer counted runs were made than the mark asks", () => {
		const results = good();
		results.warm.totals = runs(100, 200);
		expect(verdictOf(judge(mark, results), "totals").verdict).toBe("miss");
	});

	it("is an error when a result has no line in the mark", () => {
		const results = good();
		results.warm.surprise = runs(1, 2, 3);
		expect(() => judge(mark, results)).toThrow(/surprise/);
	});

	it("takes a result of a recorded-only request and leaves it out of the verdict", () => {
		const results = good();
		results.warm.totals_7d = runs(5000, 6000, 7000);
		const report = judge(mark, results);
		expect(report.overall).toBe("pass");
		expect(verdictOf(report, "totals_7d")).toBeUndefined();
	});

	it("misses when a cold run answered query_timeout", () => {
		const results = good();
		results.cold.totals = { ms: 10001, status: 504 };
		const report = judge(mark, results);
		expect(report.overall).toBe("miss");
		expect(report.cold.find((c) => c.name === "totals").verdict).toBe("miss");
	});

	it("misses when a cold result is missing", () => {
		const results = good();
		delete results.cold.overview_load;
		expect(judge(mark, results).overall).toBe("miss");
	});

	it("accepts a slow cold run that still answered", () => {
		const results = good();
		results.cold.totals = { ms: 9500, status: 200 };
		expect(judge(mark, results).overall).toBe("pass");
	});
});
