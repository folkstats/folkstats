import { describe, expect, it } from "vitest";
import {
	shellParams,
	withFilter,
	withoutFilter,
	withRange,
} from "@/lib/query-state";
import {
	ACTOR_FILTER_DIMENSIONS,
	DEFAULT_SORT,
	MAX_CURSOR_LENGTH,
	parseAfter,
	parseSort,
	parseVisitorsView,
	withAfter,
	withoutAfter,
	withSort,
} from "@/lib/visitors-view";

const q = (text: string) => new URLSearchParams(text);
// A cursor as the API makes one. The page never reads what it holds.
const CURSOR = "eyJ4IjoxfQ.c2lnbmF0dXJl";

describe("the sort", () => {
	it("is one of the API's two, or last seen", () => {
		expect(parseSort("sessions")).toBe("sessions");
		expect(parseSort("last_seen")).toBe("last_seen");
		expect(DEFAULT_SORT).toBe("last_seen");
		for (const other of [null, undefined, "", "SESSIONS", "first_seen", "x"])
			expect(parseSort(other)).toBe("last_seen");
	});

	it("is set by a copy that keeps the rest and starts the list again", () => {
		const params = q(
			`from=2026-11-10&to=2026-11-23&filter=channel%3Aeq%3Asearch&after=${CURSOR}`,
		);
		const next = withSort(params, "sessions");
		expect(next.get("sort")).toBe("sessions");
		expect(next.get("after")).toBeNull();
		expect(next.get("from")).toBe("2026-11-10");
		expect(next.getAll("filter")).toEqual(["channel:eq:search"]);
		// The address it came from is not changed.
		expect(params.get("after")).toBe(CURSOR);
	});
});

describe("the cursor", () => {
	it("is carried as the text the API gave, and never read", () => {
		expect(parseAfter(q(`after=${CURSOR}`))).toBe(CURSOR);
		// Whatever it holds, it is text to hand back.
		const odd = '<script>alert(1)</script>"&x';
		expect(parseAfter(withAfter(q(""), odd))).toBe(odd);
		expect(parseAfter(q(""))).toBeNull();
		expect(parseAfter(q("after="))).toBeNull();
	});

	it("is dropped when it is longer than the API reads", () => {
		const long = "a".repeat(MAX_CURSOR_LENGTH + 1);
		expect(parseAfter(q(`after=${long}`))).toBeNull();
		const most = "a".repeat(MAX_CURSOR_LENGTH);
		expect(parseAfter(q(`after=${most}`))).toBe(most);
	});

	it("goes forward to the next page and back to the first, and nowhere else", () => {
		const params = q("sort=sessions&range=30d");
		const second = withAfter(params, CURSOR);
		expect(second.get("after")).toBe(CURSOR);
		expect(second.get("sort")).toBe("sessions");
		const back = withoutAfter(second);
		expect(back.toString()).toBe(params.toString());
	});

	it("is dropped by every change of the range and the filters, which a cursor is bound to", () => {
		const params = q(`filter=channel%3Aeq%3Asearch&after=${CURSOR}`);
		expect(withRange(params, "30d").get("after")).toBeNull();
		expect(withoutFilter(params, 0).get("after")).toBeNull();
		expect(
			withFilter(params, {
				dimension: "source",
				operator: "eq",
				value: "news",
			}).get("after"),
		).toBeNull();
	});
});

describe("the whole view", () => {
	it("is read from an address, with every default for a bare one", () => {
		expect(parseVisitorsView(q(""))).toEqual({
			range: { kind: "preset", preset: "7d" },
			filters: [],
			leftOut: [],
			sort: "last_seen",
			after: null,
		});
	});

	it("asks with the filters the list takes, and names the others", () => {
		const view = parseVisitorsView(
			q(
				[
					"filter=channel%3Aeq%3Asearch",
					"filter=page_path%3Aeq%3A%2Fpricing",
					"filter=utm_campaign%3Acontains%3Aspring",
					"filter=event_name%3Aeq%3Asignup",
					"filter=exit_page%3Aeq%3A%2F",
					"sort=sessions",
					`after=${CURSOR}`,
					"from=2026-11-10",
					"to=2026-11-23",
				].join("&"),
			),
		);
		expect(view.filters.map((f) => f.dimension)).toEqual([
			"channel",
			"utm_campaign",
		]);
		expect(view.leftOut.map((f) => f.dimension)).toEqual([
			"page_path",
			"event_name",
			"exit_page",
		]);
		expect(view.sort).toBe("sessions");
		expect(view.after).toBe(CURSOR);
		expect(view.range).toEqual({
			kind: "dates",
			from: "2026-11-10",
			to: "2026-11-23",
		});
	});

	it("lists exactly the dimensions the API's actors list takes", () => {
		expect([...ACTOR_FILTER_DIMENSIONS].sort()).toEqual(
			[
				"channel",
				"country",
				"device",
				"os",
				"browser",
				"landing_page",
				"referrer_host",
				"source",
				"utm_campaign",
				"utm_content",
				"utm_medium",
				"utm_source",
				"utm_term",
			].sort(),
		);
	});
});

describe("the shell's part of an address", () => {
	it("keeps the range and the filters, and drops what belongs to one page", () => {
		const params = q(
			[
				"from=2026-11-10",
				"to=2026-11-23",
				"range=30d",
				"filter=channel%3Aeq%3Asearch",
				"filter=source%3Aeq%3A%3Cscript%3E",
				"metric=pageviews",
				"sources=campaign",
				"sources_offset=10",
				"sort=sessions",
				`after=${CURSOR}`,
			].join("&"),
		);
		const kept = shellParams(params);
		expect([...kept.keys()]).toEqual([
			"from",
			"to",
			"range",
			"filter",
			"filter",
		]);
		expect(kept.getAll("filter")).toEqual([
			"channel:eq:search",
			"source:eq:<script>",
		]);
		expect(shellParams(q("")).toString()).toBe("");
	});
});
