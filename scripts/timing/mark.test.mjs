import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The mark of the timing run is the text of issue #52, confirmed on
// 2026-12-07 before any run, and issue #158 runs against it unchanged. The
// numbers are written out here a second time, from the issues, so that an
// edit of mark.json that moves one fails a test and has to be argued in an
// issue first. Names that are recorded and not judged are free to grow.
const mark = JSON.parse(
	readFileSync(new URL("./mark.json", import.meta.url), "utf8"),
);

describe("the numbers of the mark", () => {
	it("judges the eleven lines of the issue, each at the limit of the issue", () => {
		expect(mark.lines).toEqual([
			{ name: "totals", kind: "single", limit_ms: 1000 },
			{ name: "timeseries", kind: "single", limit_ms: 1000 },
			{ name: "breakdown_channel", kind: "single", limit_ms: 1000 },
			{ name: "breakdown_source", kind: "single", limit_ms: 1000 },
			{ name: "breakdown_utm_campaign", kind: "single", limit_ms: 1000 },
			{ name: "breakdown_page_path", kind: "single", limit_ms: 1000 },
			{ name: "breakdown_landing_page", kind: "single", limit_ms: 1000 },
			{ name: "breakdown_exit_page", kind: "single", limit_ms: 1000 },
			{ name: "live", kind: "single", limit_ms: 1000 },
			{ name: "overview_load", kind: "group", limit_ms: 2000 },
			{ name: "sites_summary", kind: "single", limit_ms: 1000 },
		]);
	});

	it("counts ten runs after three that are not counted, and gives a cold run ten seconds", () => {
		expect(mark.runs).toEqual({ warm_up: 3, counted: 10 });
		expect(mark.cold_limit_ms).toBe(10000);
	});

	it("seeds five million events over ninety days", () => {
		expect(mark.data.events).toBe(5000000);
		expect(mark.data.days).toBe(90);
		expect(mark.data.seed).toBe("m0-timing");
	});

	it("holds the three containers to 2 GB and 2 cores together", () => {
		expect(mark.limits).toEqual({
			postgres: { memory_mb: 1024, cpus: 1 },
			server: { memory_mb: 512, cpus: 0.5 },
			dashboard: { memory_mb: 512, cpus: 0.5 },
		});
	});

	it("names the issue and the day the mark was confirmed", () => {
		expect(mark.issue).toBe(52);
		expect(mark.confirmed).toBe("2026-12-07");
	});

	it("judges no name that is only recorded", () => {
		const judged = new Set(mark.lines.map((line) => line.name));
		expect(mark.recorded.filter((name) => judged.has(name))).toEqual([]);
	});
});
