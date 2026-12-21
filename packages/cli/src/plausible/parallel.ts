import { isSlug } from "@folkstats/core";
import { answer } from "../client.js";
import { type CommandContext, UsageError } from "../command.js";
import { object, reader } from "./http.js";
import { localDays, warnings } from "./plan.js";
import { count, day } from "./reports.js";
import { finish, type Reason, type Result, setup } from "./verify.js";

type Setup = ReturnType<typeof setup>;
function tolerance(value: unknown, limit = Number.MAX_SAFE_INTEGER) {
	if (
		typeof value !== "string" ||
		!/^(0|[1-9][0-9]*)$/.test(value) ||
		!count(Number(value)) ||
		Number(value) > limit
	)
		throw new UsageError(
			"Set both absolute count tolerances and the source share tolerance in basis points (0 to 10000).",
		);
	return Number(value);
}
const same = (a: unknown, b: unknown) =>
	JSON.stringify(a) === JSON.stringify(b);
type Ranking = { name: string; visitors: number }[];
// Fail closed at a tied boundary. Neither tool can claim that a sixth
// source with the same count is outside the agreed top five.
function ranked(rows: Ranking, total: number) {
	return (
		rows.length > 0 &&
		rows.length <= 6 &&
		new Set(rows.map((r) => r.name)).size === rows.length &&
		rows.every(
			(r, i) =>
				typeof r.name === "string" &&
				!!r.name.trim() &&
				count(r.visitors) &&
				r.visitors > 0 &&
				r.visitors <= total &&
				(!i || r.visitors <= (rows[i - 1]?.visitors ?? 0)),
		) &&
		(rows.length !== 6 || rows[4]?.visitors !== rows[5]?.visitors)
	);
}
async function provider(ctx: CommandContext, p: Setup, days: string[]) {
	const { read } = reader(p.base, p.key, ctx.provider);
	const identity = await read(`/api/v1/sites/${encodeURIComponent(p.site)}`);
	if ("problem" in identity || identity.data.domain !== p.site)
		return "source_unavailable";
	if (identity.data.timezone !== p.zone) return "stale";
	const range: [string, string] = [p.from, p.to];
	async function query(dimensions: string[], limit: number) {
		const group = dimensions[0] === "visit:source";
		const request = {
			site_id: p.site,
			date_range: range,
			metrics: group ? ["visitors"] : ["visitors", "pageviews"],
			dimensions,
			filters: [],
			include: { imports: false, total_rows: true },
			pagination: { limit, offset: 0 },
			order_by:
				dimensions[0] === "time:day"
					? [["time:day", "asc"]]
					: [["visitors", "desc"]],
		};
		const reply = await read("/api/v2/query", request);
		if ("problem" in reply)
			return reply.problem === "unsupported"
				? "unsupported"
				: "source_unavailable";
		const { query: echo, meta, results } = reply.data;
		if (
			!object(echo) ||
			!object(meta) ||
			!Array.isArray(results) ||
			warnings(meta) ||
			(meta.imports_included ?? false) !== false ||
			echo.site_id !== p.site ||
			!localDays(echo.date_range, { range, zone: p.zone }) ||
			!same(echo.metrics, request.metrics) ||
			!same(echo.dimensions, dimensions) ||
			!same(echo.filters, []) ||
			!same(echo.order_by, request.order_by) ||
			(echo.pagination !== undefined &&
				(!object(echo.pagination) ||
					echo.pagination.limit !== limit ||
					echo.pagination.offset !== 0)) ||
			!count(meta.total_rows) ||
			results.length !== Math.min(limit, meta.total_rows) ||
			(!group && meta.total_rows !== limit) ||
			!results.every(
				(r) =>
					object(r) &&
					Array.isArray(r.dimensions) &&
					r.dimensions.length === dimensions.length &&
					Array.isArray(r.metrics) &&
					r.metrics.length === request.metrics.length &&
					r.metrics.every(count),
			)
		)
			return "incomplete";
		return results as { dimensions: string[]; metrics: number[] }[];
	}
	const totals = await query([], 1);
	if (typeof totals === "string") return totals;
	const daily = await query(["time:day"], 7);
	if (typeof daily === "string") return daily;
	const sources = await query(["visit:source"], 6);
	if (typeof sources === "string") return sources;
	const [visitors, pageviews] = totals[0]?.metrics ?? [];
	const rows = sources.map((r) => ({
		name: r.dimensions[0] ?? "",
		visitors: r.metrics[0] ?? 0,
	}));
	if (
		!visitors ||
		!pageviews ||
		!ranked(rows, visitors) ||
		daily.some(
			(r, i) =>
				r.dimensions[0] !== days[i] ||
				!r.metrics[0] ||
				!r.metrics[1] ||
				r.metrics[0] > visitors,
		) ||
		daily.reduce((n, r) => n + (r.metrics[0] ?? 0), 0) < visitors ||
		daily.reduce((n, r) => n + (r.metrics[1] ?? 0), 0) !== pageviews
	)
		return "incomplete";
	return { visitors, pageviews, rows };
}

