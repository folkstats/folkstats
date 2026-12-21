import { type QueryExecutorProvider, sql } from "kysely";
import {
	LIMITS,
	type LocalDateRange,
	type Metric,
	type MetricValues,
} from "../query/definitions.js";
import {
	type Grain,
	type HistoryColumn,
	type HistoryEvidence,
	type HistoryRequest,
	historyGrain,
	type Reason,
} from "../query/history.js";
import { addDays } from "../query/range.js";
import type {
	BreakdownQuery,
	BreakdownResult,
	SeriesPoint,
	SeriesQuery,
	SeriesResult,
} from "./event-store.js";
import { allocationDeclared } from "./pg-history-store.js";
import {
	buckets,
	latestOfSite,
	nativeCounts,
	resolveRange,
	runBreakdown,
	runSeries,
} from "./pg-query.js";

type Query = SeriesQuery | BreakdownQuery;
type Day = HistoryEvidence["days"][number];
interface Revision {
	id: string;
	source: string;
	api: "v1" | "v2";
	first: string;
	last: string;
	cutoff: string;
	matches: boolean;
}
interface Slice {
	report: string;
	date: string;
	coverage: "complete" | "empty";
	imports: Day["imports"];
}
interface Selection {
	history: HistoryEvidence;
	imported: LocalDateRange | null;
	native: LocalDateRange | null;
	grain: Grain | null;
	merged: Set<string>;
}

function unavailable(history: HistoryEvidence, metric: Metric, reason: Reason) {
	if (
		!history.unsupported.some((u) => u.metric === metric && u.reason === reason)
	)
		history.unsupported.push({ metric, reason });
}

/** One active pointer on the read transaction's snapshot. A matching
 * zone and target are necessary even after activation. Fail closed if
 * a stale selection exists. A native request never needs this lookup. */
