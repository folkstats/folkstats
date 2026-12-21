import type { MarkerComparison, TotalsQuery } from "./api/server";
import {
	aligned,
	type Dates,
	type Question,
	type Row,
	shiftDay,
} from "./founder";
import { read, trafficTotals } from "./overview";
import { overviewRevenue, type RevenueSeries } from "./revenue";
import { parseRevenueView } from "./revenue-view";
import { matches, netSeries } from "./traffic-value";

export async function loadPeriod(
	q: Question,
	range: Dates,
	expected?: MarkerComparison["before"],
) {
	const metrics: TotalsQuery["metrics"] = q.filters.some(
		(f) => f.dimension === "event_name",
	)
		? ["visitors"]
		: ["visitors", "pageviews"];
	const body = {
		range,
		metrics,
		filters: q.where,
		compare: false,
		conversions: true,
	};
	const totals = await trafficTotals(q.id, body);
	if (!totals.ok || !aligned(q, range, totals.data)) return null;
	const data = totals.data;
	if (
		expected &&
		(expected.from_date !== range.from ||
			expected.to_date !== range.to ||
			expected.visitors !== data.metrics.visitors ||
			expected.converted !== (data.conversions?.visitors ?? null))
	)
		return null;
	const series = await read((api) =>
		api.POST("/v1/sites/{id}/query/timeseries", {
			params: { path: { id: q.id } },
			body: { ...body, interval: "day" },
		}),
	);
	if (
		!series.ok ||
		!matches(data, series.data) ||
		series.data.interval !== "day"
	)
		return null;
	const points = series.data.points;
	if (
		points.at(-1)?.label !== range.to ||
		points.some((p, i) => p.label !== shiftDay(range.from, i))
	)
		return null;
	const result = q.money
		? await overviewRevenue(
				q.id,
				{ ...parseRevenueView(q.params), range: { kind: "dates", ...range } },
				"day",
			)
		: null;
	const net =
		result?.ok && matches(data, result.data)
			? netSeries(series.data, result.data)
			: null;
	const check = expected?.revenue?.currencies.find(
		(c) => c.currency === net?.currency,
	);
	const verified =
		!expected ||
		(net &&
			check &&
			check.minor_unit_digits === net.digits &&
			check.net_minor === net.total);
	return {
		data,
		points,
		net: verified ? net : null,
		business:
			verified && net && result?.ok
				? businessSummary(result.data.points, net.currency, net.digits)
				: null,
		unavailable: q.money && (!net || !verified),
	};
}

type Day = RevenueSeries["points"][number];
type DayMoney = Pick<Day, "new_customers" | "purchases"> & {
	currencies: Pick<
		Day["currencies"][number],
		"currency" | "minor_unit_digits" | "gross_revenue" | "refunds"
	>[];
};
export function businessSummary(
	points: DayMoney[],
	currency: string,
	digits: number,
) {
	const totals = { customers: 0, purchases: 0, gross: 0, refunds: 0 };
	for (const p of points) {
		const base = p.currencies.find((c) => c.currency === currency);
		if (!base || base.minor_unit_digits !== digits) return null;
		totals.customers += p.new_customers;
		totals.purchases += p.purchases;
		totals.gross += base.gross_revenue;
		totals.refunds += base.refunds;
		if (!Object.values(totals).every(Number.isSafeInteger)) return null;
	}
	return totals;
}

type Ranking = { rows: Row[]; has_more: boolean };
export function compareGroups(
	a: Ranking,
	b: Ranking,
	measure: (row: Row) => number | null | undefined,
) {
	const index = (data: Ranking) => {
		const rows = new Map(data.rows.map((r) => [r.value, r]));
		return (key: Row["value"]) => {
			const r = rows.get(key);
			// Only a complete count ranking supplies evidence for zero.
			return r ? (measure(r) ?? null) : data.has_more ? null : 0;
		};
	};
	const prior = index(a),
		current = index(b);
	const labels = new Set([...a.rows, ...b.rows].map((r) => r.value));
	return Array.from(labels, (value) => {
		const before = prior(value),
			after = current(value);
		return {
			value,
			before,
			after,
			delta: before != null && after != null ? after - before : null,
		};
	});
}
export type Period = NonNullable<Awaited<ReturnType<typeof loadPeriod>>>;
