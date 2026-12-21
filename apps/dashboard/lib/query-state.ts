/**
 * What the page keeps in its address. The whole view lives in the query
 * string, so a page can be shared, reloaded and walked back with the back
 * button. Every value in it is untrusted text. A range is checked against the
 * API's fixed list or read as two calendar dates, a metric, a tab and a
 * dimension are checked against fixed lists, and a filter value is carried as
 * text and never read as anything else. A key or a value that does not fit is
 * dropped, and the page shows the default. It is never an error page.
 *
 * The lists and the caps here are the query API's (`apps/server/src/query`).
 * A test at the root of the repository fails when they differ.
 */

/** The API's presets, in the order the control shows them. */
export const RANGES = [
	{ value: "today", label: "Today", name: "Today" },
	{ value: "yesterday", label: "Yesterday", name: "Yesterday" },
	{ value: "7d", label: "7d", name: "Last 7 days" },
	{ value: "30d", label: "30d", name: "Last 30 days" },
	{ value: "90d", label: "90d", name: "Last 90 days" },
] as const;
export type Range = (typeof RANGES)[number]["value"];
export const DEFAULT_RANGE: Range = "7d";

/** The longest custom range the API reads, in days. */
export const MAX_RANGE_DAYS = 366;
/** The most filters in one request, and the longest filter value. */
export const MAX_FILTERS = 10;
export const MAX_VALUE_LENGTH = 512;
/** The rows of a card on one page. The API's cap is 100. */
export const PAGE_SIZE = 10;
/** The API reaches at most this many rows of one breakdown. */
export const MAX_ROWS = 1000;

export function parseRange(value: string | null | undefined): Range {
	return RANGES.find((range) => range.value === value)?.value ?? DEFAULT_RANGE;
}

/** The days of `YYYY-MM-DD`, or null when the text is not a real calendar date. */
function dayNumber(text: string | null | undefined): number | null {
	if (text === null || text === undefined) return null;
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
	if (!match) return null;
	const time = Date.UTC(
		Number(match[1]),
		Number(match[2]) - 1,
		Number(match[3]),
	);
	const back = new Date(time).toISOString().slice(0, 10);
	return back === text ? time / 86_400_000 : null;
}

export type RangeChoice =
	| { kind: "preset"; preset: Range }
	| { kind: "dates"; from: string; to: string };

/**
 * Two dates in the address, `from` and `to`, make a range of whole days when
 * both are real dates, the first is not after the last and the span is within
 * the API's limit. Otherwise the preset in `range`, or the default.
 */
export function parseRangeChoice(params: URLSearchParams): RangeChoice {
	const from = params.get("from");
	const to = params.get("to");
	const a = dayNumber(from);
	const b = dayNumber(to);
	if (
		from !== null &&
		to !== null &&
		a !== null &&
		b !== null &&
		a <= b &&
		b - a + 1 <= MAX_RANGE_DAYS
	) {
		return { kind: "dates", from, to };
	}
	return { kind: "preset", preset: parseRange(params.get("range")) };
}

/** A copy of the query with a preset chosen, and any two dates gone. */
export function withRange(
	params: URLSearchParams,
	range: Range,
): URLSearchParams {
	const next = new URLSearchParams(params);
	next.delete("from");
	next.delete("to");
	next.set("range", range);
	return dropOffsets(next);
}

// The chart's metric.

export const OVERVIEW_METRICS = [
	"visitors",
	"sessions",
	"pageviews",
	"bounce_rate",
	"avg_session_duration",
] as const;
export type OverviewMetric = (typeof OVERVIEW_METRICS)[number];
export const DEFAULT_METRIC: OverviewMetric = "visitors";

export const METRIC_LABELS: Record<OverviewMetric, string> = {
	visitors: "Visitors",
	sessions: "Sessions",
	pageviews: "Page views",
	bounce_rate: "Bounce rate",
	avg_session_duration: "Session duration",
};

export function parseMetric(value: string | null | undefined): OverviewMetric {
	return OVERVIEW_METRICS.find((metric) => metric === value) ?? DEFAULT_METRIC;
}

// The tab of each card.

export const SOURCE_TABS = [
	{ value: "channel", label: "Channel", dimension: "channel" },
	{ value: "source", label: "Source", dimension: "source" },
	{ value: "campaign", label: "Campaign", dimension: "utm_campaign" },
] as const;
export const PAGE_TABS = [
	{ value: "top", label: "Top", dimension: "page_path" },
	{ value: "entry", label: "Entry", dimension: "landing_page" },
	{ value: "exit", label: "Exit", dimension: "exit_page" },
] as const;
export type SourceTab = (typeof SOURCE_TABS)[number]["value"];
export type PageTab = (typeof PAGE_TABS)[number]["value"];

export type CardName = "sources" | "pages";

export function parseTab<T extends { value: string }>(
	tabs: readonly T[],
	value: string | null | undefined,
): T {
	return tabs.find((tab) => tab.value === value) ?? (tabs[0] as T);
}

