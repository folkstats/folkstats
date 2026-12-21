import { serverApi } from "@/lib/api/owner";
import type { ApiClient, FreshnessBlock } from "@/lib/api/server";
import { FAILURE_WORDS, type Failure, IN_TURNS, inTurns } from "@/lib/overview";
import { PAGE_SIZE } from "@/lib/query-state";
import type { RevenueView } from "@/lib/revenue-view";

/**
 * What the Revenue page (#70) reads, through the generated client and nothing
 * else. Three questions of the revenue query routes (#65, #285), the totals,
 * the series and one page of the breakdown, and one page of the list of
 * revenue rows (#310), each with the range, the filters, the touch and the
 * mode of the address, and the count of the site's revenue rows in each
 * state, which says whether the site has any money of that mode at all.
 * Only unfiltered live money also asks for time to first purchase (#566).
 * They run at most `IN_TURNS` at a time, because the query routes read
 * through a pool of four connections. An answer that cannot be had is a named
 * failure and never an exception, so one card says so while the rest renders.
 *
 * A sum of money past 2^53 - 1 is the API's 409, which is the failure
 * `too_large`. A shorter range may answer. A cursor of the list that the API
 * refuses with a 400, such as one from before the site's time zone changed or
 * one edited by hand, is the failure `cursor`, as on the Visitors page, and
 * the page offers the first page instead of saying to try again.
 */

export type RevenueFailure = Failure | "too_large" | "cursor";
export type LoadedRevenue<T> =
	| { ok: true; data: T }
	| { ok: false; failure: RevenueFailure };

export const REVENUE_FAILURE_WORDS: Record<RevenueFailure, string> = {
	...FAILURE_WORDS,
	too_large:
		"A sum of money in this range is too large to show as an exact number. Choose a shorter range.",
	cursor:
		"This page of the list could not be read. It may belong to an older view of the list.",
};

async function read<T>(
	ask: (api: ApiClient) => Promise<{ data?: T; response: Response }>,
	/** True when the request carried a cursor of the list, so its 400 is the cursor's. */
	withCursor = false,
): Promise<LoadedRevenue<T>> {
	try {
		const api = await serverApi();
		if (api === null) return { ok: false, failure: "failed" };
		const { data, response } = await ask(api);
		if (data !== undefined) return { ok: true, data };
		if (response.status === 409) return { ok: false, failure: "too_large" };
		if (response.status === 400 && withCursor)
			return { ok: false, failure: "cursor" };
		if (response.status === 503) return { ok: false, failure: "busy" };
		if (response.status === 504) return { ok: false, failure: "timeout" };
		return { ok: false, failure: "failed" };
	} catch {
		return { ok: false, failure: "failed" };
	}
}

/** The part of a request body every revenue route shares, from the view in the address. */
export function revenueBody(view: RevenueView) {
	return {
		range:
			view.range.kind === "preset"
				? { preset: view.range.preset }
				: { from: view.range.from, to: view.range.to },
		filters: view.filters.map((filter) => ({
			dimension: filter.dimension as
				| "channel"
				| "source"
				| "utm_campaign"
				| "landing_page",
			operator: filter.operator,
			value: filter.value,
		})),
		touch: view.touch,
		mode: view.mode,
	};
}

function askTotals(api: ApiClient, siteId: string, view: RevenueView) {
	return api.POST("/v1/sites/{id}/query/revenue/totals", {
		params: { path: { id: siteId } },
		body: revenueBody(view),
	});
}
function askSeries(
	api: ApiClient,
	siteId: string,
	view: RevenueView,
	interval?: "day",
) {
	return api.POST("/v1/sites/{id}/query/revenue/timeseries", {
		params: { path: { id: siteId } },
		body: { ...revenueBody(view), ...(interval && { interval }) },
	});
}
function askBreakdown(api: ApiClient, siteId: string, view: RevenueView) {
	return api.POST("/v1/sites/{id}/query/revenue/breakdown", {
		params: { path: { id: siteId } },
		body: {
			...revenueBody(view),
			dimension: view.tab.dimension,
			limit: PAGE_SIZE,
			offset: view.offset,
		},
	});
}
/** The rows on one page of the list of recent money. The API's default, within its cap of 100. */
export const ROWS_PAGE_SIZE = 25;

