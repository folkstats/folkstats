import { type QueryExecutorProvider, sql } from "kysely";
import { minorUnitDigits } from "../query/currency.js";
import type {
	ComparisonQuery,
	ComparisonResult,
	MarkerComparison,
} from "../query/marker-comparison.js";
import { addDays, localDate } from "../query/range.js";
import type { SeriesQuery } from "./event-store.js";
import { historySeries } from "./pg-history-query.js";
import { convertedVisitors, runFunnel } from "./pg-query.js";
import { paymentWarnings, runRevenueTotals } from "./pg-revenue-query.js";

type Period = MarkerComparison["before"];
type Warning = MarkerComparison["warnings"][number];
const rate = (n: number | null, d: number | null) =>
	n === null || !d ? null : n / d;
const delta = (a: number | null | undefined, b: number | null | undefined) =>
	a == null || b == null ? null : Number(((b - a) * 100).toFixed(6));
function blank(from_date: string, to_date: string): Period {
	return {
		from_date,
		to_date,
		visitors: null,
		converted: null,
		conversion_rate: null,
		empty_days: [],
		missing_days: [],
		imported_days: [],
		funnel: null,
		revenue: null,
	};
}
function question(q: ComparisonQuery, p: Period): SeriesQuery {
	return {
		siteId: q.siteId,
		timeZone: q.timeZone,
		filters: q.filters,
		kinds: q.kinds,
		metrics: ["visitors"],
		interval: "all",
		range: { startDate: p.from_date, endDate: addDays(p.to_date, 1) },
	};
}
// A period distinct is never a sum of daily IDs. Read day coverage
// separately, including when a whole imported period has an exact total.
async function visitors(
	exec: QueryExecutorProvider,
	q: ComparisonQuery,
	p: Period,
	warnings: Set<Warning>,
) {
	const query = question(q, p);
	const total = await historySeries(exec, query, q.history);
	const daily = await historySeries(
		exec,
		{ ...query, interval: "day" },
		q.history,
	);
	p.visitors = total.points[0]?.values.visitors ?? null;
	for (const d of daily.history?.days ?? []) {
		if (d.origin === "imported") p.imported_days.push(d.date);
	}
	for (const point of daily.points) {
		if (point.values.visitors == null) p.missing_days.push(point.label);
		else if (point.values.visitors === 0) p.empty_days.push(point.label);
	}
	if (p.empty_days.length) warnings.add("empty_days");
	if (p.visitors === null || p.missing_days.length)
		warnings.add("missing_coverage");
	sample(p.visitors, warnings);
	return total;
}
function sample(n: number | null, warnings: Set<Warning>) {
	if (n === 0) warnings.add("zero_denominator");
	if (n !== null && n < 30) warnings.add("small_sample");
}
async function native(
	exec: QueryExecutorProvider,
	q: ComparisonQuery,
	p: Period,
	{ from, to }: { from: Date; to: Date },
	warnings: Set<Warning>,
) {
	const query = question(q, p);
	p.converted = await convertedVisitors(exec, query, from, to);
	p.conversion_rate = rate(p.converted, p.visitors);
	if (q.funnel) {
		const { actors } = await runFunnel(exec, {
			...query,
			kinds: q.kinds,
			countingUnit: q.countingUnit,
			funnel: q.funnel,
			dimension: null,
			limit: 1,
			offset: 0,
		});
		const entered = actors[0] ?? 0,
			finished = actors.at(-1) ?? 0;
		sample(entered, warnings);
		p.funnel = { entered, finished, rate: rate(finished, entered) };
	}
	if (q.revenue) {
		const { baseCurrency, mode, touch, filters } = q.revenue;
		const money = {
			siteId: q.siteId,
			timeZone: q.timeZone,
			range: query.range,
			livemode: mode === "live",
			touch,
			filters,
			baseCurrency,
		};
		const totals = await runRevenueTotals(exec, money, from, to);
		if ((await paymentWarnings(exec, money, from, to)).length)
			warnings.add("payment_checks");
		p.revenue = {
			purchases: totals.purchases,
			new_customers: totals.newCustomers,
			customer_rate: rate(totals.newCustomers, p.visitors),
			currencies: totals.money.map(({ currency, net }) => ({
				currency,
				minor_unit_digits: minorUnitDigits(currency),
				net_minor: net,
			})),
		};
	}
}
export async function compareMarker(
	exec: QueryExecutorProvider,
	q: ComparisonQuery,
): Promise<ComparisonResult> {
	const { siteId, marker, revision, timeZone, now, funnel, revenue } = q;
	const {
		rows: [row],
	} = await sql<{
		day: string;
		revision: number;
		time_zone: string;
		base_currency: string;
	}>`
 select (m.occurred_at at time zone s.time_zone)::date::text as day,m.revision,s.time_zone,s.base_currency
 from site_markers m join sites s on m.site_id=s.id
 where m.site_id=${siteId}::uuid and m.id=${marker}::uuid and m.occurred_at is not null and s.archived_at is null
 `.execute(exec);
	if (!row) return "not_found";
	if (
		row.revision !== revision ||
		row.time_zone !== timeZone ||
		(revenue && row.base_currency !== revenue.baseCurrency)
	)
		return "conflict";
	if (funnel) {
		const current =
			await sql`select 1 from funnels where site_id=${siteId}::uuid and slug=${funnel.slug} and revision=${funnel.revision}::uuid`.execute(
				exec,
			);
		if (!current.rows.length) return "conflict";
	}
	const { day } = row;
	const before = blank(addDays(day, -7), addDays(day, -1)),
		after = blank(addDays(day, 1), addDays(day, 7));
	const available_on = addDays(day, 8);
	const overlaps =
		(
			await sql<{ n: number }>`
 select count(*)::float8 as n from site_markers
 where site_id=${siteId}::uuid and id<>${marker}::uuid
 and occurred_at >= (${before.from_date}::date::timestamp at time zone ${timeZone})
 and occurred_at < (${available_on}::date::timestamp at time zone ${timeZone})
 `.execute(exec)
		).rows[0]?.n ?? 0;
	const warnings = new Set<Warning>();
	if (overlaps) warnings.add("overlap");
	if (localDate(now, timeZone) < available_on) warnings.add("incomplete");
	else {
		const a = await visitors(exec, q, before, warnings),
			b = await visitors(exec, q, after, warnings);
		if (before.imported_days.length || after.imported_days.length) {
			warnings.add("imported");
			if (before.imported_days.length + after.imported_days.length < 14)
				warnings.add("coverage_change");
		} else if (!warnings.has("missing_coverage")) {
			await native(exec, q, before, a, warnings);
			await native(exec, q, after, b, warnings);
		}
	}
	return {
		site_id: siteId,
		marker_id: marker,
		revision,
		time_zone: timeZone,
		day,
		available_on,
		overlaps,
		history: q.history.mode,
		revenue: revenue ? { mode: revenue.mode, touch: revenue.touch } : null,
		counting_unit: funnel ? q.countingUnit : null,
		before,
		after,
		warnings: [...warnings],
		changes_pp: {
			conversion: delta(before.conversion_rate, after.conversion_rate),
			funnel: delta(before.funnel?.rate, after.funnel?.rate),
			customer: delta(
				before.revenue?.customer_rate,
				after.revenue?.customer_rate,
			),
		},
	};
}
