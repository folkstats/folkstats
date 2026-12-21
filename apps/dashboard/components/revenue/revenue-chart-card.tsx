import { TimeSeriesChart } from "@/components/charts/time-series";
import { DataCard } from "@/components/data-card";
import {
	type LoadedRevenue,
	REVENUE_FAILURE_WORDS,
	type RevenueSeries,
} from "@/lib/revenue";
import { revenueChart } from "@/lib/revenue-present";

/**
 * Net revenue over the range (#285), one series in the site's base currency,
 * in the buckets the server chose. Money in another currency is never added to
 * it, because nothing is converted, so a line under the chart names each other
 * currency of the range and says where its money is.
 */
export function RevenueChartCard({
	series,
}: {
	series: LoadedRevenue<RevenueSeries>;
}) {
	if (!series.ok)
		return (
			<DataCard
				name="revenue-chart"
				title="Net revenue over time"
				state={{
					kind: "error",
					message: REVENUE_FAILURE_WORDS[series.failure],
				}}
			/>
		);
	const base = series.data.base_currency;
	const { rows, xLabel, currency, digits, others } = revenueChart(series.data);
	return (
		<DataCard
			name="revenue-chart"
			title="Net revenue over time"
			state={{ kind: "ready" }}
		>
			<div className="space-y-3">
				<TimeSeriesChart
					buckets={series.data.points.map(({ start, end }) => ({ start, end }))}
					title={`Net revenue in ${base} over time`}
					variant="area"
					xLabel={xLabel}
					series={[{ key: "net", label: `Net revenue in ${base}` }]}
					rows={rows}
					money={{ currency, digits }}
				/>
				{others.length > 0 ? (
					<p
						data-testid="chart-currency-note"
						className="text-xs text-muted-foreground"
					>
						This chart shows {base} only. Money in {others.join(" and ")} is in
						the totals and table only.
					</p>
				) : null}
			</div>
		</DataCard>
	);
}
