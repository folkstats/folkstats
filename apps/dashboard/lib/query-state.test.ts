import { describe, expect, it } from "vitest";
import {
	DEFAULT_METRIC,
	DEFAULT_RANGE,
	exceedsFilterLimit,
	hrefWith,
	kindFilter,
	MAX_FILTERS,
	MAX_VALUE_LENGTH,
	PAGE_SIZE,
	paramsOf,
	parseFilters,
	parseMetric,
	parseOffset,
	parseRange,
	parseRangeChoice,
	parseTab,
	parseView,
	RANGES,
	SOURCE_TABS,
	selectedKinds,
	shellParams,
	withFilter,
	withKinds,
	withMetric,
	withOffset,
	withoutFilter,
	withRange,
	withTab,
} from "./query-state";

const q = (text: string) => new URLSearchParams(text);

describe("the range", () => {
	it("is one of the API's presets, or the default", () => {
		expect(RANGES.map((range) => range.value)).toEqual([
			"today",
			"yesterday",
			"7d",
			"30d",
			"90d",
		]);
		expect(parseRange("30d")).toBe("30d");
		expect(parseRange("yesterday")).toBe("yesterday");
		expect(parseRange("24h")).toBe(DEFAULT_RANGE);
		expect(parseRange("<script>")).toBe(DEFAULT_RANGE);
		expect(parseRange(null)).toBe(DEFAULT_RANGE);
	});

	it("is two dates when both are real days in order and within a year", () => {
		expect(parseRangeChoice(q("from=2026-11-10&to=2026-11-23"))).toEqual({
			kind: "dates",
			from: "2026-11-10",
			to: "2026-11-23",
		});
		expect(parseRangeChoice(q("from=2026-11-10&to=2026-11-10"))).toEqual({
			kind: "dates",
			from: "2026-11-10",
			to: "2026-11-10",
		});
		// 366 days is the API's longest range.
		expect(parseRangeChoice(q("from=2026-01-01&to=2026-12-31")).kind).toBe(
			"dates",
		);
	});

	it("falls back to the preset for dates that do not fit, and never errors", () => {
		for (const text of [
			"from=2026-11-10",
			"to=2026-11-10",
			"from=2026-11-23&to=2026-11-10",
			"from=2026-02-30&to=2026-03-01",
			"from=2026-13-01&to=2026-13-02",
			"from=2026-1-1&to=2026-1-2",
			"from=%3Cscript%3E&to=2026-11-10",
			"from=2025-01-01&to=2026-12-31",
			"from=&to=",
		]) {
			expect(parseRangeChoice(q(text)), text).toEqual({
				kind: "preset",
				preset: DEFAULT_RANGE,
			});
		}
		expect(parseRangeChoice(q("range=90d&from=nope&to=nope"))).toEqual({
			kind: "preset",
			preset: "90d",
		});
	});

	it("replaces the range, drops two dates and the rows' pages, and keeps the rest", () => {
		const next = withRange(
			q(
				"from=2026-11-10&to=2026-11-23&filter=a&sources_offset=10&metric=pageviews",
			),
			"90d",
		);
		expect(next.toString()).toBe("filter=a&metric=pageviews&range=90d");
	});
});

describe("the metric and the tabs", () => {
	it("are one of a fixed list, or the first", () => {
		expect(parseMetric("bounce_rate")).toBe("bounce_rate");
		expect(parseMetric("events")).toBe(DEFAULT_METRIC);
		expect(parseMetric("__proto__")).toBe(DEFAULT_METRIC);
		expect(parseTab(SOURCE_TABS, "campaign").dimension).toBe("utm_campaign");
		expect(parseTab(SOURCE_TABS, "device").value).toBe("channel");
		expect(parseTab(SOURCE_TABS, null).value).toBe("channel");
	});

	it("are set by a copy, and a tab starts its card again at the first row", () => {
		expect(withMetric(q("range=7d"), "sessions").toString()).toBe(
			"range=7d&metric=sessions",
		);
		expect(
			withTab(
				q("sources_offset=20&pages_offset=10"),
				"sources",
				"source",
			).toString(),
		).toBe("pages_offset=10&sources=source");
	});
});

describe("the rows a card shows", () => {
	it("start at a whole page within the API's reach, or at the first", () => {
		expect(parseOffset(q("sources_offset=20"), "sources")).toBe(20);
		expect(parseOffset(q("sources_offset=990"), "sources")).toBe(990);
		for (const text of [
			"sources_offset=5",
			"sources_offset=-10",
			"sources_offset=1000",
			"sources_offset=2000",
			"sources_offset=abc",
			"sources_offset=1e1",
			"sources_offset=",
		]) {
			expect(parseOffset(q(text), "sources"), text).toBe(0);
		}
		expect(parseOffset(q("sources_offset=10"), "pages")).toBe(0);
		expect(PAGE_SIZE).toBe(10);
	});

	it("are moved by a copy", () => {
		expect(withOffset(q("a=b"), "pages", 20).toString()).toBe(
			"a=b&pages_offset=20",
		);
		expect(withOffset(q("pages_offset=20"), "pages", 0).toString()).toBe("");
	});
});

