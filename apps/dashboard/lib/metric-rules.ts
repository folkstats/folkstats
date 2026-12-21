import type { Filter, FilterDimension, OverviewMetric } from "./query-state";

/**
 * Which of the page's numbers the API will compute under a set of filters.
 * The API refuses a metric that is counted over sessions when a filter names
 * a page or an event name, because a session has neither, and it refuses
 * page views with an event name, because a page view has none. The page asks
 * only for what the API will answer, and says in a few words why a number is
 * missing, so a dash is never a wrong number and never an error.
 *
 * This is the page's copy of `ALLOWED_PAIRS` in the server's
 * `query/definitions.ts`, narrowed to the dimensions a filter here can name.
 * A test at the root of the repository fails when the two disagree.
 */

const SESSION_METRICS: readonly OverviewMetric[] = [
	"sessions",
	"bounce_rate",
	"avg_session_duration",
];

/** The dimensions that live on an event and not on a session. */
const EVENT_ONLY: readonly FilterDimension[] = ["page_path", "event_name"];

export type Askable = { ok: true } | { ok: false; reason: string };

export function askable(
	metric: OverviewMetric,
	filters: readonly Filter[],
): Askable {
	for (const filter of filters) {
		if (
			SESSION_METRICS.includes(metric) &&
			EVENT_ONLY.includes(filter.dimension)
		) {
			return {
				ok: false,
				reason:
					filter.dimension === "page_path"
						? "Not shown with a page filter, because a session is not one page."
						: "Not shown with an event filter, because a session is not one event.",
			};
		}
		if (metric === "pageviews" && filter.dimension === "event_name") {
			return {
				ok: false,
				reason:
					"Not shown with an event filter, because a page view has no event name.",
			};
		}
	}
	return { ok: true };
}
