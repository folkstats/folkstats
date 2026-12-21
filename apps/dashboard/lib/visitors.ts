import { serverApi } from "@/lib/api/owner";
import type { ApiClient } from "@/lib/api/server";
import { FAILURE_WORDS, type Failure } from "@/lib/overview";
import { VISITORS_PAGE_SIZE, type VisitorsView } from "@/lib/visitors-view";
import { kindFilter } from "./query-state";

/**
 * What the Visitors page (#78) reads, one request to the actors list (#68)
 * through the generated client and nothing else. Its answer carries the
 * freshness of the site, so the page needs no second question. An answer that
 * cannot be had is a named failure and never an exception.
 *
 * A cursor is bound to the question it was made for and to the time of its
 * first page. One that the server refuses, because the address was edited or
 * the site's zone changed, is the failure `cursor`, and the page offers the
 * first page. The dashboard never reads why.
 */

export type VisitorsFailure = Failure | "cursor";

function ask(api: ApiClient, siteId: string, view: VisitorsView) {
	return api.POST("/v1/sites/{id}/query/actors", {
		params: { path: { id: siteId } },
		body: actorsBody(view),
	});
}

/** The answer as the generated client reads it. */
export type ActorAnswer = NonNullable<Awaited<ReturnType<typeof ask>>["data"]>;

export type LoadedVisitors =
	| { ok: true; data: ActorAnswer }
	| { ok: false; failure: VisitorsFailure };

export const VISITORS_FAILURE_WORDS: Record<VisitorsFailure, string> = {
	...FAILURE_WORDS,
	cursor:
		"This page of the list could not be read. It may belong to an older view of the list.",
};

/** The body of the request, from the view in the address. */
export function actorsBody(view: VisitorsView) {
	return {
		range:
			view.range.kind === "preset"
				? { preset: view.range.preset }
				: { from: view.range.from, to: view.range.to },
		filters: [
			...kindFilter(view.kinds),
			...view.filters.map((filter) => ({
				dimension: filter.dimension,
				operator: filter.operator,
				value: filter.value,
			})),
		],
		sort: view.sort,
		direction: "desc" as const,
		limit: VISITORS_PAGE_SIZE,
		...(view.after === null ? {} : { cursor: view.after }),
	};
}

export async function loadVisitors(
	siteId: string,
	view: VisitorsView,
): Promise<LoadedVisitors> {
	try {
		const api = await serverApi();
		if (api === null) return { ok: false, failure: "failed" };
		const { data, response } = await ask(api, siteId, view);
		if (data !== undefined) return { ok: true, data };
		if (response.status === 400 && view.after !== null)
			return { ok: false, failure: "cursor" };
		if (response.status === 503) return { ok: false, failure: "busy" };
		if (response.status === 504) return { ok: false, failure: "timeout" };
		return { ok: false, failure: "failed" };
	} catch {
		return { ok: false, failure: "failed" };
	}
}
