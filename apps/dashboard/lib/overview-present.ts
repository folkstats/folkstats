import type { SeriesAnswer } from "@/lib/api/server";
import {
	type Change,
	describeChange,
	formatDuration,
	formatNumber,
	formatPercent,
} from "@/lib/format";
import { askable } from "@/lib/metric-rules";
import { FAILURE_WORDS, type Overview } from "@/lib/overview";
import {
	type Filter,
	METRIC_LABELS,
	OVERVIEW_METRICS,
	type OverviewMetric,
} from "@/lib/query-state";
import { explain } from "./history";
import { comparisonPoints } from "./traffic-value";

/**
 * What the page prints, worked out from what the API answered and nothing
 * else. Nothing here reads the clock or a time zone. A rate over no sessions
 * is a dash, a number that cannot be asked under the filters is a dash with a
 * reason, and neither is ever a zero.
 */

const KIND: Record<OverviewMetric, "count" | "rate"> = {
	visitors: "count",
	sessions: "count",
	pageviews: "count",
	bounce_rate: "rate",
	avg_session_duration: "count",
};

export function formatMetric(metric: OverviewMetric, value: number): string {
	if (metric === "bounce_rate") return formatPercent(value);
	if (metric === "avg_session_duration") return formatDuration(value);
	return formatNumber(value);
}

export type HeadlineCell = {
	metric: OverviewMetric;
	label: string;
} & (
	| { state: "error"; message: string }
	| { state: "empty" }
	| { state: "unavailable"; reason: string }
	| { state: "value"; value: string | null; change: Change | null }
);

export function headlineCells(
	overview: Overview,
	filters: readonly Filter[],
	compare = true,
): HeadlineCell[] {
	return OVERVIEW_METRICS.map((metric): HeadlineCell => {
		const label = METRIC_LABELS[metric];
		const rule = askable(metric, filters);
		if (!rule.ok)
			return { metric, label, state: "unavailable", reason: rule.reason };
		if (!overview.headline.ok)
			return {
				metric,
				label,
				state: "error",
				message: FAILURE_WORDS[overview.headline.failure],
			};
		if (overview.empty) return { metric, label, state: "empty" };
		const reason = explain(overview.headline.data.history, metric);
		if (reason) return { metric, label, state: "unavailable", reason };
		const previous = compare ? overview.headline.data.comparison : null;
		const comparison = explain(previous?.history, metric);
		const now = overview.headline.data.metrics[metric] ?? null;
		const before = previous?.metrics[metric] ?? null;
		return {
			metric,
			label,
			state: "value",
			value: now === null ? null : formatMetric(metric, now),
			change: !compare
				? null
				: comparison
					? { direction: "none", text: `Comparison unavailable. ${comparison}` }
					: describeChange(KIND[metric], now, before),
		};
	});
}

/** The two ranges the headline was worked out for, as the API cut them. */
export function rangeWords(overview: Overview, compare = true): string | null {
	if (!overview.headline.ok) return null;
	const { range, comparison } = overview.headline.data;
	const span = (r: { from_date: string; to_date: string }) =>
		r.from_date === r.to_date ? r.from_date : `${r.from_date} to ${r.to_date}`;
	const zone = range.time_zone;
	return compare && comparison
		? `${span(range)} in ${zone} time, compared with ${span(comparison.range)}.`
		: `${span(range)} in ${zone} time.`;
}

export type ChartRow = { x: string; current: number; before: number } & Record<
	string,
	string | number
>;

/** A rate is drawn as a percent and a duration in whole seconds, the way they are written. */
function drawn(metric: OverviewMetric, value: number | null | undefined) {
	if (value === null || value === undefined) return null;
	if (metric === "bounce_rate") return Math.round(value * 1000) / 10;
	if (metric === "avg_session_duration") return Math.round(value);
	return value;
}

/** An hour label is `YYYY-MM-DDTHH:MM`. It is shortened for an axis and never converted. */
function axisLabel(label: string): string {
	return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(label)
		? `${label.slice(5, 10)} ${label.slice(11)}`
		: label;
}

export const SERIES_UNIT: Record<OverviewMetric, string> = {
	visitors: "",
	sessions: "",
	pageviews: "",
	bounce_rate: " (%)",
	avg_session_duration: " (seconds)",
};

/** Missing values are gaps, never zeros. */
export function chartRows(
	answer: SeriesAnswer,
	metric: OverviewMetric,
	compare = true,
	goals = false,
): { rows: Record<string, string | number | null>[]; xLabel: string } {
	const before = compare ? comparisonPoints(answer) : [];
	const rows = answer.points.map((point, i) => ({
		x: axisLabel(point.label),
		current: goals
			? drawn("bounce_rate", point.conversions?.rate)
			: drawn(metric, point.metrics[metric]),
		...(compare && {
			before: goals
				? drawn("bounce_rate", before[i]?.conversions?.rate)
				: drawn(metric, before[i]?.metrics[metric]),
		}),
	}));
	return {
		rows: rows as Record<string, string | number | null>[],
		xLabel: answer.interval === "hour" ? "Hour" : "Day",
	};
}