describe("the filters", () => {
	it("read dimension, operator and value, and drop what is not a filter", () => {
		const params = new URLSearchParams([
			["filter", "source:eq:news letter"],
			["filter", "no-colon"],
			["filter", "source:nope"],
			["filter", ":eq:nokey"],
			["filter", "Bad Key:eq:x"],
			["filter", "city:eq:London"],
			["filter", "event_property:eq:x"],
			["filter", "source:like:x"],
			["filter", "page_path:contains:/a:b"],
			["filter", "channel:eq:"],
			["filter", "channel:neq:search"],
		]);
		expect(parseFilters(params)).toEqual([
			{ dimension: "source", operator: "eq", value: "news letter" },
			{ dimension: "page_path", operator: "contains", value: "/a:b" },
			{ dimension: "channel", operator: "neq", value: "search" },
		]);
	});

	it("carries a hostile value as text and never reads it as anything", () => {
		for (const value of [
			"<script>alert(1)</script>",
			"javascript:alert(1)",
			"=1+1",
			"'; drop table events; --",
			"%00",
			"‮evil",
			"a&filter=b:eq:c",
		]) {
			const filters = parseFilters(
				q(`filter=${encodeURIComponent(`source:eq:${value}`)}`),
			);
			expect(filters, value).toEqual([
				{
					dimension: "source",
					operator: "eq",
					value: decodeURIComponent(encodeURIComponent(value)),
				},
			]);
		}
	});

	it("counts distinct valid filters and reserves the traffic slot only when used", () => {
		const q = new URLSearchParams();
		for (let i = 0; i < 9; i++) q.append("filter", `source:neq:${i}`);
		q.append("filter", "source:neq:0");
		q.append("filter", "bad");
		expect(exceedsFilterLimit(q, true)).toBe(false);
		q.append("filter", "device:eq:mobile");
		expect(exceedsFilterLimit(q, true)).toBe(true);
		expect(exceedsFilterLimit(q, false)).toBe(false);
		q.append("filter", "channel:eq:search");
		expect(exceedsFilterLimit(q, false)).toBe(true);
	});
	it("keeps the API's caps before any request is made", () => {
		const many = new URLSearchParams(
			Array.from({ length: 14 }, (_, i) => ["filter", `source:eq:${i}`]),
		);
		expect(parseFilters(many)).toHaveLength(MAX_FILTERS);
		expect(MAX_FILTERS).toBe(10);
		// A path can be 512 characters, and a value that is longer is dropped
		// and never cut, because a cut value asks another question.
		const longest = "/".padEnd(MAX_VALUE_LENGTH, "x");
		expect(MAX_VALUE_LENGTH).toBe(512);
		expect(
			parseFilters(q(`filter=page_path:eq:${longest}`))[0]?.value,
		).toHaveLength(512);
		expect(parseFilters(q(`filter=page_path:eq:${longest}x`))).toEqual([]);
		// A NUL is refused by the API.
		expect(parseFilters(q("filter=source:eq:a%00b"))).toEqual([]);
	});

	it("read a repeat once", () => {
		expect(
			parseFilters(q("filter=source:eq:a&filter=source:eq:a")),
		).toHaveLength(1);
	});

	it("add one by a copy, once, and never past the cap", () => {
		const one = {
			dimension: "channel",
			operator: "eq",
			value: "search",
		} as const;
		const base = q("range=7d&sources_offset=10");
		const added = withFilter(base, one);
		expect(added.toString()).toBe("range=7d&filter=channel%3Aeq%3Asearch");
		expect(withFilter(added, one).toString()).toBe(added.toString());
		let full = q("");
		for (let i = 0; i < 12; i++)
			full = withFilter(full, {
				dimension: "source",
				operator: "eq",
				value: `v${i}`,
			});
		expect(parseFilters(full)).toHaveLength(MAX_FILTERS);
		expect(
			withFilter(q(""), {
				dimension: "source",
				operator: "eq",
				value: "x".repeat(513),
			}).toString(),
		).toBe("");
	});

	it("remove one by its place and keep everything else", () => {
		const params = q(
			"range=7d&filter=source:eq:a&filter=junk&filter=channel:eq:b&x=y&sources_offset=10",
		);
		expect(withoutFilter(params, 0).toString()).toBe(
			"range=7d&filter=junk&filter=channel%3Aeq%3Ab&x=y",
		);
		expect(withoutFilter(params, 1).toString()).toBe(
			"range=7d&filter=source%3Aeq%3Aa&filter=junk&x=y",
		);
		expect(withoutFilter(params, 5).toString()).toBe(params.toString());
	});
});

