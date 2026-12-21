// The Overview asks the API only for the numbers it will answer, and keeps its
// own copy of the API's table of allowed pairs to know which. The dashboard
// may not import the server's code, so this test, which lives at the root and
// belongs to neither, holds the two copies together. It also holds the lists
// and caps of the page's address to the API's.
import { describe, expect, it } from "vitest";
import { askable } from "../apps/dashboard/lib/metric-rules.ts";
import {
	FILTER_DIMENSIONS,
	FILTER_OPERATORS,
	MAX_FILTERS,
	MAX_RANGE_DAYS,
	MAX_ROWS,
	MAX_VALUE_LENGTH,
	OVERVIEW_METRICS,
	PAGE_SIZE,
	PAGE_TABS,
	RANGES,
	SOURCE_TABS,
} from "../apps/dashboard/lib/query-state.ts";
import {
	MODES,
	REVENUE_FILTER_DIMENSIONS,
	REVENUE_TABS,
	TOUCHES,
} from "../apps/dashboard/lib/revenue-view.ts";
import {
	TOUCHES as API_TOUCHES,
	DIMENSIONS,
	isAllowedPair,
	isAvailable,
	LIMITS,
	METRICS,
	MONEY_MODES,
	OPERATORS,
	RANGE_PRESETS,
	REVENUE_DIMENSIONS,
} from "../apps/server/src/query/definitions.ts";

describe("the Overview and the query API agree", () => {
	it("on the presets, the caps and the names", () => {
		expect(RANGES.map((range) => range.value)).toEqual([...RANGE_PRESETS]);
		expect(MAX_RANGE_DAYS).toBe(LIMITS.maxRangeDays);
		expect(MAX_FILTERS).toBe(LIMITS.maxFilters);
		expect(MAX_VALUE_LENGTH).toBe(LIMITS.maxFilterValueLength);
		expect(MAX_ROWS).toBe(LIMITS.maxBreakdownRows);
		expect(PAGE_SIZE).toBeLessThanOrEqual(LIMITS.maxPageSize);
		for (const metric of OVERVIEW_METRICS) expect(METRICS).toContain(metric);
		for (const operator of FILTER_OPERATORS)
			expect(OPERATORS).toContain(operator);
		for (const dimension of FILTER_DIMENSIONS) {
			expect(DIMENSIONS).toContain(dimension);
			expect(isAvailable(dimension), dimension).toBe(true);
		}
		for (const tab of [...SOURCE_TABS, ...PAGE_TABS]) {
			expect(isAvailable(tab.dimension), tab.dimension).toBe(true);
		}
	});

	it("on which metric goes with which filter", () => {
		for (const metric of OVERVIEW_METRICS) {
			for (const dimension of FILTER_DIMENSIONS) {
				expect(
					askable(metric, [{ dimension, operator: "eq", value: "x" }]).ok,
					`${metric} with ${dimension}`,
				).toBe(isAllowedPair(metric, dimension));
			}
		}
	});

	it("on the metric every card of the page is counted by, which every dimension takes", () => {
		for (const tab of [...SOURCE_TABS, ...PAGE_TABS]) {
			expect(isAllowedPair("visitors", tab.dimension), tab.dimension).toBe(
				true,
			);
		}
	});
});

describe("the Revenue page and the revenue routes agree (#70)", () => {
	it("on the touches, the modes and the dimensions", () => {
		expect(TOUCHES.map((t) => t.value)).toEqual([...API_TOUCHES]);
		expect(MODES.map((m) => m.value)).toEqual([...MONEY_MODES]);
		expect(REVENUE_TABS.map((t) => t.dimension)).toEqual([
			...REVENUE_DIMENSIONS,
		]);
		expect([...REVENUE_FILTER_DIMENSIONS]).toEqual([...REVENUE_DIMENSIONS]);
	});
});
