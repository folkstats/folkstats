import { serverApi } from "@/lib/api/owner";
import type {
	ApiClient,
	BreakdownAnswer,
	FreshnessBlock,
	SeriesAnswer,
	TotalsAnswer,
	TotalsQuery,
} from "@/lib/api/server";
import { awaitingFirstEvent } from "@/lib/freshness";
import { askable } from "@/lib/metric-rules";
import {
	type Filter,
	OVERVIEW_METRICS,
	type OverviewMetric,
	PAGE_SIZE,
	type PAGE_TABS,
	type SOURCE_TABS,
	type View,
} from "@/lib/query-state";
import { sameSelection } from "./history";
import { kindFilter } from "./query-state";

/**
 * What the Overview reads from the query API for one view. Every question is
 * asked through the generated client, one request each, and an answer that
 * cannot be had is a named failure and never an exception, so one card can say
 * so while the rest of the page renders.
 *
 * Totals decide setup and empty states. Only explicit table links and
 * historical views read the paged rankings. Native detail panels share
 * the headline, chart and country data, then read the saved funnel,
 * channel outcomes and eligible attribution in bounded groups.
 */

/** The most query requests of one page in flight at once. The pool has four connections. */
export const IN_TURNS = 3;

export type Failure = "busy" | "timeout" | "failed";
export type Loaded<T> = { ok: true; data: T } | { ok: false; failure: Failure };

/** The sentence a card says for each failure. */
export const FAILURE_WORDS: Record<Failure, string> = {
	busy: "The server is busy with other queries. Try again in a moment.",
	timeout:
		"This took too long to work out. Try a shorter range or fewer filters.",
	failed: "This could not be read right now.",
};

export async function read<T>(
	ask: (api: ApiClient) => Promise<{ data?: T; response: Response }>,
): Promise<Loaded<T>> {
	try {
		const api = await serverApi();
		if (api === null) return { ok: false, failure: "failed" };
		const { data, response } = await ask(api);
		if (data !== undefined) return { ok: true, data };
		if (response.status === 503) return { ok: false, failure: "busy" };
		if (response.status === 504) return { ok: false, failure: "timeout" };
		return { ok: false, failure: "failed" };
	} catch {
		return { ok: false, failure: "failed" };
	}
}

/** Runs the tasks in order of asking, at most `limit` at a time. Answers in the order given. */
export async function inTurns<T>(
	limit: number,
	tasks: readonly (() => Promise<T>)[],
): Promise<T[]> {
	const results: T[] = new Array(tasks.length);
	let next = 0;
	const worker = async () => {
		while (next < tasks.length) {
			const mine = next++;
			results[mine] = await (tasks[mine] as () => Promise<T>)();
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(limit, tasks.length) }, worker),
	);
	return results;
}

function bodyRange(view: View) {
	return view.range.kind === "preset"
		? { preset: view.range.preset }
		: { from: view.range.from, to: view.range.to };
}

function bodyFilters(filters: readonly Filter[]) {
	return filters.map((filter) => ({
		dimension: filter.dimension,
		operator: filter.operator,
		value: filter.value,
	}));
}

export interface Overview {
	/** From the first answer that carried one, or null when none did. */
	freshness: FreshnessBlock | null;
	/** The metrics the headline asked for, the rest being unavailable under the filters. */
	asked: OverviewMetric[];
	headline: Loaded<TotalsAnswer>;
	/** True when the range holds nothing under the filters. */
	empty: boolean;
	chart: Loaded<SeriesAnswer> | "skipped";
	sources: Loaded<BreakdownAnswer> | "skipped";
	pages: Loaded<BreakdownAnswer> | "skipped";
}

/** True when every count that was asked is zero. A rate over no sessions is null. */
export function isEmptyRange(metrics: TotalsAnswer["metrics"]): boolean {
	const counts = [metrics.visitors, metrics.sessions, metrics.pageviews].filter(
		(value): value is number => typeof value === "number",
	);
	return counts.length > 0 && counts.every((value) => value === 0);
}

/** Retained crawlers can supply page views before any tracker health
 * signal (#213). Only use this report's totals, never site-wide bot counts. */
export function needsSetup(
	view: View,
	{ freshness, headline }: Pick<Overview, "freshness" | "headline">,
) {
	if (view.history || !freshness || !awaitingFirstEvent(freshness))
		return false;
	return !(
		view.kinds?.includes("crawler") &&
		headline.ok &&
		(headline.data.metrics.pageviews ?? 0) > 0
	);
}