/** A copy of the query with one card's tab set. Its rows start again at the first. */
export function withTab(
	params: URLSearchParams,
	card: CardName,
	tab: string,
): URLSearchParams {
	const next = new URLSearchParams(params);
	next.set(card, tab);
	next.delete(`${card}_offset`);
	return next;
}

/** A copy of the query with the chart's metric set. */
export function withMetric(
	params: URLSearchParams,
	metric: OverviewMetric | "goals" | "converted" | "net",
): URLSearchParams {
	const next = new URLSearchParams(params);
	next.set("metric", metric);
	return next;
}

// The rows a card shows. The API pages by an offset, within a cap.

/** The offset of a card, a whole number of pages within the API's reach, or 0. */
export function parseOffset(
	params: URLSearchParams,
	card: CardName | "events",
): number {
	const text = params.get(`${card}_offset`);
	if (text === null || !/^\d{1,4}$/.test(text)) return 0;
	const offset = Number(text);
	if (offset % PAGE_SIZE !== 0 || offset + PAGE_SIZE > MAX_ROWS) return 0;
	return offset;
}

export function withOffset(
	params: URLSearchParams,
	card: CardName | "events",
	offset: number,
): URLSearchParams {
	const next = new URLSearchParams(params);
	if (offset <= 0) next.delete(`${card}_offset`);
	else next.set(`${card}_offset`, String(offset));
	return next;
}

/**
 * Every place in a list goes when the question changes. The offsets of the
 * Overview's cards, the cursor of the Visitors page (#78), which the API
 * binds to the range and the filters it was made for, and the place in the
 * table of the Revenue page (#70).
 */
function dropOffsets(params: URLSearchParams): URLSearchParams {
	params.delete("sources_offset");
	params.delete("pages_offset");
	params.delete("events_offset");
	params.delete("after");
	params.delete("revenue_offset");
	params.delete("funnel_offset");
	return params;
}

// The filters.

/** The dimensions a filter may name. `event_property` needs a key and is not here. */
export const FILTER_DIMENSIONS = [
	"device",
	"browser",
	"os",
	"country",
	"channel",
	"source",
	"referrer_host",
	"utm_source",
	"utm_medium",
	"utm_campaign",
	"utm_term",
	"utm_content",
	"landing_page",
	"exit_page",
	"page_path",
	"event_name",
] as const;
export type FilterDimension = (typeof FILTER_DIMENSIONS)[number];

export const FILTER_DIMENSION_LABELS: Record<FilterDimension, string> = {
	device: "Device",
	browser: "Browser",
	os: "OS",
	country: "Country",
	channel: "Channel",
	source: "Source",
	referrer_host: "Referrer",
	utm_source: "UTM source",
	utm_medium: "UTM medium",
	utm_campaign: "Campaign",
	utm_term: "UTM term",
	utm_content: "UTM content",
	landing_page: "Entry page",
	exit_page: "Exit page",
	page_path: "Page",
	event_name: "Event",
};

/** The operators a filter in the address may use. `in` takes a list and is not offered. */
export const FILTER_OPERATORS = ["eq", "neq", "contains"] as const;
export type FilterOperator = (typeof FILTER_OPERATORS)[number];

export const OPERATOR_WORDS: Record<FilterOperator, string> = {
	eq: "is",
	neq: "is not",
	contains: "contains",
};

/** One filter. The value is text a stranger may have written. */
export type Filter = {
	dimension: FilterDimension;
	operator: FilterOperator;
	value: string;
};

/** The text of a filter in the address, `dimension:operator:value`. */
export function filterToParam(filter: Filter): string {
	return `${filter.dimension}:${filter.operator}:${filter.value}`;
}

function parseFilter(entry: string): Filter | null {
	const first = entry.indexOf(":");
	if (first < 1) return null;
	const second = entry.indexOf(":", first + 1);
	if (second < 0) return null;
	const dimension = entry.slice(0, first);
	const operator = entry.slice(first + 1, second);
	const value = entry.slice(second + 1);
	const known = FILTER_DIMENSIONS.find((name) => name === dimension);
	const op = FILTER_OPERATORS.find((name) => name === operator);
	// A value over the API's cap is dropped and never cut, because a cut value
	// asks a different question. A NUL is refused by the API, so it is dropped.
	if (
		known === undefined ||
		op === undefined ||
		value === "" ||
		value.length > MAX_VALUE_LENGTH ||
		value.includes("\u0000")
	)
		return null;
	return { dimension: known, operator: op, value };
}

/** The filters in the query. An entry that does not fit is dropped, a repeat is kept once. */
export function parseFilters(params: URLSearchParams): Filter[] {
	return readFilters(params, MAX_FILTERS);
}

/** Read one extra valid, distinct filter to detect a truncated audience. */
export function exceedsFilterLimit(
	params: URLSearchParams,
	withKind: boolean,
): boolean {
	const available = MAX_FILTERS - Number(withKind);
	return readFilters(params, available + 1).length > available;
}

