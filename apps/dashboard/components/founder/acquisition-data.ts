import type { BreakdownAnswer, TotalsAnswer } from "@/lib/api/server";
import { CHANNEL_LABELS, type Channel } from "@/lib/channels";
import {
	aligned,
	breakdown,
	type Dates,
	type Question,
	question,
	shiftDay,
} from "@/lib/founder";
import { IN_TURNS, inTurns, read, trafficTotals } from "@/lib/overview";
import { exceedsFilterLimit, withFilter } from "@/lib/query-state";
import { channelRevenue } from "@/lib/revenue";
import { parseRevenueView } from "@/lib/revenue-view";

export function channel(value: string | null) {
	return value && Object.hasOwn(CHANNEL_LABELS, value)
		? (value as Channel)
		: null;
}

export function channelQuestion(q: Question, key: Channel) {
	const filtered = withFilter(q.params, {
		dimension: "channel",
		operator: "eq",
		value: key,
	});
	return exceedsFilterLimit(filtered, true) ? null : question(q.site, filtered);
}

export async function credited(q: Question, dates: Dates) {
	if (!q.money) return null;
	const response = await channelRevenue(q.id, {
		...parseRevenueView(q.params),
		range: { kind: "dates", ...dates },
	});
	return response.ok &&
		aligned(q, dates, response.data) &&
		response.data.livemode &&
		response.data.dimension === "channel" &&
		response.data.touch === "first"
		? response.data
		: null;
}

export type Outcome = "conversions" | "pageviews" | "events";
type Measures = Pick<TotalsAnswer, "metrics" | "conversions">;
export function efficiency(row: Measures, outcome: Outcome) {
	if (!row.metrics.visitors) return null;
	if (outcome === "conversions") return row.conversions?.rate ?? null;
	const amount = row.metrics[outcome];
	return amount == null ? null : amount / row.metrics.visitors;
}

export async function average(q: Question, outcome: Outcome) {
	// The same visitor can appear under multiple channels.
	const total = await trafficTotals(q.id, {
		range: q.dates,
		filters: q.where,
		compare: false,
		metrics: outcome === "conversions" ? ["visitors"] : ["visitors", outcome],
		conversions: outcome === "conversions",
	});
	return total.ok && aligned(q, q.dates, total.data)
		? efficiency(total.data, outcome)
		: null;
}

export type Daily = {
	key: Channel;
	visitors: (number | null)[];
	outcomes: (number | null)[];
};

export async function dailySeries(
	q: Question,
	keys: Channel[],
	outcome: Outcome,
): Promise<Daily[]> {
	const reports = await inTurns(
		IN_TURNS,
		keys.map((key) => async () => {
			const cohort = channelQuestion(q, key);
			if (!cohort) return null;
			const result = await read((api) =>
				api.POST("/v1/sites/{id}/query/timeseries", {
					params: { path: { id: q.id } },
					body: {
						range: q.dates,
						filters: cohort.where,
						interval: "day",
						compare: false,
						metrics:
							outcome === "conversions" ? ["visitors"] : ["visitors", outcome],
						conversions: outcome === "conversions",
					},
				}),
			);
			if (
				!result.ok ||
				!aligned(q, q.dates, result.data) ||
				result.data.interval !== "day"
			)
				return null;
			const { points } = result.data;
			if (
				points.at(-1)?.label !== q.dates.to ||
				points.some((p, i) => p.label !== shiftDay(q.dates.from, i))
			)
				return null;
			return {
				key,
				visitors: points.map((p) => p.metrics.visitors ?? null),
				outcomes: points.map((p) =>
					outcome === "conversions"
						? (p.conversions?.visitors ?? null)
						: (p.metrics[outcome] ?? null),
				),
			};
		}),
	);
	return reports.filter((r) => r !== null);
}

type List = Pick<BreakdownAnswer, "rows" | "has_more">;
export function sourceChanges(now: List, prior: List | null) {
	const counts = (report: List | null) =>
		new Map(report?.rows.map((r) => [r.value, r.metrics.visitors]));
	const a = counts(now),
		b = counts(prior);
	const keys = new Set([...a.keys(), ...b.keys()]);
	return Array.from(keys, (value) => {
		// A missing row on a full page may be outside the cutoff.
		const current = a.has(value) ? a.get(value) : now.has_more ? null : 0;
		const previous = b.has(value)
			? b.get(value)
			: !prior?.rows.length || prior.has_more
				? null
				: 0;
		return {
			value,
			current,
			previous,
			change: current == null || previous == null ? null : current - previous,
		};
	}).sort(
		(x, y) =>
			(y.change ?? -Infinity) - (x.change ?? -Infinity) ||
			(y.current ?? 0) - (x.current ?? 0),
	);
}

export async function channelDetails(q: Question, key: Channel) {
	const cohort = channelQuestion(q, key);
	if (!cohort) return null;
	const campaigns = key === "email" && !q.privacy;
	const dimension = campaigns ? "utm_campaign" : "source";
	const [entries, now, prior] = await Promise.all([
		breakdown(cohort, q.dates, "landing_page", cohort.where, false),
		breakdown(cohort, q.dates, dimension, cohort.where, false, 100),
		breakdown(cohort, q.prior, dimension, cohort.where, false, 100),
	]);
	return { cohort, entries, campaigns, now, prior };
}