/** One page of a card's rows, counted in visitors, which every dimension takes. */
function breakdown(
	siteId: string,
	view: View,
	dimension:
		| (typeof SOURCE_TABS)[number]["dimension"]
		| (typeof PAGE_TABS)[number]["dimension"]
		| "country",
	offset: number,
) {
	return read((api) =>
		api.POST("/v1/sites/{id}/query/breakdown", {
			params: { path: { id: siteId } },
			body: {
				range: bodyRange(view),
				metrics: [
					view.history &&
					!view.filters.some((f) => f.dimension === "event_name")
						? "pageviews"
						: "visitors",
				],
				...(view.history && { history: view.history }),
				filters: [...bodyFilters(view.filters), ...kindFilter(view.kinds)],
				conversions: !view.history && dimension !== "country",
				dimension,
				limit: dimension === "country" ? 100 : PAGE_SIZE,
				offset,
			},
		}),
	);
}

export function overviewCountries(siteId: string, view: View) {
	return breakdown(siteId, view, "country", 0);
}

export function trafficTotals(siteId: string, body: TotalsQuery) {
	return read((api) =>
		api.POST("/v1/sites/{id}/query/totals", {
			params: { path: { id: siteId } },
			body,
		}),
	);
}
export async function signupGoal(id: string) {
	try {
		const api = await serverApi();
		if (!api) return false;
		const { data } = await api.GET("/v1/sites/{id}/tracking-plan", {
			params: { path: { id } },
		});
		if (!data || data.site_id !== id) return false;
		const marked = Object.keys(data.events).filter(
			(name) => data.events[name]?.conversion,
		);
		return (
			marked.length === 1 &&
			["signup", "signup_completed"].includes(marked[0] ?? "")
		);
	} catch {
		return false;
	}
}

export async function loadOverview(
	siteId: string,
	view: View,
	rankings: boolean,
): Promise<Overview> {
	const asked = OVERVIEW_METRICS.filter(
		(metric) => askable(metric, view.filters).ok,
	);
	const range = bodyRange(view);
	const filters = [...bodyFilters(view.filters), ...kindFilter(view.kinds)];

	const headline = sameSelection(
		await trafficTotals(siteId, {
			range,
			metrics: asked,
			...(!view.history && { conversions: true }),
			filters,
			compare: view.compare,
			...(view.history && { history: view.history }),
		}),
		siteId,
		view,
	);
	const first = headline.ok ? headline.data.freshness : null;
	const empty =
		!view.history && headline.ok && isEmptyRange(headline.data.metrics);
	if (needsSetup(view, { freshness: first, headline })) {
		return {
			freshness: first,
			asked,
			headline,
			empty: false,
			chart: "skipped",
			sources: "skipped",
			pages: "skipped",
		};
	}

	// A native chart can fall back to visitors when a filter excludes the
	// selected metric. Historical charts only request the selected metric.
	const chartOk = !view.history || askable(view.metric, view.filters).ok;
	const [chartAnswer, sourceAnswer, pageAnswer] = await inTurns(IN_TURNS, [
		...(empty || !chartOk
			? [async () => "skipped" as const]
			: [
					() =>
						read((api) =>
							api.POST("/v1/sites/{id}/query/timeseries", {
								params: { path: { id: siteId } },
								body: {
									range,
									metrics: view.history ? [view.metric] : asked,
									...(!view.history && { conversions: true }),
									...(view.history && {
										history: view.history,
										interval: "day" as const,
									}),
									filters,
									compare: view.compare,
								},
							}),
						),
				]),
		...(empty || !rankings
			? [async () => "skipped" as const, async () => "skipped" as const]
			: [
					() =>
						breakdown(
							siteId,
							view,
							view.sourceTab.dimension,
							view.sourcesOffset,
						),
					() =>
						breakdown(siteId, view, view.pageTab.dimension, view.pagesOffset),
				]),
	] as (() => Promise<unknown>)[]);

	const checked = <T extends SeriesAnswer | BreakdownAnswer>(a: unknown) =>
		a === "skipped"
			? "skipped"
			: sameSelection(a as Loaded<T>, siteId, view, headline);
	const chart = checked<SeriesAnswer>(chartAnswer);
	const sources = checked<BreakdownAnswer>(sourceAnswer);
	const pages = checked<BreakdownAnswer>(pageAnswer);
	const answers = [chart, sources, pages] as (
		| Loaded<{ freshness: FreshnessBlock }>
		| "skipped"
	)[];
	const freshness =
		first ??
		answers.flatMap((answer) =>
			answer !== "skipped" && answer.ok ? [answer.data.freshness] : [],
		)[0] ??
		null;
	return {
		freshness,
		asked,
		headline,
		empty,
		chart: chart as Overview["chart"],
		sources: sources as Overview["sources"],
		pages: pages as Overview["pages"],
	};
}
