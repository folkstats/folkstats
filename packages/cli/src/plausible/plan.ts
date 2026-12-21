import { createHash } from "node:crypto";
import {
	type HistoryLabel,
	historicalDestination,
	isHistoryLabel,
	isSlug,
	isTimeZone,
	privacyHistoryLabelAllowed,
} from "@folkstats/core";
import { type CommandContext, UsageError } from "../command.js";
import { object, type Problem, reader } from "./http.js";
import { allocate, localMapping } from "./mapping.js";
import { options, outbound } from "./options.js";
import { count, day, echoedDays } from "./reports.js";

const dimensions = {
	page: "event:page",
	source: "visit:source",
	country: "visit:country",
	device: "visit:device",
	campaign: "visit:utm_campaign",
	destination: "event:props:url",
};
type Dimension = keyof typeof dimensions;
const shapes = {
	day: [],
	total: [],
	page: ["page"],
	source: ["source"],
	country: ["country"],
	device: ["device"],
	campaign: ["campaign"],
	page_source: ["page", "source"],
	page_country: ["page", "country"],
	page_device: ["page", "device"],
	page_campaign: ["page", "campaign"],
	page_destination: ["page", "destination"],
	goal: [],
} as const satisfies Record<string, readonly Dimension[]>;
type Shape = keyof typeof shapes;

type Read = ReturnType<typeof reader>["read"];
type Status =
	| Problem
	| "missing"
	| "unverified_goal"
	| "invalid"
	| "incomplete"
	| "warning"
	| "changed"
	| "unsafe"
	| "imports_mismatch"
	| "zone_mismatch"
	| "identity"
	| "complete"
	| "empty"
	| "sparse";
type Values =
	| { visitors: number; visits: number; pageviews: number }
	| { events: number; visitors: number };
type Row = Values & {
	day: string | null;
	labels: string[];
	page_id?: string;
	link_id?: string;
};
export type HistoricalReport = {
	shape: Shape;
	from: string;
	to: string;
	rows: Row[];
	status: Status;
	missing_days: number;
};
const PAGE = 100;
const MAX_REQUESTS = 200;
const traffic = ["visitors", "visits", "pageviews"];

