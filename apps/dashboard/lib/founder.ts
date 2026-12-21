import type { BreakdownAnswer, TotalsAnswer, TotalsQuery } from "./api/server";
import { formatInZone, formatNumber } from "./format";
import { read } from "./overview";
import {
	kindFilter,
	parseFilters,
	parseRangeChoice,
	selectedKinds,
	shellParams,
} from "./query-state";
import { revenueScope } from "./revenue-view";
import type { SiteLookup } from "./sites";

export type Site = Extract<SiteLookup, { status: "found" }>;
export type Dates = { from: string; to: string };
export type Row = BreakdownAnswer["rows"][number];

export function shiftDay(day: string, by: number) {
	const d = new Date(day);
	d.setUTCDate(d.getUTCDate() + by);
	return d.toISOString().slice(0, 10);
}
// Calendar labels, not elapsed hours. Either period may span a clock change.
export function previousDates({ from, to }: Dates): Dates {
	const days = (Date.parse(to) - Date.parse(from)) / 86400000 + 1;
	return { from: shiftDay(from, -days), to: shiftDay(from, -1) };
}
export function question(site: Site, query: URLSearchParams) {
	const params = shellParams(query);
	const today =
		formatInZone(new Date().toISOString(), site.timeZone)?.slice(0, 10) ??
		new Date().toISOString().slice(0, 10);
	if (!params.has("from") && !params.has("range")) {
		params.set("from", shiftDay(today, -7));
		params.set("to", shiftDay(today, -1));
	}
	const range = parseRangeChoice(params);
	const kinds = selectedKinds(params, site.defaultKinds);
	const filters = parseFilters(params);
	// Filtering the current report keeps its local choices. Links to other
	// reports start with just the shared dates and audience in params.
	const controls = new URLSearchParams(params);
	for (const key of [
		"funnel",
		"marker",
		"movement",
		"by",
		"step",
		"focus",
		"entry",
		"channel",
		"rank",
	]) {
		const value = query.get(key);
		if (value !== null) controls.set(key, value);
	}
	const scope = revenueScope(controls, site.defaultKinds);
	const privacy = site.analyticsMode === "privacy";
	const money = !privacy && !scope.unsupported.length;
	const dates =
		range.kind === "dates"
			? { from: range.from, to: range.to }
			: range.preset === "yesterday"
				? { from: shiftDay(today, -1), to: shiftDay(today, -1) }
				: {
						from: shiftDay(today, 1 - (parseInt(range.preset, 10) || 1)),
						to: today,
					};
	return {
		site,
		id: site.id,
		slug: site.site.slug,
		params,
		controls,
		query,
		today,
		range,
		dates,
		prior: previousDates(dates),
		kinds,
		filters,
		scope,
		privacy,
		money,
		where: [...filters, ...kindFilter(kinds)],
	};
}
export type Question = ReturnType<typeof question>;
export function aligned(
	q: Question,
	dates: Dates,
	a: Pick<TotalsAnswer, "site_id" | "range">,
) {
	return (
		a.site_id === q.id &&
		a.range.time_zone === q.site.timeZone &&
		a.range.from_date === dates.from &&
		a.range.to_date === dates.to
	);
}
export async function breakdown(
	q: Question,
	dates: Dates,
	dimension:
		| "channel"
		| "landing_page"
		| "event_name"
		| "source"
		| "utm_campaign"
		| "device"
		| "exit_page",
	where = q.where,
	includeBounce = true,
	limit = dimension === "event_name" ? 100 : 10,
) {
	const events = dimension === "event_name";
	const pages = !where.some((f) => f.dimension === "event_name");
	const sessions =
		includeBounce && pages && !where.some((f) => f.dimension === "page_path");
	// Event and session measures have separate counting rules. Match rows
	// by label only after both queries confirm the same site and calendar.
	async function query(
		metrics: TotalsQuery["metrics"],
		conversions: boolean,
		rowLimit: number,
	) {
		const result = await read((api) =>
			api.POST("/v1/sites/{id}/query/breakdown", {
				params: { path: { id: q.id } },
				body: {
					dimension,
					filters: where,
					range: dates,
					limit: rowLimit,
					offset: 0,
					conversions,
					metrics,
				},
			}),
		);
		return result.ok &&
			aligned(q, dates, result.data) &&
			result.data.dimension === dimension
			? result.data
			: null;
	}
	if (events) return query(["events"], false, limit);
	const data = await query(
		pages ? ["visitors", "pageviews"] : ["visitors", "events"],
		true,
		limit,
	);
	if (!data?.rows.length || !sessions || data.rows.some((r) => r.conversions))
		return data;
	const bounce = await query(["sessions", "bounce_rate"], false, 100);
	if (!bounce) return data;
	const rates = new Map(bounce.rows.map((r) => [r.value, r.metrics]));
	return {
		...data,
		rows: data.rows.map((r) => ({
			...r,
			metrics: { ...r.metrics, ...rates.get(r.value) },
		})),
	};
}
export function rate(v: number | null | undefined) {
	return v == null
		? "–"
		: v.toLocaleString("en-US", { style: "percent", maximumFractionDigits: 2 });
}
export function signed(n: number) {
	return (n > 0 ? "+" : "") + formatNumber(n);
}
export function impact(
	before: number,
	now: number,
	then: number,
	current: number,
) {
	if (before <= 0 || now <= 0) return null;
	const expected = Math.round((then * now) / before);
	if (!Number.isSafeInteger(expected)) return null;
	return { expected, volume: expected - then, rate: current - expected };
}
export function changeCount(label: string, current: number, previous: number) {
	const n = current - previous;
	return n === 0
		? `No change in ${label}`
		: `${formatNumber(Math.abs(n))} ${n > 0 ? "more" : "fewer"} ${Math.abs(n) === 1 ? label.replace(/s$/, "") : label}`;
}

// An explicit slug can be on a later page. Read it directly, even if it is
// missing, so an unavailable primary never silently changes the report.
export function chooseFunnel(
	list: { funnels: { slug: string }[]; next_after: string | null },
	primary: string | undefined,
	requested: string | null,
	after: string | null = null,
) {
	return (
		requested ??
		primary ??
		(!after && !list.next_after && list.funnels.length === 1
			? list.funnels[0]?.slug
			: undefined)
	);
}