// Check the actual UTC boundaries, including a possible offset change
// during the week. Refuse ambiguous or skipped local midnights.
function midnight(value: string, expected: string, zone: string) {
	const ms = Date.parse(value);
	if (
		!Number.isFinite(ms) ||
		new Date(ms).toISOString() !== value ||
		ms % 1000 !== 0
	)
		return false;
	const local = new Intl.DateTimeFormat("en-CA", {
		timeZone: zone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	});
	const time = new Intl.DateTimeFormat("en-GB", {
		timeZone: zone,
		timeStyle: "medium",
		hourCycle: "h23",
	});
	return (
		local.format(ms) === expected &&
		local.format(ms - 1) !== expected &&
		time.format(ms) === "00:00:00"
	);
}
async function native(p: Setup, days: string[], target: string) {
	const { id, api, from, to } = p;
	const params = { path: { id } };
	const site = await answer(api.GET("/v1/sites/{id}", { params }));
	if (
		site.id !== id ||
		site.slug !== target ||
		site.time_zone !== p.zone ||
		site.archived_at !== null
	)
		return null;
	const common = {
		range: { from, to },
		history: "native" as const,
		filters: [
			{ dimension: "kind" as const, operator: "eq" as const, value: "person" },
		],
	};
	const body = {
		...common,
		compare: false,
		metrics: ["visitors", "pageviews"] as ("visitors" | "pageviews")[],
	};
	const totals = await answer(
		api.POST("/v1/sites/{id}/query/totals", { params, body }),
	);
	const series = await answer(
		api.POST("/v1/sites/{id}/query/timeseries", {
			params,
			body: { ...body, interval: "day" },
		}),
	);
	const groups = await answer(
		api.POST("/v1/sites/{id}/query/breakdown", {
			params,
			body: {
				...common,
				dimension: "source",
				metrics: ["visitors"],
				direction: "desc",
				limit: 6,
				offset: 0,
			},
		}),
	);
	for (const response of [totals, series, groups]) {
		const { range, history, freshness } = response;
		if (
			response.site_id !== id ||
			range.time_zone !== p.zone ||
			range.from_date !== from ||
			range.to_date !== to ||
			!midnight(range.from, from, p.zone) ||
			!midnight(
				range.to,
				new Date(Date.parse(to) + 86400000).toISOString().slice(0, 10),
				p.zone,
			) ||
			!["fresh", "stale"].includes(freshness.state) ||
			!freshness.last_event_at ||
			!(Date.parse(freshness.as_of) >= Date.parse(range.to)) ||
			!(Date.parse(freshness.last_event_at) >= Date.parse(range.from)) ||
			history?.mode !== "native" ||
			history.dataset_id !== null ||
			history.unsupported.length ||
			history.days.length !== 7 ||
			!history.days.every(
				(d, i) =>
					d.date === days[i] &&
					d.origin === "native" &&
					d.coverage === "native" &&
					!d.reason,
			)
		)
			return null;
	}
	const { visitors, pageviews } = totals.metrics;
	const rows = groups.rows.map((r) => ({
		name: r.value ?? "",
		visitors: r.metrics.visitors ?? 0,
	}));
	if (
		!count(visitors) ||
		!count(pageviews) ||
		!visitors ||
		!pageviews ||
		series.interval !== "day" ||
		series.points.length !== 7 ||
		series.points.some(
			(d, i) =>
				d.label !== days[i] ||
				!count(d.metrics.visitors) ||
				!d.metrics.visitors ||
				d.metrics.visitors > visitors ||
				!count(d.metrics.pageviews) ||
				!d.metrics.pageviews,
		) ||
		series.points.reduce((n, r) => n + (r.metrics.visitors ?? 0), 0) <
			visitors ||
		series.points.reduce((n, r) => n + (r.metrics.pageviews ?? 0), 0) !==
			pageviews ||
		groups.dimension !== "source" ||
		groups.offset !== 0 ||
		groups.limit !== 6 ||
		typeof groups.has_more !== "boolean" ||
		(groups.has_more && rows.length !== 6) ||
		!ranked(rows, visitors)
	)
		return null;
	return { visitors, pageviews, rows };
}