async function select(
	exec: QueryExecutorProvider,
	q: Query,
	request: HistoryRequest,
): Promise<Selection> {
	const { mode } = request,
		{ startDate, endDate } = q.range;
	const rev =
		mode === "native"
			? undefined
			: (
					await sql<Revision>`
 select d.id,d.source,d.api,d.first_day::text as first,d.last_day::text as last,d.cutoff::text as cutoff,
 (s.time_zone=d.zone and d.zone=${q.timeZone} and s.archived_at is null and (d.target is null or d.target=s.slug)) as matches
 from history_active a join history_datasets d on d.site_id=a.site_id and a.dataset_id=d.id
 join sites s on s.id=a.site_id where a.site_id=${q.siteId}
 `.execute(exec)
				).rows[0];
	const cut =
		mode === "imported" || rev?.matches === false
			? endDate
			: (rev?.cutoff ?? startDate);
	const imported =
		startDate < cut
			? { startDate, endDate: cut.localeCompare(endDate) < 0 ? cut : endDate }
			: null;
	const native =
		endDate > cut
			? {
					startDate: startDate.localeCompare(cut) > 0 ? startDate : cut,
					endDate,
				}
			: null;
	const history: HistoryEvidence = {
		mode,
		dataset_id: rev?.id ?? null,
		source: rev?.source ?? null,
		api: rev?.api ?? null,
		cutoff: rev?.cutoff ?? null,
		days: [],
		unsupported: [],
		components: [],
	};
	const match = historyGrain(q, request);
	let grain = typeof match === "string" ? null : match;
	let problem: Reason | undefined;
	const slices = new Map<string, Slice>();
	if (imported) {
		if (!rev) problem = "no_revision";
		else if (!rev.matches) problem = "stale_revision";
		else if (typeof match === "string") problem = match;
		else {
			const exact =
				match.report === "day" &&
				"interval" in q &&
				q.interval === "all" &&
				imported.startDate === rev.first &&
				imported.endDate === addDays(rev.last, 1);
			const rows = await sql<Slice>`
    select report,day::text as date,coverage,imports from history_slices
    where site_id=${q.siteId} and dataset_id=${rev.id}
    and day>=${imported.startDate}::date and day<${imported.endDate}::date
    and report=any(${exact ? ["total", "day"] : [match.report]}::text[])
    and coverage in ('complete','empty')
   `.execute(exec);
			const total = rows.rows.find(
				(r) => r.report === "total" && r.date === rev.first,
			);
			if (total) {
				grain = { ...match, report: "total" };
				for (let d = startDate; d < imported.endDate; d = addDays(d, 1))
					slices.set(d, total);
			} else for (const row of rows.rows) slices.set(row.date, row);
		}
	}
	for (let date = startDate; date < endDate; date = addDays(date, 1)) {
		if (date >= cut) {
			history.days.push({
				date,
				origin: "native",
				coverage: "native",
				report: null,
				imports: null,
			});
			continue;
		}
		const slice = slices.get(date);
		history.days.push({
			date,
			origin: "imported",
			report: grain?.report ?? null,
			coverage: slice?.coverage ?? "missing",
			imports: slice?.imports ?? null,
			...(slice ? {} : { reason: problem ?? "missing_coverage" }),
		});
	}
	// The native placement event carries stable IDs. Even if some
	// clicks happen to have a destination, others need not have one.
	// Do not filter them out of a mixed total or ranking.
	if (
		imported &&
		native &&
		grain?.report === "page_destination" &&
		(grain.group === 2 || grain.filters.some((f) => f.index === 2))
	) {
		for (const d of history.days)
			if (d.origin === "native") {
				d.reason = "unsupported_dimension";
				d.coverage = "missing";
			}
		for (const m of q.metrics) unavailable(history, m, "unsupported_dimension");
	}
	const selection: Selection = {
		history,
		imported,
		native,
		grain: problem ? null : grain,
		merged: new Set(),
	};
	if (imported && selection.grain?.mapped) {
		history.allocation = "mapped_only";
		const g = selection.grain;
		// Different aliases and different historical destinations can
		// collapse to a single public code. Distincts for such a bucket
		// cannot be recovered. An absent mapping is not a measured zero.
		const allocation = new Map<string, boolean>();
		if (await allocationDeclared(exec, q.siteId, g.action, g.action)) {
			const dim = g.group === null ? sql`null::text` : column(g.group);
			const evidence = await sql<{ date: string; merged: boolean }>`
			 select day::text as date,bool_or(n>1) as merged from (
				select day,${dim} as dim,count(*) as n ${rowsOf(q, selection, g, imported)}
				group by 1,2
			 ) groups_by_day group by day
			`.execute(exec);
			for (const row of evidence.rows) allocation.set(row.date, row.merged);
		}
		for (const day of history.days) {
			if (day.origin === "native" || day.reason) continue;
			if (!allocation.has(day.date)) {
				day.reason = "unmapped_property";
				day.coverage = "missing";
			} else if (allocation.get(day.date)) selection.merged.add(day.date);
		}
	}
	return selection;
}

function column(index: HistoryColumn) {
	if (index === "page_id") return sql`page_id`;
	if (index === "link_id") return sql`link_id`;
	return sql`labels[${index}::int]`;
}

function rowsOf(
	q: Query,
	selection: Selection,
	grain: Grain,
	range: LocalDateRange,
) {
	const where = [
		sql`site_id=${q.siteId}::uuid and dataset_id=${selection.history.dataset_id}::uuid`,
		sql`report=${grain.report} and day>=${range.startDate}::date and day<${range.endDate}::date`,
		...grain.filters.map((f) => sql`${column(f.index)}=${f.value}`),
		...(grain.mapped && grain.action ? [sql`link_id is not null`] : []),
	];
	return sql`from history_values where ${sql.join(where, sql` and `)}`;
}

interface Counts {
	events: string | null;
	pageviews: string | null;
	visitors: string | null;
}

