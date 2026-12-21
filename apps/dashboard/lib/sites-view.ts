/**
 * What the Sites page keeps in its address, the search, the sort, its
 * direction and whether archived sites are shown. Like the Overview's view it
 * is all in the query string, so a page can be shared, reloaded and walked
 * back. Every value is text from a stranger. The sort and the direction are
 * checked against fixed lists, the archived switch is one word, and the search
 * is plain text cut to the API's limit with control characters taken out. Whatever
 * does not fit is dropped and the page shows the default. It is never an error.
 *
 * The lists and the limit are the summary route's
 * (`apps/server/src/sites/summary-routes.ts`). The client's types are generated
 * from the route, so a change there fails the typecheck here.
 */

export const SITE_SORTS = [
	{ value: "visitors", label: "Visitors" },
	{ value: "name", label: "Name" },
	{ value: "last_event", label: "Last event" },
] as const;
export type SiteSort = (typeof SITE_SORTS)[number]["value"];
export type SiteDirection = "asc" | "desc";

export const DEFAULT_SORT: SiteSort = "visitors";
/** The longest search the API reads. */
export const MAX_SEARCH_LENGTH = 100;

export interface SitesView {
	q: string;
	sort: SiteSort;
	direction: SiteDirection;
	archived: boolean;
	all?: true;
}

/** The direction a sort starts in, which the API uses when none is given. */
export function defaultDirection(sort: SiteSort): SiteDirection {
	return sort === "name" ? "asc" : "desc";
}

const isSort = (value: string | null): value is SiteSort =>
	SITE_SORTS.some((sort) => sort.value === value);

function cleanSearch(text: string | null): string {
	if (text === null) return "";
	// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this removes
	const plain = text.replace(/[\u0000-\u001f\u007f]/g, "");
	return plain.trim().slice(0, MAX_SEARCH_LENGTH).trim();
}

export function parseSitesView(params: URLSearchParams): SitesView {
	const sortParam = params.get("sort");
	const sort = isSort(sortParam) ? sortParam : DEFAULT_SORT;
	const directionParam = params.get("direction");
	const direction =
		directionParam === "asc" || directionParam === "desc"
			? directionParam
			: defaultDirection(sort);
	return {
		q: cleanSearch(params.get("q")),
		sort,
		direction,
		archived: params.get("archived") === "1",
		...(params.get("sites") === "all" && { all: true as const }),
	};
}

/** The query that names a view. Only what differs from the default is written. */
export function sitesParams(view: SitesView): URLSearchParams {
	const params = new URLSearchParams();
	if (view.q !== "") params.set("q", view.q);
	if (view.sort !== DEFAULT_SORT) params.set("sort", view.sort);
	if (view.direction !== defaultDirection(view.sort)) {
		params.set("direction", view.direction);
	}
	if (view.archived) params.set("archived", "1");
	if (view.all) params.set("sites", "all");
	return params;
}

/**
 * Choosing the sort that is already chosen reverses it. Choosing another one
 * starts it in its own direction.
 */
export function withSort(view: SitesView, sort: SiteSort): SitesView {
	if (view.sort === sort) {
		return { ...view, direction: view.direction === "asc" ? "desc" : "asc" };
	}
	return { ...view, sort, direction: defaultDirection(sort) };
}

export function withArchived(view: SitesView, archived: boolean): SitesView {
	return { ...view, archived };
}

const WORDS: Record<SiteSort, Record<SiteDirection, string>> = {
	visitors: { desc: "most first", asc: "fewest first" },
	name: { asc: "A to Z", desc: "Z to A" },
	last_event: { desc: "newest first", asc: "oldest first" },
};

export function directionWords(
	sort: SiteSort,
	direction: SiteDirection,
): string {
	return WORDS[sort][direction];
}

export function isDefaultView(view: SitesView): boolean {
	return sitesParams(view).toString() === "";
}
