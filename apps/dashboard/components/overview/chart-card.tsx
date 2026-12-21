import { TimeSeriesChart } from "@/components/charts/time-series";
import { DataCard } from "@/components/data-card";
import { dayLabel, explain, summary } from "@/lib/history";
import { askable } from "@/lib/metric-rules";
import { FAILURE_WORDS, type Overview } from "@/lib/overview";
import { chartRows, SERIES_UNIT } from "@/lib/overview-present";
import {
	type Filter,
	METRIC_LABELS,
	type OverviewMetric,
} from "@/lib/query-state";

// Imported coverage and partial report failures need a chart that can
// stand on its own when there is no compatible traffic and value series.
export function ChartCard({
	params,
	metric,
	filters,
	overview,
	compare,
}: {
	params: URLSearchParams;
	metric: OverviewMetric;
	filters: readonly Filter[];
	overview: Overview;
	compare: boolean;
}) {
	const rule = askable(metric, filters);
	const goals = overview.headline.ok
		? overview.headline.data.conversions
		: undefined;
	const goalChart =
		params.get("metric") === "goals" &&
		params.get("history") !== "combined" &&
		params.get("history") !== "imported";
	const unit = goalChart ? " (%)" : SERIES_UNIT[metric];
	return (
		<DataCard
			name="chart"
			title="Over time"
			help={
				goals
					? "Each visitor ID counts once if any marked goal occurred in a matching session. The rate divides that count by visitors in the same period or bucket. Gaps mean no denominator."
					: null
			}
			state={cardState(overview, rule)}
			className="lg:col-span-2"
		>
			<div className="space-y-4">
				{goalChart && !goals ? (
					<p>No marked goals available.</p>
				) : !rule.ok ? (
					<p className="text-sm text-muted-foreground">{rule.reason}</p>
				) : overview.chart !== "skipped" && overview.chart.ok ? (
					<Chart
						goalChart={goalChart}
						answer={overview.chart.data}
						metric={metric}
						unit={unit}
						compare={compare}
					/>
				) : null}
			</div>
		</DataCard>
	);
}

function cardState(overview: Overview, rule: ReturnType<typeof askable>) {
	if (overview.empty)
		return { kind: "empty", message: "No data in this range." } as const;
	if (!rule.ok) return { kind: "ready" } as const;
	if (overview.chart === "skipped")
		return { kind: "empty", message: "No data in this range." } as const;
	if (!overview.chart.ok)
		return {
			kind: "error",
			message: FAILURE_WORDS[overview.chart.failure],
		} as const;
	return { kind: "ready" } as const;
}

function Chart({
	goalChart,
	answer,
	metric,
	unit,
	compare,
}: {
	goalChart: boolean;
	answer: NonNullable<Extract<Overview["chart"], { ok: true }>>["data"];
	metric: OverviewMetric;
	unit: string;
	compare: boolean;
}) {
	const { rows, xLabel } = chartRows(answer, metric, compare, goalChart);
	const history = answer.history;
	const previous = compare ? answer.comparison?.history : undefined;
	const label = goalChart ? "All goals" : METRIC_LABELS[metric];
	const series = [{ key: "current", label: `${label}${unit}` }];
	if (compare) {
		series.push({
			key: "before",
			label: history ? "Previous period" : "The period before",
		});
	}
	const problem = explain(history, metric);
	const mark =
		history?.mode === "combined" &&
		history.cutoff &&
		history.days.some((d) => d.origin === "imported") &&
		history.days.some((d) => d.origin === "native")
			? history.cutoff
			: null;
	const sources = history?.days.map((d, i) => {
		if (!compare) return [dayLabel(d)];
		const before = previous?.days[i];
		return [
			dayLabel(d),
			before ? `${before.date} · ${dayLabel(before)}` : "Unavailable",
		];
	});
	return (
		<>
			{history && (mark || compare || problem) ? (
				<div className="space-y-1 text-xs text-muted-foreground">
					{mark ? <p>Native from {mark} · dashed line</p> : null}
					{compare ? (
						<p>
							Previous period · {previous ? summary(previous) : "Unavailable"}
						</p>
					) : null}
					{problem ? <p>{problem} Gaps have no value.</p> : null}
				</div>
			) : null}
			<TimeSeriesChart
				screenReaderTableOnly
				buckets={answer.points.map(({ start, end }) => ({ start, end }))}
				{...(sources && { coverage: { sources, mark } })}
				title={`${label} over time${compare ? ", with the period before" : ""}`}
				variant="line"
				xLabel={xLabel}
				series={series}
				rows={rows as never}
			/>
		</>
	);
}