describe("the whole view", () => {
	it("defaults to the founder comparison on native reports and respects explicit settings", () => {
		expect(parseView(q("compare=1")).compare).toBe(true);
		expect(parseView(q("history=combined")).compare).toBe(false);
		for (const old of ["pulse", "founder", "detail"]) {
			expect(parseView(q(`view=${old}&metric=bounce_rate`))).toEqual(
				parseView(q("metric=bounce_rate")),
			);
		}
		for (const value of ["", "false", "0", "yes", "2"]) {
			expect(parseView(q(`compare=${value}`)).compare).toBe(false);
		}
	});
	it("is read from an address, with every default for a bare one", () => {
		expect(parseView(q(""))).toEqual({
			compare: true,
			range: { kind: "preset", preset: "7d" },
			metric: "visitors",
			sourceTab: SOURCE_TABS[0],
			pageTab: { value: "top", label: "Top", dimension: "page_path" },
			sourcesOffset: 0,
			pagesOffset: 0,
			filters: [],
		});
		const view = parseView(
			q(
				"from=2026-11-10&to=2026-11-23&metric=bounce_rate&sources=source&pages=exit&pages_offset=30&filter=channel:eq:search&unknown=1",
			),
		);
		expect(view.range).toEqual({
			kind: "dates",
			from: "2026-11-10",
			to: "2026-11-23",
		});
		expect(view.metric).toBe("bounce_rate");
		expect(view.sourceTab.dimension).toBe("source");
		expect(view.pageTab.dimension).toBe("exit_page");
		expect(view.pagesOffset).toBe(30);
		expect(view.filters).toHaveLength(1);
	});

	it("reads a Next.js query, with a repeated key as a list", () => {
		const params = paramsOf({
			filter: ["a:eq:b", "c:eq:d"],
			range: "30d",
			x: undefined,
		});
		expect(params.getAll("filter")).toEqual(["a:eq:b", "c:eq:d"]);
		expect(params.get("range")).toBe("30d");
		expect(params.has("x")).toBe(false);
	});
});

describe("hrefWith", () => {
	it("adds a query only when there is one", () => {
		expect(hrefWith("/s/a", new URLSearchParams())).toBe("/s/a");
		expect(hrefWith("/s/a", new URLSearchParams("range=7d"))).toBe(
			"/s/a?range=7d",
		);
	});
});

it("uses the site's kinds until a valid selection replaces them and resets paging", () => {
	const params = new URLSearchParams(
		"range=7d&after=cursor&sources_offset=10&pages_offset=10&revenue_offset=10",
	);
	expect(selectedKinds(params, ["agent", "person"])).toEqual([
		"person",
		"agent",
	]);
	expect(selectedKinds(params)).toEqual(["person"]);
	const next = withKinds(params, ["bot", "crawler"]);
	expect(next.toString()).toBe("range=7d&kinds=bot%2Ccrawler");
	expect(kindFilter(selectedKinds(shellParams(next)))).toEqual([
		{ dimension: "kind", operator: "in", values: ["bot", "crawler"] },
	]);
	for (const invalid of ["bot,unknown", "bot,bot", "", "agent&kinds=bot"])
		expect(
			selectedKinds(new URLSearchParams("kinds=" + invalid), ["agent"]),
		).toEqual(["agent"]);
});

it("returns to the first group when dates, chips or kinds change", () => {
	const params = q(
		"funnel=signup&by=source&funnel_offset=4&filter=source:eq:Example",
	);
	for (const changed of [
		withRange(params, "30d"),
		withKinds(params, ["bot"]),
		withoutFilter(params, 0),
	]) {
		expect(changed.has("funnel_offset")).toBe(false);
		expect(changed.get("funnel")).toBe("signup");
		expect(changed.get("by")).toBe("source");
	}
});
it("keeps context through report navigation and removes one filter at a time (#529)", () => {
	const original = q(
		"from=2026-10-01&to=2026-10-03&compare=1&filter=channel:eq:search&filter=device:eq:mobile&filter=country:eq:unknown&filter=browser:eq:Chrome&filter=os:eq:Android&after=stale",
	);
	const next = shellParams(original);
	expect(parseFilters(next).map((f) => f.dimension)).toEqual([
		"channel",
		"device",
		"country",
		"browser",
		"os",
	]);
	const without = withoutFilter(next, 1);
	expect(without.getAll("filter")).toEqual([
		"channel:eq:search",
		"country:eq:unknown",
		"browser:eq:Chrome",
		"os:eq:Android",
	]);
	expect(without.get("compare")).toBe("1");
	expect(without.has("after")).toBe(false);
});