function askRows(api: ApiClient, siteId: string, view: RevenueView) {
	return api.POST("/v1/sites/{id}/query/revenue/rows", {
		params: { path: { id: siteId } },
		body: {
			...revenueBody(view),
			limit: ROWS_PAGE_SIZE,
			...(view.after === null ? {} : { cursor: view.after }),
		},
	});
}
function askPurchaseTime(api: ApiClient, siteId: string, view: RevenueView) {
	return api.POST("/v1/sites/{id}/query/purchase-time", {
		params: { path: { id: siteId } },
		body: { range: revenueBody(view).range },
	});
}

function askStates(api: ApiClient, siteId: string, view: RevenueView) {
	return api.GET("/v1/sites/{id}/revenue/states", {
		params: { path: { id: siteId }, query: { mode: view.mode } },
	});
}

type Data<F extends (...args: never[]) => Promise<{ data?: unknown }>> =
	NonNullable<Awaited<ReturnType<F>>["data"]>;

/** The answers as the generated client reads them. */
export type RevenueTotals = Data<typeof askTotals>;
export type RevenueSeries = Data<typeof askSeries>;

/** Overview uses only the series, without individual payment rows. */
export function overviewRevenue(
	siteId: string,
	view: RevenueView,
	interval?: "day",
) {
	return read((api) => askSeries(api, siteId, view, interval));
}
export function channelRevenue(id: string, view: RevenueView) {
	return read((api) => askBreakdown(api, id, view));
}
export type RevenueBreakdown = Data<typeof askBreakdown>;
export type PurchaseTime = Data<typeof askPurchaseTime>;
export type RevenueStates = Data<typeof askStates>;
export type RevenueRows = Data<typeof askRows>;
export type RevenueRow = RevenueRows["rows"][number];
/** The sums of one currency, as every revenue answer holds them. */
export type Money = RevenueBreakdown["rows"][number]["currencies"][number];
export type UnexplainedRow = RevenueBreakdown["unexplained"][number];

export interface Revenue {
	/** From the first answer that carried one, or null when none did. */
	freshness: FreshnessBlock | null;
	totals: LoadedRevenue<RevenueTotals>;
	series: LoadedRevenue<RevenueSeries>;
	breakdown: LoadedRevenue<RevenueBreakdown>;
	rows: LoadedRevenue<RevenueRows>;
	/** Fixed to live money and all sources. Never broaden a filtered view. */
	purchaseTime: LoadedRevenue<PurchaseTime> | null;
	/**
	 * Whether the site holds any revenue row of the mode, in any range. Null
	 * when the count could not be read, and then the page does not call the
	 * site empty.
	 */
	hasMoney: boolean | null;
	/** Sitewide for the selected mode. Held rows are outside the totals. */
	held: RevenueStates["held"] | null;
}

export async function loadRevenue(
	siteId: string,
	view: RevenueView,
): Promise<Revenue> {
	const [states, totals, series, breakdown, rows, purchaseTime] =
		(await inTurns(IN_TURNS, [
			() => read((api) => askStates(api, siteId, view)),
			() => read((api) => askTotals(api, siteId, view)),
			() => read((api) => askSeries(api, siteId, view)),
			() => read((api) => askBreakdown(api, siteId, view)),
			() => read((api) => askRows(api, siteId, view), view.after !== null),
			async () =>
				view.mode === "live" && view.filters.length === 0
					? read((api) => askPurchaseTime(api, siteId, view))
					: null,
		] as (() => Promise<unknown>)[])) as [
			LoadedRevenue<RevenueStates>,
			LoadedRevenue<RevenueTotals>,
			LoadedRevenue<RevenueSeries>,
			LoadedRevenue<RevenueBreakdown>,
			LoadedRevenue<RevenueRows>,
			LoadedRevenue<PurchaseTime> | null,
		];
	const freshness =
		[totals, series, breakdown, rows].flatMap((answer) =>
			answer.ok ? [answer.data.freshness] : [],
		)[0] ?? null;
	const hasMoney = states.ok
		? states.data.states.some((state) => state.rows > 0)
		: null;
	const held = states.ok
		? (states.data.held?.filter((group) => group.rows > 0) ?? null)
		: null;
	// Buyer presets use the settled clock, five seconds behind Revenue.
	// At midnight keep a different period out of this report.
	const mismatched =
		totals.ok &&
		purchaseTime?.ok &&
		(purchaseTime.data.range.from_date !== totals.data.range.from_date ||
			purchaseTime.data.range.to_date !== totals.data.range.to_date ||
			purchaseTime.data.range.time_zone !== totals.data.range.time_zone);
	return {
		freshness,
		totals,
		series,
		breakdown,
		rows,
		purchaseTime: mismatched ? null : purchaseTime,
		hasMoney,
		held,
	};
}