function validate(context: Preview) {
	const { base, site, range, zone, key, goals } = options(context);
	const { target, cutoff, imports } = context.values;
	if (!isHistoryLabel("destination", `${site}/`))
		throw new UsageError(
			"Use a public lowercase domain that meets the historical label limits.",
		);
	if (typeof target !== "string" || !isSlug(target) || target.includes(key))
		throw new UsageError("Supply the destination site's slug with --target.");
	if (!zone || range === "30d" || !day(cutoff))
		throw new UsageError("Supply --time-zone, --from, --to and --cutoff.");
	if (imports !== "include" && imports !== "exclude")
		throw new UsageError("Choose --imports include or --imports exclude.");
	if (
		new Set(goals).size !== goals.length ||
		goals.some((goal) => !isHistoryLabel("goal", goal))
	)
		throw new UsageError(
			"Choose distinct public goal names that meet the historical label limits.",
		);
	const today = new Intl.DateTimeFormat("en-CA", {
		timeZone: zone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(new Date());
	if (range[0] < "2000-01-01")
		throw new UsageError("Start history on or after 2000-01-01.");
	if (range[1] >= cutoff || cutoff > today)
		throw new UsageError(
			"Use closed local days before --cutoff. The cutoff cannot be later than today.",
		);
	return {
		base,
		site,
		range,
		zone,
		key,
		goals,
		target,
		cutoff,
		imports: imports === "include",
	};
}
type Plan = ReturnType<typeof validate>;

function label(kind: HistoryLabel, value: string, key: string) {
	if (value.includes(key)) return;
	if (kind === "destination") return historicalDestination(value);
	else if (!value && kind !== "page") value = "(none)";
	return isHistoryLabel(kind, value) ? value : undefined;
}

export function warnings(meta: Record<string, unknown>) {
	return Object.entries(meta).some(
		([key, value]) =>
			/warning|skip_reason|sampled|truncated|partial/i.test(key) &&
			Boolean(value) &&
			!(Array.isArray(value) && value.length === 0) &&
			!(object(value) && Object.keys(value).length === 0),
	);
}
function same(a: unknown, b: unknown) {
	return JSON.stringify(a) === JSON.stringify(b);
}

// For date-only echoes the Sites API establishes the reporting zone.
// A resolved timestamp must also use the offset in force at that instant.
// The two ends may differ when the range crosses a clock change.
export function localDays(value: unknown, p: Pick<Plan, "zone" | "range">) {
	if (!Array.isArray(value) || !echoedDays(value, p.range)) return false;
	const zone = new Intl.DateTimeFormat("en", {
		timeZone: p.zone,
		timeZoneName: "longOffset",
	});
	return value.every((stamp: string) => {
		if (stamp.length === 10) return true;
		const offset = zone
			.formatToParts(new Date(stamp))
			.find((part) => part.type === "timeZoneName")?.value;
		return offset === "GMT"
			? stamp.endsWith("Z") || stamp.endsWith("+00:00")
			: !!offset && stamp.endsWith(offset.slice(3));
	});
}

// Compare the full raw tuple before removing URL parts or mapping blanks.
// The previous row carries across offsets and stays local to this query.
function ascending(previous: string[], current: string[]) {
	for (const [i, cell] of current.entries()) {
		const prior = previous[i];
		if (prior !== undefined && cell !== prior) return prior < cell;
	}
	return false;
}

type Catalogue = { names: Set<string> | null } | { problem: Status };
async function goals(read: Read, site: string): Promise<Catalogue> {
	const params = new URLSearchParams({ site_id: site });
	const names = new Set<string>();
	const cursors = new Set<string>();
	for (;;) {
		const reply = await read(`/api/v1/sites/goals?${params}`);
		if ("problem" in reply) {
			if (reply.problem !== "unsupported") return { problem: reply.problem };
			return cursors.size ? { problem: "incomplete" } : { names: null };
		}
		const { goals: items, meta } = reply.data;
		if (!object(meta) || !Array.isArray(items) || items.length > PAGE)
			return { problem: "invalid" };
		if (warnings(meta)) return { problem: "warning" };
		const { after, before } = meta;
		if (
			cursors.size
				? typeof before !== "string" || !before || !items.length
				: before !== null
		)
			return { problem: "incomplete" };
		for (const item of items) {
			if (
				!object(item) ||
				typeof item.display_name !== "string" ||
				!item.display_name
			)
				return { problem: "invalid" };
			if (names.has(item.display_name)) return { problem: "changed" };
			names.add(item.display_name);
		}
		if (after === null) return { names };
		if (typeof after !== "string" || !after || !items.length)
			return { problem: "incomplete" };
		if (cursors.has(after)) return { problem: "changed" };
		cursors.add(after);
		params.set("after", after);
	}
}

interface Batch {
	rows: Row[];
	status?: Status;
	fallback?: boolean;
}
function failure(status: Status): Batch {
	return { rows: [], status };
}

// The provider's row count applies to one exact query across all offsets.
// Release rows only once every batch for this report has passed validation.
async function readV2(
	read: Read,
	p: Plan,
	shape: Shape,
	goal?: string,
	mapped = false,
): Promise<Batch> {
	const rows: Row[] = [];
	const seen = new Set<string>();
	const labels = shapes[shape];
	const period = shape === "total";
	const dimensionsForQuery = period
		? []
		: ["time:day", ...labels.map((d) => dimensions[d])];
	const metrics = goal ? ["events", "visitors"] : traffic;
	const query = {
		site_id: p.site,
		date_range: p.range,
		dimensions: dimensionsForQuery,
		metrics,
		filters: goal ? [["is", "event:goal", [goal]]] : [],
		order_by: period
			? [["visitors", "desc"]]
			: dimensionsForQuery.map((d) => [d, "asc"]),
		include: { imports: p.imports, total_rows: true },
	};
	let expected: number | undefined;
	let previous: string[] | undefined;
	do {
		const offset = rows.length;
		const reply = await read("/api/v2/query", {
			...query,
			pagination: { limit: PAGE, offset },
		});
		if ("problem" in reply) {
			if (offset && reply.problem === "unsupported")
				return failure("incomplete");
			return {
				...failure(reply.problem),
				fallback: reply.missing && offset === 0,
			};
		}
		const { query: echo, results, meta } = reply.data;
		if (
			!object(echo) ||
			!object(meta) ||
			!Array.isArray(results) ||
			echo.site_id !== p.site ||
			!localDays(echo.date_range, p) ||
			!same(echo.dimensions, dimensionsForQuery) ||
			!same(echo.metrics, metrics) ||
			!same(echo.filters, query.filters) ||
			!same(echo.order_by, query.order_by) ||
			(echo.pagination !== undefined &&
				(!object(echo.pagination) ||
					echo.pagination.offset !== offset ||
					echo.pagination.limit !== PAGE))
		)
			return failure("invalid");
		if (warnings(meta)) return failure("warning");
		if ((meta.imports_included ?? false) !== p.imports)
			return failure("imports_mismatch");
		if (!count(meta.total_rows)) return failure("invalid");
		if (expected !== undefined && expected !== meta.total_rows)
			return failure("changed");
		expected = meta.total_rows;
		if (expected > MAX_REQUESTS * PAGE) return failure("budget");
		if (
			(period && expected !== 1) ||
			results.length !== Math.min(PAGE, expected - offset)
		)
			return failure("incomplete");
		for (const result of results) {
			if (
				!object(result) ||
				!Array.isArray(result.dimensions) ||
				result.dimensions.length !== dimensionsForQuery.length ||
				!result.dimensions.every((v) => typeof v === "string") ||
				!Array.isArray(result.metrics) ||
				result.metrics.length !== metrics.length
			)
				return failure("invalid");
			const date = period ? null : (result.dimensions[0] ?? null);
			if (!period && (!day(date) || date < p.range[0] || date > p.range[1]))
				return failure("invalid");
			if (previous && !ascending(previous, result.dimensions))
				return failure("changed");
			previous = result.dimensions;
			const values: string[] = [];
			for (const [i, d] of labels.entries()) {
				const input = result.dimensions[i + 1];
				if (input === undefined) return failure("invalid");
				const value = label(d, input, p.key);
				if (
					!value ||
					(mapped &&
						labels[0] === "page" &&
						!privacyHistoryLabelAllowed(d, value))
				)
					return failure("unsafe");
				values.push(value);
			}
			if (shape === "goal" && goal) values.push(goal);
			const id = JSON.stringify([date, values]);
			if (seen.has(id)) return failure("changed");
			seen.add(id);
			const [a, b, c] = result.metrics;
			if (!count(a) || !count(b)) return failure("invalid");
			if (goal)
				rows.push({ day: date, labels: values, events: a, visitors: b });
			else {
				if (!count(c)) return failure("invalid");
				rows.push({
					day: date,
					labels: values,
					visitors: a,
					visits: b,
					pageviews: c,
				});
			}
		}
	} while (rows.length < expected);
	return { rows };
}

async function readV1(read: Read, p: Plan): Promise<Batch> {
	if (p.imports) return failure("imports_mismatch");
	const params = new URLSearchParams({
		site_id: p.site,
		interval: "day",
		metrics: traffic.join(","),
		with_imported: "false",
		period: "custom",
		date: p.range.join(","),
	});
	const result = await read(`/api/v1/stats/timeseries?${params}`);
	if ("problem" in result) return failure(result.problem);
	const { results, meta } = result.data;
	if (!Array.isArray(results) || results.length > 366)
		return failure("invalid");
	if (
		meta !== undefined &&
		(!object(meta) || warnings(meta) || meta.imports_included)
	)
		return failure("warning");
	const rows: Row[] = [];
	for (const row of results) {
		if (
			!object(row) ||
			!day(row.date) ||
			row.date < p.range[0] ||
			row.date > p.range[1] ||
			row.date <= (rows.at(-1)?.day ?? "") ||
			!count(row.visitors) ||
			!count(row.visits) ||
			!count(row.pageviews)
		)
			return failure("invalid");
		rows.push({
			day: row.date,
			labels: [],
			visitors: row.visitors,
			visits: row.visits,
			pageviews: row.pageviews,
		});
	}
	return { rows };
}

type Preview = Pick<CommandContext, "values" | "env" | "provider"> &
	Partial<Pick<CommandContext, "input">>;
/** Read a bounded preview for one explicit site. Only summary is printable.
 * Staging uses the validated rows and the public subset of the inputs. */
export async function readPlausiblePlan(
	context: Preview,
	observe?: (query: object, data: Record<string, unknown>) => void,
) {
	const p = validate(context);
	const { key, ...inputs } = p;
	const mapping =
		context.values.mapping === true
			? localMapping(
					(await context.input?.()) ?? "",
					p,
					context.values["target-id"],
				)
			: null;
	const { read: fetch } = reader(p.base, key, context.provider);
	let requests = 0,
		api: "v2" | "v1" | null = null;
	const read: Read = async (path, body) => {
		if (requests >= MAX_REQUESTS) return { problem: "budget" };
		requests++;
		const reply = await fetch(path, body);
		if (body && "data" in reply) observe?.(body, reply.data);
		return reply;
	};
	const [from, to] = p.range;
	const days = (Date.parse(to) - Date.parse(from)) / 86400000 + 1;
	const reports: Record<string, HistoricalReport> = {};
	function add(name: string, shape: Shape, { rows, status }: Batch) {
		const missing_days =
			shape === "total" ? 0 : days - new Set(rows.map((r) => r.day)).size;
		reports[name] = {
			shape,
			from,
			to,
			rows,
			missing_days,
			status:
				status ??
				(!rows.length ? "empty" : missing_days ? "sparse" : "complete"),
		};
	}

	function finish(reason?: Status) {
		// One stored goal-day covers every selected goal. A row for one goal
		// cannot establish coverage for missing peers.
		const observed = new Map<string, number>();
		for (const report of Object.values(reports)) {
			if (report.shape !== "goal") continue;
			for (const { day } of report.rows)
				if (day) observed.set(day, (observed.get(day) ?? 0) + 1);
		}
		const mixedGoalDays = new Set(
			[...observed].filter(([, n]) => n < p.goals.length).map(([day]) => day),
		);

		const summaries = Object.fromEntries(
			Object.entries(reports).map(([name, value]) => [
				name,
				{
					status: value.status,
					rows: value.rows.length,
					missing_days: value.missing_days,
				},
			]),
		);
		const allocations =
			mapping && !reason ? allocate(mapping.map, reports) : null;
		const fingerprint = reason
			? null
			: createHash("sha256")
					.update(
						JSON.stringify({
							version: 1,
							inputs,
							api,
							reports,
							...(mapping && { mapping: mapping.hash }),
						}),
					)
					.digest("hex");
		return {
			summary: {
				status: reason ?? "planned",
				...(allocations && { mapping: allocations }),
				api,
				sampling: "unknown",
				requests,
				estimated_reads: reason ? null : requests,
				mixed_goal_days: mixedGoalDays.size,
				reports: summaries,
				fingerprint,
			},
			mixedGoalDays,
			input: {
				source: p.site,
				target: p.target,
				zone: p.zone,
				from,
				to,
				cutoff: p.cutoff,
				imports: p.imports,
			},
			reports: reason ? {} : reports,
		};
	}
	const identity = await read(`/api/v1/sites/${encodeURIComponent(p.site)}`);
	if ("problem" in identity) return finish(identity.problem);
	if (identity.data.domain !== p.site) return finish("identity");
	const zone = identity.data.timezone;
	if (typeof zone !== "string" || !isTimeZone(zone) || zone !== p.zone)
		return finish("zone_mismatch");
	let daily = await readV2(read, p, "day");
	if (daily.fallback) {
		api = "v1";
		daily = await readV1(read, p);
	} else if (!daily.status) api = "v2";
	add("day", "day", daily);
	if (daily.status) return finish(daily.status);
	const list = api === "v2" ? await goals(read, p.site) : null;
	if (list && "problem" in list) return finish(list.problem);
	const selected: Array<{ name: string; shape: Shape; goal?: string }> = [];
	for (const shape of Object.keys(shapes) as Shape[]) {
		if (shape === "day" || shape === "goal") continue;
		selected.push({
			name: shape,
			shape,
			goal: shape === "page_destination" ? outbound : undefined,
		});
	}
	for (const [i, goal] of p.goals.entries())
		selected.push({ name: `goal_${i + 1}`, shape: "goal", goal });
	for (const { name, shape, goal } of selected) {
		if (!list) {
			add(name, shape, failure("unsupported"));
			continue;
		}
		if (goal && !list.names?.has(goal)) {
			add(name, shape, failure(list.names ? "missing" : "unverified_goal"));
			continue;
		}
		const batch = await readV2(read, p, shape, goal, mapping !== null);
		add(name, shape, batch);
		if (batch.status && batch.status !== "unsupported")
			return finish(batch.status);
	}
	return finish();
}
