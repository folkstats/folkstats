import {
	type Filter,
	type FilterDimension,
	parseFilters,
	parseRangeChoice,
	type RangeChoice,
} from "@/lib/query-state";
import type { Kind } from "./query-state";

/**
 * What the Visitors page (#78) keeps in its address, beside the range and the
 * filters of the shell. The sort is one of the API's two, and the page of the
 * list is the opaque cursor the API gave, in `after`. The cursor is carried as
 * text and handed back to the API as it came. The dashboard never reads it,
 * builds it or changes it. A cursor is bound to the question it was made for,
 * so every change of the range, the filters or the sort drops it, and the list
 * starts again at its first page. A signed cursor cannot go backwards, so the
 * way back is to the first page.
 */

export const ACTOR_SORTS = [
	{ value: "last_seen", label: "Last seen" },
	{ value: "sessions", label: "Sessions" },
] as const;
export type ActorSort = (typeof ACTOR_SORTS)[number]["value"];
export const DEFAULT_SORT: ActorSort = "last_seen";

/** The rows on one page of the table. The API's default, within its cap of 100. */
export const VISITORS_PAGE_SIZE = 25;

/** The longest cursor the API reads. A longer one is dropped, and the list starts again. */
export const MAX_CURSOR_LENGTH = 2048;

/**
 * The filter dimensions the actors list takes. It filters by where a session
 * came from and where it landed. A filter of the shell on anything else, such
 * as a page or an event, is left out of the question and named on the page.
 */
export const ACTOR_FILTER_DIMENSIONS: readonly FilterDimension[] = [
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
];

export function parseSort(value: string | null | undefined): ActorSort {
	return (
		ACTOR_SORTS.find((sort) => sort.value === value)?.value ?? DEFAULT_SORT
	);
}

/** The cursor in the address, as text, or null for the first page. */
export function parseAfter(params: URLSearchParams): string | null {
	const after = params.get("after");
	if (after === null || after === "" || after.length > MAX_CURSOR_LENGTH)
		return null;
	return after;
}

export interface VisitorsView {
	kinds?: Kind[];
	range: RangeChoice;
	/** The filters the list is asked with. */
	filters: Filter[];
	/** The filters of the shell that the list cannot take. */
	leftOut: Filter[];
	sort: ActorSort;
	after: string | null;
}

export function parseVisitorsView(params: URLSearchParams): VisitorsView {
	const all = parseFilters(params);
	return {
		range: parseRangeChoice(params),
		filters: all.filter((f) => ACTOR_FILTER_DIMENSIONS.includes(f.dimension)),
		leftOut: all.filter((f) => !ACTOR_FILTER_DIMENSIONS.includes(f.dimension)),
		sort: parseSort(params.get("sort")),
		after: parseAfter(params),
	};
}

/** A copy of the query with the sort set. The list starts again at its first page. */
export function withSort(
	params: URLSearchParams,
	sort: ActorSort,
): URLSearchParams {
	const next = new URLSearchParams(params);
	next.set("sort", sort);
	next.delete("after");
	return next;
}

/** A copy of the query on the page that starts after this cursor, as the API gave it. */
export function withAfter(
	params: URLSearchParams,
	cursor: string,
): URLSearchParams {
	const next = new URLSearchParams(params);
	next.set("after", cursor);
	return next;
}

/** A copy of the query on the first page. */
export function withoutAfter(params: URLSearchParams): URLSearchParams {
	const next = new URLSearchParams(params);
	next.delete("after");
	return next;
}