function unsupported(
	metric: Metric,
	g: Grain,
	distinct: boolean,
): Reason | undefined {
	if (metric === "visitors")
		return g.distinct && distinct ? undefined : "distinct_scope";
	if (metric === (g.action ? "events" : "pageviews")) return undefined;
	return "unsupported_metric";
}

function checkedCount(history: HistoryEvidence, metric: Metric, n: number) {
	if (Number.isSafeInteger(n)) return n;
	unavailable(history, metric, "unsafe_sum");
	return null;
}

function component(
	history: HistoryEvidence,
	origin: Day["origin"],
	range: LocalDateRange,
	metrics: MetricValues,
) {
	history.components.push({
		origin,
		from_date: range.startDate,
		to_date: addDays(range.endDate, -1),
		metrics,
	});
}

/** Group only compatible counts. A distinct column is read only when
 * one exact daily label tuple (or one period row) answers the question. */
async function importPoints(
	exec: QueryExecutorProvider,
	q: SeriesQuery,
	s: Selection,
	range: LocalDateRange,
) {
	const { history, grain } = s;
	const { from, to } = await resolveRange(exec, q.timeZone, range);
	const bucketsSql = buckets(q.interval, q.timeZone, range, from, to);
	const dates = (
		await sql<{
			start_at: Date;
			end_at: Date;
			label: string;
		}>`select * from (${bucketsSql}) b order by start_at`.execute(exec)
	).rows;
	const counts = new Map<string, Counts>();
	if (grain) {
		const read = await sql<Counts & { date: string }>`
  select day::text as date,sum(events) as events,sum(pageviews) as pageviews,max(visitors) as visitors
  ${rowsOf(q, s, grain, range)} group by day
  `.execute(exec);
		for (const row of read.rows) counts.set(row.date, row);
	}
	const days = history.days.filter((d) => d.origin === "imported");
	// The selected goals are a subset of the site's goals. Absence of a
	// requested name does not prove that the name had zero occurrences.
	if (grain?.report === "goal")
		for (const day of days)
			if (!counts.has(day.date)) {
				day.coverage = "missing";
				day.reason = "missing_coverage";
			}
	const byDate = new Map(days.map((d) => [d.date, d]));
	const points: SeriesPoint[] = [];
	for (const bucket of dates) {
		const date = bucket.label.slice(0, 10);
		const all = q.interval === "all";
		const missing = all
			? days.find((d) => d.reason)?.reason
			: byDate.get(date)?.reason;
		const values: MetricValues = {};
		for (const metric of q.metrics) {
			const reason =
				missing ??
				(grain
					? unsupported(
							metric,
							grain,
							(!all || days.length === 1 || grain.report === "total") &&
								!s.merged.has(date),
						)
					: "missing_coverage");
			if (reason) {
				values[metric] = null;
				unavailable(history, metric, reason);
			} else if (
				metric === "visitors" ||
				metric === "pageviews" ||
				metric === "events"
			) {
				let n = 0;
				if (all && metric !== "visitors") {
					for (const row of counts.values()) n += Number(row[metric]);
				} else n = Number(counts.get(date)?.[metric] ?? 0);
				values[metric] = checkedCount(history, metric, n);
			}
		}
		points.push({
			start: bucket.start_at,
			end: bucket.end_at,
			label: bucket.label,
			values,
		});
	}
	return { from, to, points };
}

