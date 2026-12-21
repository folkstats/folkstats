import { describe, expect, it } from "vitest";
import { withFilter, withoutFilter, withRange } from "@/lib/query-state";
import {
	OFFSET_KEY,
	parseMode,
	parseRevenueOffset,
	parseRevenueTab,
	parseRevenueView,
	parseTouch,
	withMode,
	withRevenueOffset,
	withRevenueTab,
	withTouch,
} from "@/lib/revenue-view";

const q = (text: string) => new URLSearchParams(text);

describe("the view of the Revenue page", () => {
	it("reads the touch, the mode and the label from fixed lists, or the defaults", () => {
		expect(parseTouch("last")).toBe("last");
		expect(parseMode("test")).toBe("test");
		expect(parseRevenueTab("campaign").dimension).toBe("utm_campaign");
		expect(parseRevenueTab("landing").dimension).toBe("landing_page");
		for (const other of [null, undefined, "", "LAST", "both", "<b>"]) {
			expect(parseTouch(other)).toBe("first");
			expect(parseMode(other)).toBe("live");
			expect(parseRevenueTab(other).value).toBe("channel");
		}
		// The API's name of a dimension is not a value of the address.
		expect(parseRevenueTab("utm_campaign").value).toBe("channel");
	});

	it("keeps an offset that is a whole page within the API's reach, and drops any other", () => {
		expect(parseRevenueOffset(q(`${OFFSET_KEY}=20`))).toBe(20);
		expect(parseRevenueOffset(q(`${OFFSET_KEY}=990`))).toBe(990);
		for (const bad of ["5", "-10", "1000", "x", "", "00010e1"])
			expect(parseRevenueOffset(q(`${OFFSET_KEY}=${bad}`)), bad).toBe(0);
	});

	it("sends only the filters the revenue routes take, and names the others", () => {
		const view = parseRevenueView(
			q(
				"filter=channel%3Aeq%3Asearch&filter=page_path%3Aeq%3A%2Fpricing&filter=utm_campaign%3Acontains%3Aspring&filter=event_name%3Aeq%3Asignup",
			),
		);
		expect(view.filters.map((f) => f.dimension)).toEqual([
			"channel",
			"utm_campaign",
		]);
		expect(view.leftOut.map((f) => f.dimension)).toEqual([
			"page_path",
			"event_name",
		]);
	});

	it("sets a switch by a copy that keeps the rest, drops the default and starts the table again", () => {
		const params = q(
			`from=2026-11-10&to=2026-11-23&filter=channel%3Aeq%3Asearch&by=source&${OFFSET_KEY}=20`,
		);
		const last = withTouch(params, "last");
		expect(last.get("touch")).toBe("last");
		expect(last.get(OFFSET_KEY)).toBeNull();
		expect(last.get("by")).toBe("source");
		expect(last.getAll("filter")).toEqual(["channel:eq:search"]);
		expect(withTouch(last, "first").get("touch")).toBeNull();
		const test = withMode(params, "test");
		expect(test.get("mode")).toBe("test");
		expect(test.get(OFFSET_KEY)).toBeNull();
		expect(withMode(test, "live").get("mode")).toBeNull();
		expect(withRevenueTab(params, "landing").get("by")).toBe("landing");
		expect(withRevenueTab(params, "channel").get("by")).toBeNull();
		expect(withRevenueTab(params, "landing").get(OFFSET_KEY)).toBeNull();
		// The address it came from is not changed.
		expect(params.get(OFFSET_KEY)).toBe("20");
	});

	it("pages by a copy that keeps the rest", () => {
		const params = q("by=source&touch=last&mode=test");
		const next = withRevenueOffset(params, 10);
		expect(next.get(OFFSET_KEY)).toBe("10");
		expect(next.get("touch")).toBe("last");
		expect(withRevenueOffset(next, 0).get(OFFSET_KEY)).toBeNull();
	});

	it("goes back to the first page of the table when the range or the filters change", () => {
		const params = q(`by=source&${OFFSET_KEY}=20&filter=channel%3Aeq%3Asearch`);
		expect(withRange(params, "30d").get(OFFSET_KEY)).toBeNull();
		expect(withoutFilter(params, 0).get(OFFSET_KEY)).toBeNull();
		expect(
			withFilter(params, {
				dimension: "source",
				operator: "eq",
				value: "Google",
			}).get(OFFSET_KEY),
		).toBeNull();
	});

	it("carries the cursor of the list of recent money as text, and drops it when its question changes (#310)", () => {
		const params = q("touch=last&after=abc.def&by=source");
		expect(parseRevenueView(params).after).toBe("abc.def");
		expect(parseRevenueView(q("after=")).after).toBeNull();
		expect(parseRevenueView(q(`after=${"x".repeat(2049)}`)).after).toBeNull();
		// The touch, the mode, the range and the filters are the list's question.
		expect(withTouch(params, "first").get("after")).toBeNull();
		expect(withMode(params, "test").get("after")).toBeNull();
		expect(withRange(params, "30d").get("after")).toBeNull();
		expect(
			withoutFilter(q("after=a&filter=channel%3Aeq%3Asearch"), 0).get("after"),
		).toBeNull();
		// The table's label and place are not, so the list keeps its page.
		expect(withRevenueTab(params, "channel").get("after")).toBe("abc.def");
		expect(withRevenueOffset(params, 10).get("after")).toBe("abc.def");
	});
});
