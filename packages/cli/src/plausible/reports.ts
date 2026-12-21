import { object, type Problem, type reader } from "./http.js";

type Read = ReturnType<typeof reader>["read"];
type Range = "30d" | [string, string];
type State = Problem | "readable" | "empty" | "missing";
export interface Report {
	status: State;
	imports: "unknown" | "included" | "excluded";
	warning: boolean;
	configured?: boolean | null;
}
export function unknown(status: State = "unobservable"): Report {
	return { status, imports: "unknown", warning: false };
}
export function day(value: unknown): value is string {
	return (
		typeof value === "string" &&
		/^\d{4}-\d\d-\d\d$/.test(value) &&
		Number.isFinite(Date.parse(value)) &&
		new Date(value).toISOString().slice(0, 10) === value
	);
}
function inRange(value: unknown, range: Range | "all"): value is string {
	return (
		day(value) &&
		(typeof range === "string" || (value >= range[0] && value <= range[1]))
	);
}
// Compare calendar days before converting offsets. A DST change can
// give the two local endpoints different offsets in the same response.
function endpoint(value: unknown, end: boolean) {
	if (typeof value !== "string") return;
	if (day(value.slice(0, 10)) && value.length === 10) return value;
	if (!Number.isFinite(Date.parse(value))) return;
	const date = value.slice(0, 10);
	const boundary = end
		? /^T23:59:59(?:\.9+)?(?:Z|[+-]\d\d:\d\d)$/
		: /^T00:00:00(?:\.0+)?(?:Z|[+-]\d\d:\d\d)$/;
	return day(date) && boundary.test(value.slice(10)) ? date : undefined;
}
export function echoedDays(
	value: unknown,
	requested: Range | "all",
): Range | "all" | null {
	if (typeof requested === "string" && requested === value) return requested;
	if (!Array.isArray(value) || value.length !== 2) return null;
	const from = endpoint(value[0], false);
	const to = endpoint(value[1], true);
	if (!from || !to || from > to) return null;
	if (
		Array.isArray(requested) &&
		(requested[0] !== from || requested[1] !== to)
	)
		return null;
	if (
		requested === "30d" &&
		Date.parse(to) - Date.parse(from) !== 29 * 86400000
	)
		return null;
	return [from, to];
}

export function count(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
const totals = ["visitors", "visits", "pageviews"];
export const combinations = {
	page: ["event:page"],
	source: ["visit:source"],
	country: ["visit:country"],
	device: ["visit:device"],
	campaign: ["visit:utm_campaign"],
	country_page: ["visit:country", "event:page"],
	goals: ["event:goal"],
};

interface Probe {
	report: Report;
	first?: string;
	missing?: boolean;
}

export function probes(read: Read, site: string, range: Range) {
	async function v2(
		extra: string[] = [],
		goal?: string,
		history = false,
	): Promise<Probe> {
		const dimensions = ["time:day", ...extra];
		const metrics = goal || extra.includes("event:goal") ? ["events"] : totals;
		const dateRange = history ? "all" : range;
		const query = {
			site_id: site,
			metrics,
			dimensions,
			date_range: dateRange,
			...(goal && { filters: [["is", "event:goal", [goal]]] }),
			include: { imports: true },
			pagination: { limit: 1, offset: 0 },
			order_by: history ? [["time:day", "asc"]] : [[metrics[0], "desc"]],
		};
		const reply = await read("/api/v2/query", query);
		if ("problem" in reply)
			return { report: unknown(reply.problem), missing: reply.missing };
		const { results, query: echo, meta } = reply.data;
		if (!object(echo)) return { report: unknown() };
		const observed = echoedDays(echo.date_range, dateRange);
		if (
			!observed ||
			(echo.pagination !== undefined &&
				(!object(echo.pagination) || echo.pagination.offset !== 0)) ||
			echo.site_id !== site ||
			(history &&
				(!Array.isArray(echo.order_by) ||
					JSON.stringify(echo.order_by[0]) !==
						JSON.stringify(query.order_by[0]))) ||
			JSON.stringify(echo.dimensions) !== JSON.stringify(dimensions) ||
			JSON.stringify(echo.metrics) !== JSON.stringify(metrics) ||
			JSON.stringify(echo.filters === undefined ? [] : echo.filters) !==
				JSON.stringify(query.filters ?? []) ||
			!object(meta) ||
			!Array.isArray(results) ||
			results.length > 1
		)
			return { report: unknown() };
		const report: Report = {
			status: "empty",
			imports:
				meta.imports_included === true
					? "included"
					: meta.imports_included === false
						? "excluded"
						: "unknown",
			warning: Boolean(
				meta.imports_warning ||
					meta.imports_skip_reason ||
					(Array.isArray(meta.warnings) && meta.warnings.length),
			),
		};
		if (!results.length) return { report };
		const row: unknown = results[0];
		if (
			!object(row) ||
			!Array.isArray(row.dimensions) ||
			row.dimensions.length !== dimensions.length ||
			!row.dimensions.every((value) => typeof value === "string") ||
			!inRange(row.dimensions[0], observed) ||
			!Array.isArray(row.metrics) ||
			row.metrics.length !== metrics.length ||
			!row.metrics.every(count)
		)
			return { report: unknown() };
		// A zero-filled first day cannot prove the rest of history is empty.
		if (!row.metrics.some((value) => value > 0))
			return {
				report: history ? { ...report, status: "unobservable" } : report,
			};
		return {
			report: { ...report, status: "readable" },
			first: row.dimensions[0],
		};
	}
	async function legacy(): Promise<Report> {
		const params = new URLSearchParams({
			site_id: site,
			interval: "day",
			metrics: totals.join(","),
			with_imported: "false",
			...(range === "30d"
				? { period: range }
				: { period: "custom", date: range.join(",") }),
		});
		const reply = await read(`/api/v1/stats/timeseries?${params}`);
		if ("problem" in reply) return unknown(reply.problem);
		const rows = reply.data.results;
		if (
			!Array.isArray(rows) ||
			!rows.every(
				(row) =>
					object(row) &&
					inRange(row.date, range) &&
					totals.every((metric) => count(row[metric])),
			)
		)
			return unknown();
		return {
			...unknown(
				rows.some((row) => totals.some((metric) => row[metric] > 0))
					? "readable"
					: "empty",
			),
			imports: "excluded",
		};
	}
	return { v2, legacy };
}

/** The first catalogue page proves presence, but only a complete list
 * proves absence. Never print labels or use a returned label in a query. */
export async function catalogue(read: Read, site: string) {
	const reply = await read(
		`/api/v1/sites/goals?${new URLSearchParams({ site_id: site })}`,
	);
	const names = new Set<string>();
	let complete = false;
	let status: State = "unobservable";
	if ("problem" in reply) status = reply.problem;
	else {
		const { goals, meta } = reply.data;
		if (
			Array.isArray(goals) &&
			goals.every(
				(goal) =>
					object(goal) &&
					typeof goal.display_name === "string" &&
					goal.display_name.length > 0,
			)
		) {
			for (const goal of goals) names.add(goal.display_name);
			complete = object(meta) && meta.after === null && meta.before === null;
			status = names.size ? "readable" : "empty";
		}
	}
	return {
		status,
		complete,
		configured: (name: string) =>
			names.has(name) ? true : complete ? false : null,
	};
}
