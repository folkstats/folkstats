import {
	FILTER_DIMENSION_LABELS,
	type Filter,
	type FilterDimension,
	filterToParam,
	type Kind,
	MAX_ROWS,
	PAGE_SIZE,
	parseFilters,
	parseRangeChoice,
	type RangeChoice,
	selectedKinds,
	withKinds,
} from "./query-state";

/**
 * What the Revenue page (#70) keeps in its address, beside the range and the
 * filters of the shell. The touch the money is credited to, whether the page
 * shows live money or test money, the label the table splits money by and the
 * place in that table, and the page of the list of recent money (#310), the
 * API's opaque cursor in `after`, carried as text and handed back as it came,
 * as on the Visitors page. Every other value is checked against a fixed list,
 * and one that does not fit is dropped and the page shows the default. None of them
 * belongs to the shell, so a link to another page of the site leaves them
 * behind.
 */

/** Which touch of the attribution snapshot the reports read. The API's two. */
export const TOUCHES = [
	{ value: "first", label: "First touch" },
	{ value: "last", label: "Last touch" },
] as const;
export type Touch = (typeof TOUCHES)[number]["value"];
export const DEFAULT_TOUCH: Touch = "first";

/** Live money or the provider's test money. The API's two. */
export const MODES = [
	{ value: "live", label: "Live money" },
	{ value: "test", label: "Test money" },
] as const;
export type Mode = (typeof MODES)[number]["value"];
export const DEFAULT_MODE: Mode = "live";

/** The labels of a touch the table splits money by, the API's four dimensions. */
export const REVENUE_TABS = [
	{ value: "channel", label: "Channel", dimension: "channel" },
	{ value: "source", label: "Source", dimension: "source" },
	{ value: "campaign", label: "Campaign", dimension: "utm_campaign" },
	{ value: "landing", label: "Landing page", dimension: "landing_page" },
] as const;
export type RevenueTab = (typeof REVENUE_TABS)[number];

/**
 * The filters the revenue routes take, on the same four labels of the touch.
 * A filter of the shell on anything else, such as a page or an event, is left
 * out of the recovery link. Never run the broader query automatically.
 */
export const REVENUE_FILTER_DIMENSIONS: readonly FilterDimension[] = [
	"channel",
	"source",
	"utm_campaign",
	"landing_page",
];

/** The key of the table's place in the address. Every change of the question drops it. */
export const OFFSET_KEY = "revenue_offset";

export function parseTouch(value: string | null | undefined): Touch {
	return TOUCHES.find((touch) => touch.value === value)?.value ?? DEFAULT_TOUCH;
}

export function parseMode(value: string | null | undefined): Mode {
	return MODES.find((mode) => mode.value === value)?.value ?? DEFAULT_MODE;
}

export function parseRevenueTab(value: string | null | undefined): RevenueTab {
	return (
		REVENUE_TABS.find((tab) => tab.value === value) ??
		(REVENUE_TABS[0] as RevenueTab)
	);
}

/** The table's offset, a whole number of pages within the API's reach, or 0. */
export function parseRevenueOffset(params: URLSearchParams): number {
	const text = params.get(OFFSET_KEY);
	if (text === null || !/^\d{1,4}$/.test(text)) return 0;
	const offset = Number(text);
	if (offset % PAGE_SIZE !== 0 || offset + PAGE_SIZE > MAX_ROWS) return 0;
	return offset;
}

export interface RevenueView {
	range: RangeChoice;
	/** The filters the routes are asked with. */
	filters: Filter[];
	/** The filters of the shell that the routes cannot take. */
	leftOut: Filter[];
	touch: Touch;
	mode: Mode;
	tab: RevenueTab;
	offset: number;
	/** The cursor of the list of recent money, or null for its first page. */
	after: string | null;
}

/** The longest cursor the API reads. A longer one is dropped, and the list starts again. */
const MAX_CURSOR_LENGTH = 2048;

/**
 * The cursor of the list of recent money in the address, as text, or null for
 * its first page. The rule of the Visitors page's `parseAfter`, written here
 * because this module is read by a root test with no path alias.
 */
function parseAfter(params: URLSearchParams): string | null {
	const after = params.get("after");
	if (after === null || after === "" || after.length > MAX_CURSOR_LENGTH)
		return null;
	return after;
}

export function parseRevenueView(params: URLSearchParams): RevenueView {
	const all = parseFilters(params);
	return {
		range: parseRangeChoice(params),
		filters: all.filter((f) => REVENUE_FILTER_DIMENSIONS.includes(f.dimension)),
		leftOut: all.filter(
			(f) => !REVENUE_FILTER_DIMENSIONS.includes(f.dimension),
		),
		touch: parseTouch(params.get("touch")),
		mode: parseMode(params.get("mode")),
		tab: parseRevenueTab(params.get("by")),
		offset: parseRevenueOffset(params),
		after: parseAfter(params),
	};
}

/**
 * A copy of the query with one key set, or removed at its default, and the
 * table back at its first page. A change of the question the list of recent
 * money answers (the touch or the mode) drops its cursor too, because the API
 * binds a cursor to the question it was made for.
 */
function withChoice(
	params: URLSearchParams,
	key: string,
	value: string,
	fallback: string,
	listToo = false,
): URLSearchParams {
	const next = new URLSearchParams(params);
	if (value === fallback) next.delete(key);
	else next.set(key, value);
	next.delete(OFFSET_KEY);
	if (listToo) next.delete("after");
	return next;
}

export function withTouch(
	params: URLSearchParams,
	touch: Touch,
): URLSearchParams {
	return withChoice(params, "touch", touch, DEFAULT_TOUCH, true);
}

export function withMode(params: URLSearchParams, mode: Mode): URLSearchParams {
	return withChoice(params, "mode", mode, DEFAULT_MODE, true);
}

export function withRevenueTab(
	params: URLSearchParams,
	tab: RevenueTab["value"],
): URLSearchParams {
	return withChoice(params, "by", tab, (REVENUE_TABS[0] as RevenueTab).value);
}

/** A copy of the query at another place in the table. */
export function withRevenueOffset(
	params: URLSearchParams,
	offset: number,
): URLSearchParams {
	const next = new URLSearchParams(params);
	if (offset <= 0) next.delete(OFFSET_KEY);
	else next.set(OFFSET_KEY, String(offset));
	return next;
}

/** Keep touch, mode and comparison, but discard paging for the new question. */
export function revenueScope(params: URLSearchParams, defaults?: Kind[]) {
	const view = parseRevenueView(params);
	const kinds = selectedKinds(params, defaults);
	const unsupportedKind = kinds.join() !== "person";
	const unsupported = [
		...new Set(
			view.leftOut.map((filter) => FILTER_DIMENSION_LABELS[filter.dimension]),
		),
	];
	if (unsupportedKind) unsupported.push("Traffic kind");
	const recovery = unsupportedKind
		? withKinds(params, ["person"])
		: new URLSearchParams(params);
	recovery.delete("filter");
	for (const filter of view.filters)
		recovery.append("filter", filterToParam(filter));
	for (const key of [
		"after",
		"revenue_offset",
		"sources_offset",
		"pages_offset",
		"funnel_offset",
	])
		recovery.delete(key);
	return { unsupported, recovery, kinds };
}