export async function historySeries(
	exec: QueryExecutorProvider,
	q: SeriesQuery,
	request: HistoryRequest,
): Promise<SeriesResult> {
	const s = await select(exec, q, request);
	const { history, imported, native } = s;
	if (!imported) {
		const result = await runSeries(exec, q);
		if (q.interval === "all")
			component(history, "native", q.range, result.points[0]?.values ?? {});
		return { ...result, history };
	}
	const past = await importPoints(exec, q, s, imported);
	if (q.interval === "all")
		component(history, "imported", imported, past.points[0]?.values ?? {});
	if (!native)
		return { ...past, history, ...(await latestOfSite(exec, q.siteId)) };
	const current = await runSeries(exec, { ...q, range: native });
	if (history.days.some((d) => d.origin === "native" && d.reason)) {
		for (const point of current.points)
			for (const m of q.metrics) point.values[m] = null;
	}
	const result = { ...current, from: past.from, history };
	if (q.interval !== "all")
		return { ...result, points: [...past.points, ...current.points] };
	const before = past.points[0],
		after = current.points[0];
	if (!before || !after) throw new Error("Missing period.");
	component(history, "native", native, after.values);
	const values: MetricValues = {};
	for (const metric of q.metrics) {
		const a = before.values[metric],
			b = after.values[metric];
		if (metric === "visitors") unavailable(history, metric, "distinct_scope");
		values[metric] =
			(metric === "pageviews" || metric === "events") && a != null && b != null
				? checkedCount(history, metric, a + b)
				: null;
	}
	return { ...result, points: [{ ...before, end: after.end, values }] };
}

export async function historyBreakdown(
	exec: QueryExecutorProvider,
	q: BreakdownQuery,
	request: HistoryRequest,
): Promise<BreakdownResult> {
	const s = await select(exec, q, request);
	const { history, imported, native, grain } = s;
	if (!imported) return { ...(await runBreakdown(exec, q)), history };
	const { from, to } = await resolveRange(exec, q.timeZone, q.range);
	const result = {
		from,
		to,
		history,
		rows: [],
		hasMore: false,
		...(await latestOfSite(exec, q.siteId)),
	};
	const gap = history.days.find((d) => d.reason)?.reason;
	for (const metric of q.metrics) {
		const reason =
			gap ??
			(grain
				? unsupported(
						metric,
						grain,
						history.days.length === 1 && s.merged.size === 0,
					)
				: "missing_coverage");
		if (reason) unavailable(history, metric, reason);
	}
	// Without the ranking metric or any measurable column a partial
	// top list would be misleading. A missing day invalidates all ranks.
	const supported = q.metrics.filter(
		(m) => !history.unsupported.some((u) => u.metric === m),
	);
	if (
		!grain?.group ||
		supported.length === 0 ||
		(q.sortBy !== "value" && !supported.includes(q.sortBy))
	)
		return result;
	const historic = sql`select ${column(grain.group)} as dim,pageviews,events,visitors ${rowsOf(q, s, grain, imported)}`;
	const source = native
		? sql`${historic} union all ${nativeCounts(q, (await resolveRange(exec, q.timeZone, native)).from, to)}`
		: historic;
	const dir = q.direction === "asc" ? sql`asc` : sql`desc`;
	const order =
		q.sortBy === "value"
			? sql`dim collate "C" ${dir} nulls last`
			: sql`${q.sortBy === "visitors" ? sql`visitors` : q.sortBy === "events" ? sql`events` : sql`pageviews`} ${dir} nulls last, dim collate "C" asc nulls last`;
	const offset = Math.max(0, Math.min(q.offset, LIMITS.maxBreakdownRows));
	const take = Math.min(
		Math.max(1, q.limit),
		LIMITS.maxPageSize,
		LIMITS.maxBreakdownRows - offset,
	);
	const grouped = await sql<Counts & { dim: string | null }>`
 select dim,sum(pageviews) as pageviews,sum(events) as events,max(visitors) as visitors
 from (${source}) combined ${grain.group === "link_id" ? sql`where dim is not null` : sql``} group by dim order by ${order}
 limit ${take + 1}::int offset ${offset}::int`.execute(exec);
	const rows = grouped.rows.slice(0, take).map((row) => {
		const values: MetricValues = {};
		for (const metric of q.metrics) {
			values[metric] =
				supported.includes(metric) &&
				(metric === "events" || metric === "pageviews" || metric === "visitors")
					? checkedCount(history, metric, Number(row[metric]))
					: null;
		}
		return { value: row.dim, values };
	});
	return {
		...result,
		rows,
		hasMore:
			grouped.rows.length > take && offset + take < LIMITS.maxBreakdownRows,
	};
}
