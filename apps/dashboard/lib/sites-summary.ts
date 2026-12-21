import { serverApi } from "@/lib/api/owner";
import type { ApiClient, SitesSummary } from "@/lib/api/server";
import { FAILURE_WORDS, type Failure } from "@/lib/overview";
import {
	DEFAULT_SORT,
	defaultDirection,
	type SitesView,
} from "@/lib/sites-view";

export type SummaryLoad =
	| { ok: true; data: SitesSummary }
	| { ok: false; failure: Failure };

/**
 * The one request of the Sites page, `GET /v1/sites/summary` through the
 * generated client, for the view in the address. A busy server and a read that
 * ran past its limit are named, and anything else that goes wrong is "failed".
 * Nothing is thrown, so the page can say what happened and still answer, which
 * the server's health check needs.
 */
export async function loadSummary(view: SitesView): Promise<SummaryLoad> {
	try {
		const api: ApiClient | null = await serverApi();
		if (api === null) return { ok: false, failure: "failed" };
		const { data, response } = await api.GET("/v1/sites/summary", {
			params: {
				query: {
					// Only what differs from the API's own defaults is sent.
					...(view.q === "" ? {} : { q: view.q }),
					...(view.sort === DEFAULT_SORT ? {} : { sort: view.sort }),
					...(view.direction === defaultDirection(view.sort)
						? {}
						: { direction: view.direction }),
					...(view.archived ? { include_archived: "true" as const } : {}),
				},
			},
		});
		if (
			data !== undefined &&
			Array.isArray(data.sites) &&
			typeof data.totals?.pageviews === "number"
		) {
			return { ok: true, data };
		}
		if (response.status === 503) return { ok: false, failure: "busy" };
		if (response.status === 504) return { ok: false, failure: "timeout" };
		return { ok: false, failure: "failed" };
	} catch {
		return { ok: false, failure: "failed" };
	}
}

export { FAILURE_WORDS };