export async function parallel(ctx: CommandContext) {
	const p = setup(ctx);
	const { target, "decided-on": decision } = ctx.values;
	const today = new Intl.DateTimeFormat("en-CA", {
		timeZone: p.zone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(new Date());
	if (
		typeof target !== "string" ||
		!isSlug(target) ||
		!day(decision) ||
		decision >= p.from ||
		p.to >= today ||
		Date.parse(p.to) - Date.parse(p.from) !== 6 * 86400000
	)
		throw new UsageError(
			"Record thresholds before the first local day. Give --decided-on, --target and seven closed local days.",
		);
	const toleranceByMetric = {
		visitors: tolerance(ctx.values["visitors-tolerance"]),
		pageviews: tolerance(ctx.values["pageviews-tolerance"]),
	};
	const bps = tolerance(ctx.values["source-share-bps"], 10000);
	const days = Array.from({ length: 7 }, (_, i) =>
		new Date(Date.parse(p.from) + i * 86400000).toISOString().slice(0, 10),
	);
	const result: Result = {
		scope: "parallel",
		from: p.from,
		to: p.to,
		decided_on: decision,
		reports: {},
	};
	const baseline = await provider(ctx, p, days);
	if (typeof baseline === "string") return finish(ctx, result, baseline);
	const observed = await native(p, days, target).catch(() => null);
	if (!observed) return finish(ctx, result, "native_unavailable");
	let reason: Reason = "match";
	for (const m of ["visitors", "pageviews"] as const) {
		const match = Math.abs(baseline[m] - observed[m]) <= toleranceByMetric[m];
		result.reports[m] = {
			baseline: baseline[m],
			native: observed[m],
			status: match ? "match" : "different",
			tolerance: toleranceByMetric[m],
		};
		if (!match) reason = "outside_tolerance";
	}
	const left = baseline.rows.slice(0, 5),
		right = observed.rows.slice(0, 5);
	let matches = 0;
	for (const row of left) {
		const other = right.find((r) => r.name === row.name);
		if (!other) continue;
		// Cross multiply whole counts so a rounded share cannot pass.
		const gap =
			BigInt(row.visitors) * BigInt(observed.visitors) -
			BigInt(other.visitors) * BigInt(baseline.visitors);
		if (
			(gap < 0n ? -gap : gap) * 10000n <=
			BigInt(bps) * BigInt(observed.visitors) * BigInt(baseline.visitors)
		)
			matches++;
	}
	const pass = matches === left.length && matches === right.length;
	result.reports.sources = {
		baseline: left.length,
		native: right.length,
		rows: matches,
		tolerance: bps,
		status: pass ? "match" : "different",
	};
	if (!pass) reason = "outside_tolerance";
	finish(ctx, result, reason);
}