function readFilters(params: URLSearchParams, limit: number): Filter[] {
	const filters: Filter[] = [];
	const seen = new Set<string>();
	for (const entry of params.getAll("filter")) {
		const filter = parseFilter(entry);
		if (filter === null) continue;
		const key = filterToParam(filter);
		if (seen.has(key)) continue;
		seen.add(key);
		filters.push(filter);
		if (filters.length === limit) break;
	}
	return filters;
}

/** A copy of the query without the n-th filter that parseFilters returns. */
export function withoutFilter(
	params: URLSearchParams,
	index: number,
): URLSearchParams {
	const wanted = parseFilters(params)[index];
	if (wanted === undefined) return new URLSearchParams(params);
	const target = filterToParam(wanted);
	// Every copy of it goes, because parseFilters reads a repeat once.
	const left = new URLSearchParams();
	for (const [name, value] of params) {
		if (name === "filter" && value === target) continue;
		left.append(name, value);
	}
	return dropOffsets(left);
}

/** A copy of the query with a filter added, or the same query when it is there or the list is full. */
export function withFilter(
	params: URLSearchParams,
	filter: Filter,
): URLSearchParams {
	const next = new URLSearchParams(params);
	const have = parseFilters(params);
	const text = filterToParam(filter);
	if (
		have.length >= MAX_FILTERS ||
		have.some((one) => filterToParam(one) === text) ||
		parseFilter(text) === null
	)
		return next;
	next.append("filter", text);
	return dropOffsets(next);
}

/** The whole view, read from an address. */
export function withHistory(
	params: URLSearchParams,
	mode: "native" | "combined" | "imported",
) {
	const next = dropOffsets(new URLSearchParams(params));
	if (mode === "native") next.delete("history");
	else next.set("history", mode);
	return next;
}
export interface View {
	compare: boolean;
	history?: "combined" | "imported";
	kinds?: Kind[];
	range: RangeChoice;
	metric: OverviewMetric;
	sourceTab: (typeof SOURCE_TABS)[number];
	pageTab: (typeof PAGE_TABS)[number];
	sourcesOffset: number;
	pagesOffset: number;
	filters: Filter[];
}

export function parseView(params: URLSearchParams): View {
	const history = params.get("history");
	const past = history === "combined" || history === "imported";
	return {
		...(past && { history }),
		// The brief compares by default. Imported data still needs an explicit
		// comparison because each period has independent coverage.
		compare: params.has("compare") ? params.get("compare") === "1" : !past,
		range: parseRangeChoice(params),
		metric: parseMetric(params.get("metric")),
		sourceTab: parseTab(
			SOURCE_TABS,
			params.get("sources") ?? (past ? "source" : null),
		),
		pageTab: parseTab(PAGE_TABS, params.get("pages")),
		sourcesOffset: parseOffset(params, "sources"),
		pagesOffset: parseOffset(params, "pages"),
		filters: parseFilters(params),
	};
}

/** The query of a Next.js page, as the URLSearchParams the rest of this module reads. */
export function paramsOf(
	search: Record<string, string | string[] | undefined>,
): URLSearchParams {
	const params = new URLSearchParams();
	for (const [name, value] of Object.entries(search)) {
		if (Array.isArray(value)) for (const one of value) params.append(name, one);
		else if (value !== undefined) params.append(name, value);
	}
	return params;
}

/** The keys of the address that belong to the shell and not to one page. */
const SHELL_KEYS = new Set([
	"range",
	"from",
	"to",
	"filter",
	"kinds",
	"compare",
]);

/**
 * The range and the filters of an address, in their order, and nothing that
 * belongs to one page. A link between the pages of a site carries them, so a
 * filter made on one page holds on the next (#78).
 */
export function shellParams(params: URLSearchParams): URLSearchParams {
	const kept = new URLSearchParams();
	for (const [name, value] of params) {
		if (SHELL_KEYS.has(name)) kept.append(name, value);
	}
	return kept;
}

/** `/path` or `/path?query`. */
export function hrefWith(pathname: string, params: URLSearchParams): string {
	const query = params.toString();
	return query === "" ? pathname : `${pathname}?${query}`;
}

export const KINDS = ["person", "agent", "bot", "crawler"] as const;
export type Kind = (typeof KINDS)[number];
export const KIND_LABELS = {
	person: "People",
	agent: "Agents",
	bot: "Bots",
	crawler: "Crawlers",
};
export function selectedKinds(
	params: URLSearchParams,
	fallback: readonly Kind[] = ["person"],
): Kind[] {
	const raw = params.getAll("kinds");
	const values = raw[0]?.split(",") ?? [];
	const selected = KINDS.filter((kind) => values.includes(kind));
	if (
		raw.length === 1 &&
		selected.length === values.length &&
		selected.length > 0
	)
		return selected;
	return KINDS.filter((kind) => fallback.includes(kind));
}
export function withKinds(params: URLSearchParams, kinds: readonly Kind[]) {
	const next = dropOffsets(new URLSearchParams(params));
	next.set("kinds", kinds.join(","));
	return next;
}
export function kindFilter(kinds: Kind[] | undefined) {
	return kinds
		? [{ dimension: "kind" as const, operator: "in" as const, values: kinds }]
		: [];
}
