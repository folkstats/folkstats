import { resolve } from "node:path";
import {
	Kysely,
	PostgresDialect,
	type QueryExecutorProvider,
	type RawBuilder,
	sql,
} from "kysely";
import { beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { siteBatches } from "../demo/dataset.js";
import { planSites } from "../demo/plan.js";
import {
	ACTOR_KINDS,
	type ActorKind,
	ALLOWED_PAIRS,
	type AvailableDimension,
	DIRECTIONS,
	type Direction,
	EVENT_DIMENSIONS,
	isAllowedPair,
	isSessionDimension,
	LIMITS,
	type LocalDateRange,
	METRIC_GRAIN,
	METRICS,
	type Metric,
	type MetricValues,
	OPERATORS,
	type Operator,
	type QueryFilter,
	SESSION_DIMENSIONS,
	SORT_VALUE,
	type SortField,
} from "../query/definitions.js";
import { addDays, daysBetween, previousRange } from "../query/range.js";
import { eventsOf, LEGACY_AT, SESSIONS } from "../testing/query-fixture.js";
import { useScratchDatabase } from "../testing/scratch.js";
import type {
	BreakdownQuery,
	BreakdownResult,
	NewEvent,
	SeriesPoint,
	SeriesQuery,
	SeriesResult,
	SessionRecord,
	SessionSource,
} from "./event-store.js";
import { PgEventStore } from "./pg-event-store.js";
import { escapeLike, PgSiteStore } from "./pg-site-store.js";

/**
 * The oracle of the statements of the query API (#158).
 *
 * The statements of `pg-query.ts` were rewritten to be fast. This file keeps
 * the statements as they were before that, in THE REFERENCE below, and runs
 * the reference and the store on the same rows of a real Postgres. Every
 * comparison expects the same rows in the same order.
 *
 * The reference is the text of `pg-query.ts` at commit 6378754, the last one
 * before #158, with its two entry points renamed and nothing else changed. It
 * is never made faster and never made to agree with the store. If a metric
 * is ever meant to count something else, the reference changes in the pull
 * request that says so. #249 did: a report counts the kinds of actor it is
 * asked for, people by default, and the reference says so in one place, the
 * conditions of `source`, on the kind of the row each grain counts.
 *
 * It lives in a test file because the import boundary allows SQL that names
 * an event table only in the store's own files and in tests. It does not
 * import the query builder.
 *
 * THE ROWS hold what makes a rewrite wrong when it is wrong. See `edgeRows`.
 * THE COMPARISONS are made in loops over the fixed lists of
 * `query/definitions.ts`, so a metric, a dimension or an operator that is
 * added to a list is compared without a change here.
 */

// =====================================================================
// THE REFERENCE. The statements before #158. Do not edit.
// =====================================================================

type Fragment = RawBuilder<unknown>;

/** Finds the fragment for a key of a fixed list. Echoes nothing it was given. */
function lookup<T>(map: Record<string, T>, key: string, what: string): T {
	if (!Object.hasOwn(map, key)) throw new Error(`Unknown ${what}.`);
	return map[key] as T;
}

/**
 * What each metric is, as SQL, over the rows of its own table. A count of
 * nothing is zero. A rate or an average of nothing is null, and the
 * left join below leaves those as null.
 */
const METRIC_SQL: Record<Metric, { agg: Fragment; zeroWhenEmpty: boolean }> = {
	visitors: {
		agg: sql`count(distinct e.visitor_id)::float8`,
		zeroWhenEmpty: true,
	},
	pageviews: {
		agg: sql`(count(*) filter (where e.type = 'pageview'))::float8`,
		zeroWhenEmpty: true,
	},
	events: { agg: sql`count(*)::float8`, zeroWhenEmpty: true },
	sessions: { agg: sql`count(*)::float8`, zeroWhenEmpty: true },
	bounce_rate: {
		agg: sql`(sum(s.bounce::int)::float8 / count(*))`,
		zeroWhenEmpty: false,
	},
	avg_session_duration: {
		agg: sql`(sum(s.duration_seconds)::float8 / count(*))`,
		zeroWhenEmpty: false,
	},
	views_per_session: {
		agg: sql`(sum(s.pageviews)::float8 / count(*))`,
		zeroWhenEmpty: false,
	},
};

/** The column of each dimension. The property key is a bound parameter. */
const DIMENSION_SQL: Record<
	AvailableDimension,
	(propertyKey: string | null) => Fragment
> = {
	channel: () => sql`s.channel`,
	source: () => sql`s.source`,
	referrer_host: () => sql`s.referrer_host`,
	utm_source: () => sql`s.utm_source`,
	utm_medium: () => sql`s.utm_medium`,
	utm_campaign: () => sql`s.utm_campaign`,
	utm_term: () => sql`s.utm_term`,
	utm_content: () => sql`s.utm_content`,
	landing_page: () => sql`s.landing_page`,
	exit_page: () => sql`s.exit_page`,
	device: () => sql`s.device`,
	browser: () => sql`s.browser`,
	os: () => sql`s.os`,
	country: () => sql`s.country`,
	page_path: () => sql`e.path`,
	event_name: () => sql`e.name`,
	event_property: (propertyKey) => {
		if (propertyKey === null) throw new Error("A property needs a key.");
		return sql`(e.properties ->> ${propertyKey}::text)`;
	},
};

/**
 * One predicate for each operator. `neq` counts a row with no value as not
 * equal. `contains` is case-insensitive, and `%`, `_` and the backslash of
 * the value are made plain characters first.
 */
const OPERATOR_SQL: Record<
	Operator,
	(column: Fragment, values: string[]) => Fragment
> = {
	eq: (column, values) => sql`${column} = ${first(values)}::text`,
	neq: (column, values) =>
		sql`${column} is distinct from ${first(values)}::text`,
	contains: (column, values) =>
		sql`${column} ilike ${`%${escapeLike(first(values))}%`}::text escape '\\'`,
	in: (column, values) => sql`${column} = any(${values}::text[])`,
};

const DIRECTION_SQL: Record<Direction, Fragment> = {
	asc: sql`asc`,
	desc: sql`desc`,
};

function first(values: string[]): string {
	const value = values[0];
	if (value === undefined) throw new Error("A filter needs a value.");
	return value;
}

function column(dimension: AvailableDimension, propertyKey: string | null) {
	return lookup(DIMENSION_SQL, dimension, "dimension")(propertyKey);
}

function predicate(filter: QueryFilter): Fragment {
	return lookup(
		OPERATOR_SQL,
		filter.operator,
		"operator",
	)(column(filter.dimension, filter.propertyKey), filter.values);
}

function needsSession(
	dimension: AvailableDimension | null,
	filters: QueryFilter[],
): boolean {
	return [dimension, ...filters.map((f) => f.dimension)].some(
		(d) => d !== null && isSessionDimension(d),
	);
}

/**
 * Refuses what the route should have refused, so a caller that is not a route
 * gets the same limits: no metric, a metric that is not on the list, a range
 * longer than the longest, an hourly series over more days than the longest
 * hourly range.
 */
function checkLimits(
	metrics: Metric[],
	range: SeriesQuery["range"],
	interval: SeriesQuery["interval"] | null,
): void {
	if (metrics.length === 0) throw new Error("A query needs a metric.");
	for (const metric of metrics) lookup(METRIC_SQL, metric, "metric");
	const days = daysBetween(range.startDate, range.endDate);
	if (days < 1 || days > LIMITS.maxRangeDays) {
		throw new Error("The range is empty or longer than the limit.");
	}
	if (interval === "hour" && days > LIMITS.maxHourlyRangeDays) {
		throw new Error("Hourly buckets are not allowed for a range this long.");
	}
}

/** Refuses a pair the route should have refused. The store is the last line. */
function checkPairs(
	metrics: Metric[],
	dimension: AvailableDimension | null,
	filters: QueryFilter[],
): void {
	const dimensions = [dimension, ...filters.map((f) => f.dimension)];
	for (const metric of metrics) {
		for (const d of dimensions) {
			if (d !== null && !isAllowedPair(metric, d)) {
				throw new Error("A metric and a dimension that do not go together.");
			}
		}
	}
}

/** The `from` and `where` of one grain. The site is always bound first. */
function source(
	grain: "event" | "session",
	siteId: string,
	kinds: readonly ActorKind[] | undefined,
	from: Date,
	to: Date,
	joinSession: boolean,
	filters: QueryFilter[],
	extra: Fragment[] = [],
): { from: Fragment; where: Fragment; time: Fragment } {
	// The kinds of actor counted (#249), people when none are named.
	const counted = [...(kinds ?? ["person"])];
	const conditions =
		grain === "event"
			? [
					sql`e.site_id = ${siteId}::uuid`,
					sql`e.kind = any(${counted}::text[])`,
					sql`e.received_at >= ${from}::timestamptz`,
					sql`e.received_at < ${to}::timestamptz`,
				]
			: [
					sql`s.site_id = ${siteId}::uuid`,
					sql`s.kind = any(${counted}::text[])`,
					sql`s.started_at >= ${from}::timestamptz`,
					sql`s.started_at < ${to}::timestamptz`,
				];
	const where = sql.join(
		[...conditions, ...filters.map(predicate), ...extra],
		sql` and `,
	);
	if (grain === "session") {
		return {
			from: sql`sessions s`,
			where,
			time: sql`s.started_at`,
		};
	}
	return {
		from: joinSession
			? sql`events e left join sessions s on s.id = e.session_id and s.site_id = e.site_id`
			: sql`events e`,
		where,
		time: sql`e.received_at`,
	};
}

function selectMetrics(metrics: Metric[]): Fragment {
	return sql.join(
		metrics.map(
			(metric, i) =>
				sql`${lookup(METRIC_SQL, metric, "metric").agg} as ${sql.id(`m${i}`)}`,
		),
	);
}

/** The instants a range of local dates is cut at. Done by the database. */
async function resolveRange(
	exec: QueryExecutorProvider,
	timeZone: string,
	range: { startDate: string; endDate: string },
): Promise<{ from: Date; to: Date }> {
	const result = await sql<{ from_at: Date; to_at: Date }>`
		select
			(${range.startDate}::date::timestamp at time zone ${timeZone}::text) as from_at,
			(${range.endDate}::date::timestamp at time zone ${timeZone}::text) as to_at`.execute(
		exec,
	);
	const row = result.rows[0];
	if (row === undefined) throw new Error("The range could not be cut.");
	return { from: row.from_at, to: row.to_at };
}

/** The time of the site's latest event. Null for a site with none. */
async function lastEventAt(
	exec: QueryExecutorProvider,
	siteId: string,
): Promise<Date | null> {
	const result = await sql<{ at: Date | null }>`
		select max(received_at) as at from events where site_id = ${siteId}::uuid`.execute(
		exec,
	);
	return result.rows[0]?.at ?? null;
}

/**
 * The buckets of the range. One row each, in time order, and together they
 * cover `[from, to)` exactly, with no gap and no overlap.
 *
 * A day bucket runs from one local midnight to the next, and a bucket ends
 * where the next one starts because both are cut by the same expression, so
 * a day of 23 or 25 hours, or one whose midnight happens twice, still tiles.
 * An hour bucket starts one hour after the one before it, counted from
 * `from`, and the last one ends at `to`, so it is shorter than an hour when
 * the range is not a whole number of hours (a day of 23.5 or 24.5 hours in
 * Lord Howe). A label is the local date, or the local date and time of the
 * start of the bucket.
 */
function buckets(
	interval: SeriesQuery["interval"],
	timeZone: string,
	range: SeriesQuery["range"],
	from: Date,
	to: Date,
): Fragment {
	const tz = sql`${timeZone}::text`;
	switch (interval) {
		case "all":
			return sql`select ${from}::timestamptz as start_at, ${to}::timestamptz as end_at, ${range.startDate}::text as label`;
		case "day":
			return sql`
				select (g.d at time zone ${tz}) as start_at,
				       ((g.d + interval '1 day') at time zone ${tz}) as end_at,
				       to_char(g.d, 'YYYY-MM-DD') as label
				from generate_series(
					${range.startDate}::date::timestamp,
					${range.endDate}::date::timestamp - interval '1 day',
					interval '1 day'
				) as g(d)`;
		case "hour":
			return sql`
				select g.h as start_at,
				       least(g.h + interval '1 hour', ${to}::timestamptz) as end_at,
				       to_char(g.h at time zone ${tz}, 'YYYY-MM-DD"T"HH24:MI') as label
				from generate_series(
					${from}::timestamptz,
					${to}::timestamptz - interval '1 microsecond',
					interval '1 hour'
				) as g(h)`;
		default:
			throw new Error("Unknown interval.");
	}
}

interface GroupRow {
	start_at: Date;
	end_at: Date;
	label: string;
	[alias: string]: unknown;
}

/** One grain's metrics over every bucket of the range. */
async function seriesOfGrain(
	exec: QueryExecutorProvider,
	query: SeriesQuery,
	grain: "event" | "session",
	metrics: Metric[],
	from: Date,
	to: Date,
): Promise<GroupRow[]> {
	const joinSession = needsSession(null, query.filters);
	const src = source(
		grain,
		query.siteId,
		query.kinds,
		from,
		to,
		joinSession,
		query.filters,
	);
	const outputs = sql.join(
		metrics.map((metric, i) => {
			const alias = sql.id(`m${i}`);
			return lookup(METRIC_SQL, metric, "metric").zeroWhenEmpty
				? sql`coalesce(a.${alias}, 0) as ${alias}`
				: sql`a.${alias} as ${alias}`;
		}),
	);
	// A row goes to the bucket whose start is the last one at or before its
	// time. The buckets tile the range and the rows are inside it, so that is
	// the bucket whose `[start, end)` holds the time, and a row lands in
	// exactly one. The search is one binary search of the starts for each row.
	const result = await sql<GroupRow>`
		with b as (
			select row_number() over (order by start_at) as n, start_at, end_at, label
			from (${buckets(query.interval, query.timeZone, query.range, from, to)}) as made
		),
		starts as (select array_agg(start_at order by start_at) as at from b),
		a as (
			select width_bucket(${src.time}, starts.at) as n, ${selectMetrics(metrics)}
			from starts, ${src.from}
			where ${src.where}
			group by 1
		)
		select b.start_at, b.end_at, b.label, ${outputs}
		from b left join a on a.n = b.n
		order by b.n`.execute(exec);
	return result.rows;
}

/** The buckets cover the range with no gap and no overlap, or this throws. */
function assertTiles(rows: GroupRow[], from: Date, to: Date): void {
	let at = from.getTime();
	for (const row of rows) {
		if (row.start_at.getTime() !== at || row.end_at.getTime() < at) {
			throw new Error("The buckets do not tile the range.");
		}
		at = row.end_at.getTime();
	}
	if (at !== to.getTime())
		throw new Error("The buckets do not tile the range.");
}

async function referenceSeries(
	exec: QueryExecutorProvider,
	query: SeriesQuery,
): Promise<SeriesResult> {
	checkLimits(query.metrics, query.range, query.interval);
	checkPairs(query.metrics, null, query.filters);
	const { from, to } = await resolveRange(exec, query.timeZone, query.range);
	const groups = (["event", "session"] as const)
		.map((grain) => ({
			grain,
			metrics: query.metrics.filter((m) => METRIC_GRAIN[m] === grain),
		}))
		.filter((group) => group.metrics.length > 0);
	const points: SeriesPoint[] = [];
	for (const [position, group] of groups.entries()) {
		const rows = await seriesOfGrain(
			exec,
			query,
			group.grain,
			group.metrics,
			from,
			to,
		);
		if (position === 0) assertTiles(rows, from, to);
		for (const [index, row] of rows.entries()) {
			if (position === 0) {
				points.push({
					start: row.start_at,
					end: row.end_at,
					label: row.label,
					values: {},
				});
			}
			const point = points[index];
			if (
				point === undefined ||
				point.start.getTime() !== row.start_at.getTime()
			) {
				throw new Error("The two parts of a series do not line up.");
			}
			for (const [i, metric] of group.metrics.entries()) {
				const value = row[`m${i}`];
				point.values[metric] = value === null ? null : Number(value);
			}
		}
	}
	const latest = await lastEventAt(exec, query.siteId);
	// The datasets hold browser events only (#73 added the server kind).
	return {
		from,
		to,
		points,
		lastEventAt: latest,
		lastEventAtByKind: { browser: latest, server: null, request: null },
	};
}

function clamp(value: number, low: number, high: number): number {
	if (!Number.isFinite(value)) return low;
	return Math.min(Math.max(Math.trunc(value), low), high);
}

async function referenceBreakdown(
	exec: QueryExecutorProvider,
	query: BreakdownQuery,
): Promise<BreakdownResult> {
	const dimension = query.dimension;
	if (dimension === "kind")
		throw new Error("The reference predates kinds. See kinds.itest.ts.");
	checkLimits(query.metrics, query.range, null);
	checkPairs(query.metrics, dimension, query.filters);
	const grains = new Set(query.metrics.map((m) => METRIC_GRAIN[m]));
	const grain = grains.values().next().value;
	if (grains.size !== 1 || grain === undefined) {
		throw new Error("A breakdown counts one kind of metric.");
	}
	// The limits are held here as well, whatever the route let through.
	const offset = clamp(query.offset, 0, LIMITS.maxBreakdownRows);
	const take = Math.min(
		clamp(query.limit, 1, LIMITS.maxPageSize),
		LIMITS.maxBreakdownRows - offset,
	);
	const { from, to } = await resolveRange(exec, query.timeZone, query.range);
	const latest = await lastEventAt(exec, query.siteId);
	if (take <= 0) {
		return {
			from,
			to,
			rows: [],
			hasMore: false,
			lastEventAt: latest,
			lastEventAtByKind: { browser: latest, server: null, request: null },
		};
	}
	const joinSession = needsSession(dimension, query.filters);
	// Only rows that have a value for the dimension can be broken down by it.
	const extra: Fragment[] = [];
	if (dimension === "event_name") extra.push(sql`e.name is not null`);
	if (dimension === "event_property") {
		if (query.propertyKey === null) throw new Error("A property needs a key.");
		extra.push(sql`jsonb_exists(e.properties, ${query.propertyKey}::text)`);
	}
	const src = source(
		grain,
		query.siteId,
		query.kinds,
		from,
		to,
		joinSession,
		query.filters,
		extra,
	);
	const dim = column(dimension, query.propertyKey);
	const direction = lookup(DIRECTION_SQL, query.direction, "direction");
	let order: Fragment;
	if (query.sortBy === "value") {
		order = sql`t.dim collate "C" ${direction} nulls last`;
	} else {
		const index = query.metrics.indexOf(query.sortBy);
		if (index < 0)
			throw new Error("A sort needs one of the metrics asked for.");
		order = sql`t.${sql.id(`m${index}`)} ${direction} nulls last, t.dim collate "C" asc nulls last`;
	}
	const outputs = sql.join(
		query.metrics.map((_, i) => sql`t.${sql.id(`m${i}`)}`),
	);
	const result = await sql<{ dim: string | null; [alias: string]: unknown }>`
		select t.dim, ${outputs}
		from (
			select ${dim} as dim, ${selectMetrics(query.metrics)}
			from ${src.from}
			where ${src.where}
			group by 1
		) t
		order by ${order}
		limit ${take + 1}::int offset ${offset}::int`.execute(exec);
	const rows = result.rows.slice(0, take).map((row) => {
		const values: MetricValues = {};
		for (const [i, metric] of query.metrics.entries()) {
			const value = row[`m${i}`];
			values[metric] = value === null ? null : Number(value);
		}
		return { value: row.dim, values };
	});
	return {
		from,
		to,
		rows,
		hasMore:
			result.rows.length > take && offset + take < LIMITS.maxBreakdownRows,
		lastEventAt: latest,
		lastEventAtByKind: { browser: latest, server: null, request: null },
	};
}

// =====================================================================
// THE ROWS
// =====================================================================

const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

/** One site's rows, the zone they are asked in and the ranges asked. */
interface Dataset {
	name: string;
	siteId: string;
	timeZone: string;
	/** Compared with every combination. */
	main: LocalDateRange[];
	/** Compared with fewer combinations. */
	others: LocalDateRange[];
	/** A value that exists for each dimension, and another one. */
	values: Record<AvailableDimension, [string, string]>;
	/** A property key the events have. */
	propertyKey: string;
}

const visitorId = (n: number): Buffer => {
	const id = Buffer.alloc(16, 0xee);
	id.writeUInt32BE(n, 12);
	return id;
};

const label = (
	channel: SessionSource["channel"],
	name: string | null,
	referrerHost: string | null,
	landingPage: string | null,
	utm: [
		string | null,
		string | null,
		string | null,
		string | null,
		string | null,
	] = [null, null, null, null, null],
): SessionSource => ({
	channel,
	source: name,
	referrerHost,
	utmSource: utm[0],
	utmMedium: utm[1],
	utmCampaign: utm[2],
	utmTerm: utm[3],
	utmContent: utm[4],
	landingPage,
	rulesVersion: 1,
});

/**
 * The labels the edge sessions take in turn. Null is a session from before
 * migration `0007`, whose every session dimension is null, like the session
 * dimensions of an event with no session.
 */
const LABELS: (SessionSource | null)[] = [
	label("search", "Google", "www.google.com", "/"),
	label("direct", null, null, "/pricing"),
	null,
	label("social", "Reddit", "www.reddit.com", "/blog/a"),
	label("paid", "Google", "www.google.com", "/", [
		"google",
		"cpc",
		"spring",
		"shoes",
		"a",
	]),
	label("email", "newsletter", null, "/50%_off", [
		"newsletter",
		"email",
		"Spring_Sale",
		null,
		"b",
	]),
	label("referral", "blog.example.net", "blog.example.net", "/docs"),
	label("ai_assistant", "ChatGPT", "chatgpt.com", null),
	label("search", "Bing", "www.bing.com", "/blog/b", [
		"bing",
		"cpc",
		"autumn",
		"boots",
		null,
	]),
	label("social", "Mastodon", "mastodon.example", "/about", [
		"mastodon",
		"social",
		"spring",
		null,
		"c",
	]),
	label("referral", "news.example.org", "news.example.org", "/signup"),
];
const PATHS = [
	"/",
	"/pricing",
	"/docs",
	"/blog/a",
	"/blog/b",
	"/50%_off",
	"/signup",
	"/about",
	"/Docs/Install",
];
const NAMES = ["signup", "download", "Sign_Up%", "search"];
const PLANS = ["pro", "free", "team", "Pro_100%"];

const EDGE_AGENTS: SessionRecord["agent"][] = [
	{
		device: "mobile",
		browser: "Safari",
		browserMajor: 17,
		os: "iOS",
		osMajor: 17,
	},
	{
		device: "desktop",
		browser: "Firefox",
		browserMajor: 135,
		os: "Linux",
		osMajor: null,
	},
	{
		device: "tablet",
		browser: "Chrome",
		browserMajor: 134,
		os: "Android",
		osMajor: 15,
	},
	undefined,
];

/** The kinds the edge rows take in turn (#249). Five in eight are people. */
const EDGE_KINDS: ActorKind[] = [
	"person",
	"bot",
	"person",
	"crawler",
	"person",
	"agent",
	"person",
	"person",
];

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * Rows made for the edges of a range. `cuts` are the instants the range and
 * its days are cut at, in order, so the first is the start of the range and
 * the last is its end. Around every cut B there is
 *
 *   - a session that starts before B and has events on both sides of it, one
 *     of them exactly at B and one a millisecond before it,
 *   - THE TRAP: a session that starts before B, whose every event is before
 *     B, and whose last activity is after B. Counted from `sessions` alone it
 *     would be in the range after B. Its events say it is not,
 *   - the same with the last activity exactly at B,
 *   - THE TRAP FROM THE OTHER SIDE: a session that starts before B and whose
 *     every event is at B or after it. Counted from `sessions` alone it would
 *     be in the range before B,
 *   - a session whose last event is a millisecond before B,
 *   - a session whose first event is exactly at B,
 *   - a session whose last event is exactly at B,
 *   - events with no session a millisecond before B, at B and after it, with
 *     a visitor id that a session also has, with one no session has, and with
 *     none.
 *
 * Over the whole range there are two sessions that start before it and are
 * last active after it, one with an event inside and one with none, four
 * sessions that last longer than a day, two that start exactly 24 hours
 * before the start or the end of the range, and a few sessions inside each
 * day. Visitor ids repeat, so one visitor is in several sessions with
 * different labels, in two sessions with the same label, and in events of
 * many pages.
 */
function edgeRows(siteId: string, tag: number, cuts: Date[]): NewEvent[] {
	const out: NewEvent[] = [];
	let made = 0;
	const session = (
		visitor: number,
		startedAt: number,
		lastActivityAt: number,
		times: number[],
	) => {
		const n = made++;
		const source = LABELS[n % LABELS.length] as SessionSource | null;
		// Every kind of actor (#249), people most often, so the trap and the
		// sessions of 24 hours each come in more than one kind.
		const kind = EDGE_KINDS[n % EDGE_KINDS.length] as ActorKind;
		const steps = times.map((at, i) => {
			const isEvent = (n + i) % 3 === 2;
			return {
				at,
				type: isEvent ? ("event" as const) : ("pageview" as const),
				name: isEvent ? (NAMES[(n + i) % NAMES.length] as string) : null,
				// A custom event sent with no address, now and then.
				path:
					isEvent && (n + i) % 2 === 0
						? null
						: (PATHS[(n * 2 + i) % PATHS.length] as string),
				properties: ((n + i) % 2 === 0
					? { plan: PLANS[(n + i) % PLANS.length] as string, seats: n % 4 }
					: {}) as NewEvent["properties"],
			};
		});
		const paths = steps.flatMap((s) => (s.path === null ? [] : [s.path]));
		const agent = EDGE_AGENTS[n % EDGE_AGENTS.length];
		const record: SessionRecord = {
			country: n % 3 === 0 ? "AU" : n % 3 === 1 ? "unknown" : null,
			...(agent ? { agent } : {}),
			id: `00000000-0000-4000-9${String(tag).padStart(3, "0")}-${String(n).padStart(12, "0")}`,
			siteId,
			visitorId: visitorId(visitor),
			startedAt: new Date(startedAt),
			lastActivityAt: new Date(lastActivityAt),
			entryPage: paths[0] ?? null,
			exitPage: paths[paths.length - 1] ?? null,
			pageviews: steps.filter((s) => s.type === "pageview").length,
			events: steps.length,
			...(source === null ? {} : { source }),
			kind,
		};
		for (const step of steps) {
			out.push({
				siteId,
				type: step.type,
				name: step.name,
				receivedAt: new Date(step.at),
				properties: step.properties,
				hostname: step.path === null ? null : "edge.test",
				path: step.path,
				params: {},
				hasClickId: false,
				visitorId: record.visitorId,
				sessionId: record.id,
				session: record,
			});
		}
	};
	const loose = (at: number, visitor: number | null, i: number) => {
		const isEvent = i % 2 === 0;
		out.push({
			siteId,
			type: isEvent ? "event" : "pageview",
			name: isEvent ? (NAMES[i % NAMES.length] as string) : null,
			receivedAt: new Date(at),
			properties:
				i % 3 === 0 ? { plan: PLANS[i % PLANS.length] as string } : {},
			hostname: isEvent ? null : "edge.test",
			path: isEvent ? null : (PATHS[i % PATHS.length] as string),
			params: {},
			hasClickId: false,
			visitorId: visitor === null ? null : visitorId(visitor),
			sessionId: null,
			session: null,
			kind: EDGE_KINDS[(i * 3) % EDGE_KINDS.length] as ActorKind,
		});
	};

	const from = (cuts[0] as Date).getTime();
	const to = (cuts[cuts.length - 1] as Date).getTime();
	for (const [c, cut] of cuts.entries()) {
		const b = cut.getTime();
		const v = 100 * (c + 1);
		// Both sides, one event exactly at B and one a millisecond before it.
		session(v + 1, b - 10 * MINUTE, b + 5 * MINUTE, [
			b - 10 * MINUTE,
			b - 1,
			b,
			b + 5 * MINUTE,
		]);
		// The trap. Every event is before B and the last activity is after it.
		session(v + 2, b - 20 * MINUTE, b + 7 * MINUTE, [
			b - 20 * MINUTE,
			b - 15 * MINUTE,
		]);
		// The trap, with the last activity exactly at B.
		session(v + 3, b - 5 * MINUTE, b, [b - 5 * MINUTE]);
		// The last event a millisecond before B.
		session(v + 4, b - 25 * MINUTE, b - 1, [b - 25 * MINUTE, b - 1]);
		// The first event exactly at B.
		session(v + 5, b, b + 1, [b, b + 1]);
		// The last event exactly at B.
		session(v + 6, b - 3 * MINUTE, b, [b - 3 * MINUTE, b]);
		// The trap from the other side. It starts before B and every event of it
		// is at B or after it, as when its first event was refused by the
		// database. For a range that ends at B the session row starts inside it
		// and no event does.
		session(v + 7, b - 6 * MINUTE, b + 4 * MINUTE, [b + 4 * MINUTE]);
		session(v + 8, b - 4 * MINUTE, b, [b]);
		// A visitor of an earlier cut again, under another label.
		session(101, b - 2 * MINUTE, b + 2 * MINUTE, [
			b - 2 * MINUTE,
			b + 2 * MINUTE,
		]);
		// The same visitor twice under labels that repeat every eleven sessions.
		session(7, b + 9 * MINUTE, b + 9 * MINUTE, [b + 9 * MINUTE]);
		// No session. A visitor a session has, one no session has, and none.
		for (const [i, at] of [b - 1, b, b + 1, b + 3 * MINUTE].entries()) {
			loose(at, v + 1, c * 12 + i);
			loose(at, 9000 + c, c * 12 + i + 4);
			loose(at, null, c * 12 + i + 8);
		}
		// Inside the day that starts at B.
		if (c < cuts.length - 1) {
			for (let k = 0; k < 5; k++) {
				const at = b + (3 + 4 * k) * HOUR;
				session(k % 2 === 0 ? 500 + k : v + 10 + k, at, at + 4 * MINUTE, [
					at,
					at + MINUTE,
					at + 4 * MINUTE,
				]);
			}
		}
	}
	// Longer than the range. One with an event inside and one with none.
	session(801, from - HOUR, to + HOUR, [from - HOUR, from + HOUR, to + HOUR]);
	session(802, from - HOUR, to + HOUR, [from - HOUR, to + 30 * MINUTE]);
	// Longer than a day, which the store looks for in a way of its own. One
	// that starts 30 hours before the range and has an event inside it, one
	// that has none, one that starts inside the first day and is last active
	// after the end, and one that ends before the range starts.
	session(803, from - 30 * HOUR, from + 2 * HOUR, [
		from - 30 * HOUR,
		from + 2 * HOUR,
	]);
	session(804, from - 30 * HOUR, to + 2 * HOUR, [
		from - 30 * HOUR,
		to + 2 * HOUR,
	]);
	session(805, from + 2 * HOUR, to + 3 * HOUR, [
		from + 2 * HOUR,
		to + 3 * HOUR,
	]);
	session(806, from - 60 * HOUR, from - 26 * HOUR, [
		from - 60 * HOUR,
		from - 26 * HOUR,
	]);
	// Exactly 24 hours on the edge of the search for cut sessions: one that
	// starts exactly 24 hours before the range and is active at its start, and
	// one that starts exactly 24 hours before its end and is active after it.
	// Each has an event inside the range and a visitor id of its own, so a
	// search that misses the boundary misses a visitor.
	session(807, from - 24 * HOUR, from + HOUR, [from - 24 * HOUR, from + HOUR]);
	session(808, to - 24 * HOUR, to + HOUR, [to - 24 * HOUR, to + HOUR]);
	// Either side of the 24 hours, for a filter on a session dimension (#163).
	// One that starts 23 hours before the range, is shorter than a day and has
	// an event inside it, so only the search within 24 hours of the start
	// finds it. One that starts a millisecond more than 24 hours before the
	// range and whose only event inside it is exactly at its start, so only the
	// search for sessions of 24 hours or longer finds it. One that starts in
	// the last day and whose events are on both sides of the end. Each has a
	// visitor id of its own, so a search that misses it misses a visitor.
	session(809, from - 23 * HOUR, from + 30 * MINUTE, [
		from - 23 * HOUR,
		from + 30 * MINUTE,
	]);
	session(810, from - 24 * HOUR - 1, from, [from - 24 * HOUR - 1, from]);
	session(811, to - 23 * HOUR, to + 30 * MINUTE, [
		to - 23 * HOUR,
		to + 30 * MINUTE,
	]);
	return out;
}

/** The value a dimension has on an event, as the dataset was written. */
function dimensionValue(
	event: NewEvent,
	dimension: AvailableDimension,
	propertyKey: string,
): string | null {
	const of = event.session?.source ?? null;
	switch (dimension) {
		case "page_path":
			return event.path ?? null;
		case "event_name":
			return event.name;
		case "event_property": {
			const value = event.properties[propertyKey];
			return value === undefined ? null : String(value);
		}
		case "country":
			return event.session?.country ?? null;
		case "device":
		case "browser":
		case "os":
			return event.session
				? (event.session.agent?.[dimension] ?? "unknown")
				: null;
		case "exit_page":
			return event.session?.exitPage ?? null;
		case "channel":
			return of?.channel ?? null;
		case "source":
			return of?.source ?? null;
		case "referrer_host":
			return of?.referrerHost ?? null;
		case "utm_source":
			return of?.utmSource ?? null;
		case "utm_medium":
			return of?.utmMedium ?? null;
		case "utm_campaign":
			return of?.utmCampaign ?? null;
		case "utm_term":
			return of?.utmTerm ?? null;
		case "utm_content":
			return of?.utmContent ?? null;
		case "landing_page":
			return of?.landingPage ?? null;
		default:
			throw new Error("A dimension with no value.");
	}
}

/** The two most common values of every dimension, for the filters. */
function commonValues(
	events: NewEvent[],
	propertyKey: string,
): Dataset["values"] {
	const out = {} as Dataset["values"];
	for (const dimension of [...SESSION_DIMENSIONS, ...EVENT_DIMENSIONS]) {
		const counts = new Map<string, number>();
		for (const event of events) {
			const value = dimensionValue(event, dimension, propertyKey);
			if (value !== null) counts.set(value, (counts.get(value) ?? 0) + 1);
		}
		const sorted = [...counts.entries()]
			.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
			.map(([value]) => value);
		out[dimension] = [sorted[0] ?? "none", sorted[1] ?? sorted[0] ?? "none"];
	}
	return out;
}

function commonPropertyKey(events: NewEvent[]): string {
	const counts = new Map<string, number>();
	for (const event of events) {
		for (const key of Object.keys(event.properties)) {
			counts.set(key, (counts.get(key) ?? 0) + 1);
		}
	}
	return (
		[...counts.entries()].sort(
			(a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1),
		)[0]?.[0] ?? "plan"
	);
}

/** The edge datasets: a zone and the days whose cuts get the edge rows. */
const EDGES: { name: string; timeZone: string; from: string; days: number }[] =
	[
		{ name: "UTC", timeZone: "UTC", from: "2026-10-20", days: 3 },
		// The clocks go forward at 00:00 on March 8, so that day has no midnight.
		{
			name: "Havana, no midnight",
			timeZone: "America/Havana",
			from: "2026-03-07",
			days: 3,
		},
		// The clocks go back from 01:00 to 00:00 on November 2. Midnight twice.
		{
			name: "Havana, midnight twice",
			timeZone: "America/Havana",
			from: "2025-11-01",
			days: 3,
		},
		// Half an hour of daylight saving, ending on April 5 and starting on October 4.
		{
			name: "Lord Howe, autumn",
			timeZone: "Australia/Lord_Howe",
			from: "2026-04-04",
			days: 3,
		},
		{
			name: "Lord Howe, spring",
			timeZone: "Australia/Lord_Howe",
			from: "2026-10-03",
			days: 3,
		},
		// Five and a half hours from UTC, and no daylight saving.
		{ name: "Kolkata", timeZone: "Asia/Kolkata", from: "2026-06-09", days: 3 },
	];

let store: PgEventStore;
let reference: Kysely<unknown>;
const datasets: Dataset[] = [];

beforeAll(async () => {
	const pool = scratch().pool;
	await runMigrations({ pool, directory });
	const sites = new PgSiteStore(pool);
	store = new PgEventStore(pool);
	reference = new Kysely<unknown>({ dialect: new PostgresDialect({ pool }) });
	const base = { baseCurrency: "USD", settings: {} as Record<string, never> };
	const create = (slug: string, timeZone: string) =>
		sites.create({
			...base,
			slug,
			name: slug,
			hostnames: [`${slug}.test`],
			timeZone,
		});
	const load = async (events: NewEvent[]) => {
		const times = events.map((event) => event.receivedAt.getTime());
		await store.ensurePartitions(
			new Date(Math.min(...times)),
			new Date(Math.max(...times) + 1),
		);
		for (let i = 0; i < events.length; i += 1000) {
			await store.insertBatch(events.slice(i, i + 1000));
		}
	};
	const add = (
		name: string,
		siteId: string,
		timeZone: string,
		events: NewEvent[],
		main: LocalDateRange[],
		others: LocalDateRange[],
	) => {
		const propertyKey = commonPropertyKey(events);
		datasets.push({
			name,
			siteId,
			timeZone,
			main,
			others,
			values: commonValues(events, propertyKey),
			propertyKey,
		});
	};
	const range = (startDate: string, endDate: string): LocalDateRange => ({
		startDate,
		endDate,
	});

	// The fixture of the query tests, worked by hand. Two sites.
	const a = await create("fixture-a", "Europe/Stockholm");
	const b = await create("fixture-b", "UTC");
	const fixtureA = SESSIONS.filter((s) => s.site === "A").flatMap((s) =>
		eventsOf(a, s),
	);
	fixtureA.push({
		siteId: a.id,
		type: "pageview",
		name: null,
		receivedAt: new Date(LEGACY_AT),
		properties: {},
		hostname: "example.test",
		path: "/old",
		params: {},
		hasClickId: false,
	});
	const fixtureB = SESSIONS.filter((s) => s.site === "B").flatMap((s) =>
		eventsOf(b, s),
	);
	await load([...fixtureA, ...fixtureB]);
	add(
		"the fixture, site A",
		a.id,
		a.timeZone,
		fixtureA,
		[range("2026-10-24", "2026-10-27")],
		[
			range("2026-10-20", "2026-10-29"),
			// The day of 25 hours and the day of 23.
			range("2026-10-25", "2026-10-26"),
			range("2026-03-28", "2026-03-31"),
			range("2026-03-01", "2026-03-31"),
		],
	);
	add(
		"the fixture, site B",
		b.id,
		b.timeZone,
		fixtureB,
		[range("2026-10-24", "2026-10-27")],
		[range("2026-10-25", "2026-10-26")],
	);

	// A slice of the demo data: the two largest sites of a small dataset.
	const END = "2026-11-01";
	const options = {
		seed: "equivalence",
		endDate: new Date(`${END}T00:00:00Z`),
		scale: 0.3,
	};
	const planned = planSites(options)
		.filter((site) => site.kind === "active")
		.sort((x, y) => y.sessionsPerDay - x.sessionsPerDay)
		.slice(0, 2);
	for (const [i, plan] of planned.entries()) {
		const site = await create(`demo-${i}`, plan.timeZone);
		const events = [...siteBatches(plan, options, site.id)].flat();
		await load(events);
		add(
			`demo data, ${plan.timeZone}, ${events.length} events`,
			site.id,
			plan.timeZone,
			events,
			[range(addDays(END, -30), END)],
			[
				range(addDays(END, -90), END),
				range(addDays(END, -7), END),
				range(addDays(END, -40), addDays(END, -39)),
			],
		);
	}

	// The edges, one site for each zone and week.
	for (const [i, edge] of EDGES.entries()) {
		const site = await create(`edge-${i}`, edge.timeZone);
		const cut = await pool.query<{ at: Date }>(
			`select (g.d at time zone $2::text) as at
			 from generate_series($1::date::timestamp, $1::date::timestamp + make_interval(days => $3::int), interval '1 day') as g(d)
			 order by 1`,
			[edge.from, edge.timeZone, edge.days],
		);
		const cuts = cut.rows.map((row) => row.at);
		expect(cuts).toHaveLength(edge.days + 1);
		const events = edgeRows(site.id, i, cuts);
		await load(events);
		const end = addDays(edge.from, edge.days);
		add(
			`edges, ${edge.name}`,
			site.id,
			edge.timeZone,
			events,
			[range(edge.from, end)],
			[
				// The middle day, which is the day the clocks change where they do.
				range(addDays(edge.from, 1), addDays(edge.from, 2)),
				// Wider than the rows, so nothing is cut.
				range(addDays(edge.from, -2), addDays(end, 2)),
				// Before the rows. An empty range.
				range(addDays(edge.from, -12), addDays(edge.from, -9)),
			],
		);
	}
}, 120_000);

// =====================================================================
// THE COMPARISONS
// =====================================================================

interface Comparison {
	what: string;
	run: () => Promise<{ empty: boolean }>;
}

/** Runs the comparisons a few at a time. The first difference fails the test. */
async function compareAll(comparisons: Comparison[]): Promise<number> {
	let next = 0;
	let withRows = 0;
	const worker = async () => {
		while (next < comparisons.length) {
			const mine = comparisons[next++] as Comparison;
			const { empty } = await mine.run();
			if (!empty) withRows++;
		}
	};
	await Promise.all(Array.from({ length: 6 }, worker));
	return withRows;
}

const said = (range: LocalDateRange) =>
	`${range.startDate} to ${range.endDate}`;

const seriesHasRows = (result: SeriesResult) =>
	result.points.some((point: SeriesPoint) =>
		Object.values(point.values).some((v) => v !== null && v !== 0),
	);

function compareSeries(dataset: Dataset, query: SeriesQuery, what: string) {
	return {
		what,
		run: async () => {
			const want = await referenceSeries(reference, query);
			const got = await store.timeSeries(query);
			expect(got, `${dataset.name}: ${what}`).toEqual(want);
			return { empty: !seriesHasRows(want) };
		},
	};
}

function compareBreakdown(
	dataset: Dataset,
	query: BreakdownQuery,
	what: string,
) {
	return {
		what,
		run: async () => {
			const want = await referenceBreakdown(reference, query);
			const got = await store.breakdown(query);
			expect(got, `${dataset.name}: ${what}`).toEqual(want);
			return { empty: want.rows.length === 0 };
		},
	};
}

function filterOf(
	dataset: Dataset,
	dimension: AvailableDimension,
	operator: Operator,
): QueryFilter {
	const [one, two] = dataset.values[dimension];
	const values: Record<Operator, string[]> = {
		eq: [one],
		neq: [one],
		// A part of the value in the other case, so the match is by part and
		// without regard to case.
		contains: [one.slice(1, 5).toUpperCase() || one],
		in: [two, one, "no such value"],
	};
	return {
		dimension,
		propertyKey: dimension === "event_property" ? dataset.propertyKey : null,
		operator,
		values: values[operator],
	};
}

let turn = 0;
/** One of a list, the next one each time, so every member gets its turn. */
const taking = <T>(list: readonly T[]): T => list[turn++ % list.length] as T;

interface FilterCase {
	said: string;
	filters: QueryFilter[];
}

/**
 * No filter, then each operator on an event dimension, on a session
 * dimension, and on both at once. Only dimensions that every metric may be
 * asked with, so a session metric gets session dimensions alone.
 */
function filterCases(dataset: Dataset, metrics: Metric[]): FilterCase[] {
	const allowed = (list: readonly AvailableDimension[]) =>
		list.filter((d) => metrics.every((m) => isAllowedPair(m, d)));
	const eventDimensions = allowed(EVENT_DIMENSIONS);
	const sessionDimensions = allowed(SESSION_DIMENSIONS);
	const cases: FilterCase[] = [{ said: "no filter", filters: [] }];
	for (const [i, operator] of OPERATORS.entries()) {
		const other = OPERATORS[(i + 1) % OPERATORS.length] as Operator;
		const s = taking(sessionDimensions);
		cases.push({
			said: `${operator} on ${s}`,
			filters: [filterOf(dataset, s, operator)],
		});
		if (eventDimensions.length === 0) continue;
		const e = taking(eventDimensions);
		cases.push({
			said: `${operator} on ${e}`,
			filters: [filterOf(dataset, e, operator)],
		});
		cases.push({
			said: `${operator} on ${e} and ${other} on ${s}`,
			filters: [filterOf(dataset, e, operator), filterOf(dataset, s, other)],
		});
	}
	return cases;
}

const grainOf = (grain: "event" | "session") =>
	METRICS.filter((m) => METRIC_GRAIN[m] === grain);

/** Each metric alone, every metric, each grain, and two mixes with and without visitors. */
const METRIC_SETS: Metric[][] = [
	...METRICS.map((m) => [m]),
	[...METRICS],
	grainOf("event"),
	grainOf("session"),
	["visitors", "pageviews"],
	["pageviews", "events"],
];

/** What a range other than a dataset's main one is asked for. */
const LIGHT_METRIC_SETS: Metric[][] = [
	[...METRICS],
	["visitors"],
	["visitors", "pageviews"],
	grainOf("session"),
];
const LIGHT_METRICS: Metric[] = ["visitors", "pageviews", "sessions"];

const INTERVALS_ASKED: SeriesQuery["interval"][] = ["all", "day", "hour"];

function seriesComparisons(
	dataset: Dataset,
	range: LocalDateRange,
	full: boolean,
	kinds?: readonly ActorKind[],
): Comparison[] {
	const ofKinds = kinds === undefined ? "" : `, kinds ${kinds.join(" ")}`;
	const out: Comparison[] = [];
	const days = daysBetween(range.startDate, range.endDate);
	for (const interval of INTERVALS_ASKED) {
		if (interval === "hour" && days > LIMITS.maxHourlyRangeDays) continue;
		// The hour only changes how the buckets are made, which no statement
		// does for itself, so it is asked with fewer filters.
		const every = full && interval !== "hour";
		for (const metrics of full ? METRIC_SETS : LIGHT_METRIC_SETS) {
			const cases = filterCases(dataset, metrics);
			const asked = every
				? cases
				: [cases[0] as FilterCase, taking(cases.slice(1))];
			for (const one of asked) {
				out.push(
					compareSeries(
						dataset,
						{
							siteId: dataset.siteId,
							timeZone: dataset.timeZone,
							range,
							interval,
							metrics,
							filters: one.filters,
							...(kinds === undefined ? {} : { kinds }),
						},
						`series of ${metrics.join(", ")} by ${interval}, ${said(range)}, ${one.said}${ofKinds}`,
					),
				);
			}
		}
	}
	return out;
}

function breakdownQuery(
	dataset: Dataset,
	range: LocalDateRange,
	dimension: AvailableDimension,
	metrics: Metric[],
	filters: QueryFilter[],
	over: Partial<BreakdownQuery> = {},
): BreakdownQuery {
	return {
		siteId: dataset.siteId,
		timeZone: dataset.timeZone,
		range,
		dimension,
		propertyKey: dimension === "event_property" ? dataset.propertyKey : null,
		metrics,
		filters,
		sortBy: metrics[0] as Metric,
		direction: "desc",
		limit: LIMITS.maxPageSize,
		offset: 0,
		...over,
	};
}

/**
 * Every allowed pair. `visitors` is asked with every filter case, because its
 * statement has the most forms. Every other metric is asked with no filter
 * and with one case of each kind (a filter on a session dimension, on an
 * event dimension, on both), the operator taking turns.
 */
function breakdownComparisons(
	dataset: Dataset,
	range: LocalDateRange,
	full: boolean,
	actorKinds?: readonly ActorKind[],
): Comparison[] {
	const ofKinds =
		actorKinds === undefined ? "" : `, kinds ${actorKinds.join(" ")}`;
	const out: Comparison[] = [];
	for (const metric of full ? METRICS : LIGHT_METRICS) {
		for (const dimension of ALLOWED_PAIRS[metric]) {
			const cases = filterCases(dataset, [metric]);
			const kinds = [0, 1, 2]
				.map((kind) => cases.slice(1).filter((_, i) => i % 3 === kind))
				.filter((list) => list.length > 0)
				.map((list) => taking(list));
			const asked = !full
				? [cases[0] as FilterCase, taking(cases.slice(1))]
				: metric === "visitors"
					? cases
					: [cases[0] as FilterCase, ...kinds];
			for (const one of asked) {
				out.push(
					compareBreakdown(
						dataset,
						breakdownQuery(
							dataset,
							range,
							dimension,
							[metric],
							one.filters,
							actorKinds === undefined ? {} : { kinds: actorKinds },
						),
						`breakdown of ${metric} by ${dimension}, ${said(range)}, ${one.said}${ofKinds}`,
					),
				);
			}
		}
	}
	return out;
}

describe("the rows the comparisons run on", () => {
	it("hold the fixture, a slice of the demo data and the edges of six weeks", () => {
		expect(datasets.map((d) => d.name)).toEqual([
			"the fixture, site A",
			"the fixture, site B",
			expect.stringMatching(/^demo data, /),
			expect.stringMatching(/^demo data, /),
			...EDGES.map((edge) => `edges, ${edge.name}`),
		]);
	});

	it("hold a few thousand generated events, and a filter value for every dimension", async () => {
		const counted = await scratch().pool.query<{ slug: string; n: number }>(
			`select s.slug, count(*)::int as n from events e join sites s on s.id = e.site_id group by 1 order by 1`,
		);
		const bySlug = new Map(counted.rows.map((row) => [row.slug, row.n]));
		const demo = (bySlug.get("demo-0") ?? 0) + (bySlug.get("demo-1") ?? 0);
		console.log(
			`equivalence rows: ${[...bySlug].map(([slug, n]) => `${slug} ${n}`).join(", ")}`,
		);
		expect(demo).toBeGreaterThan(2000);
		expect(demo).toBeLessThan(12000);
		for (const dataset of datasets.filter((d) => d.name.startsWith("edges"))) {
			for (const dimension of [...SESSION_DIMENSIONS, ...EVENT_DIMENSIONS]) {
				expect(dataset.values[dimension][0], dimension).not.toBe("none");
			}
		}
	});

	it("hold the trap at each end: a session a range cuts, with no event inside the range", async () => {
		// Counted from the session rows alone, these would be visitors of the
		// range. The reference counts events, and they have none in it. One kind
		// starts before the range and is last active inside it. The other starts
		// inside it and has its every event after it.
		for (const dataset of datasets.filter((d) => d.name.startsWith("edges"))) {
			const range = dataset.main[0] as LocalDateRange;
			const found = await scratch().pool.query<{ early: number; late: number }>(
				`with r as (
					select ($2::date::timestamp at time zone $4::text) as from_at,
					       ($3::date::timestamp at time zone $4::text) as to_at
				)
				select
					count(*) filter (where s.started_at < r.from_at and s.last_activity_at >= r.from_at)::int as early,
					count(*) filter (where s.started_at >= r.from_at and s.started_at < r.to_at and s.last_activity_at >= r.to_at)::int as late
				from sessions s, r
				where s.site_id = $1::uuid
					and not exists (
						select 1 from events e
						where e.session_id = s.id and e.received_at >= r.from_at and e.received_at < r.to_at
					)`,
				[dataset.siteId, range.startDate, range.endDate, dataset.timeZone],
			);
			expect(found.rows[0]?.early, dataset.name).toBeGreaterThanOrEqual(3);
			expect(found.rows[0]?.late, dataset.name).toBeGreaterThanOrEqual(2);
		}
	});

	it("hold the three things the count of visitors from sessions rests on", async () => {
		// The comparison is only owed on rows the write path can make. See
		// `session-invariants.itest.ts` for the write path itself.
		const found = await scratch().pool.query(`
			select
				(select count(*)::int from events e join sessions s on s.id = e.session_id
				 where e.visitor_id is distinct from s.visitor_id) as another_visitor,
				(select count(*)::int from events e join sessions s on s.id = e.session_id
				 where e.received_at < s.started_at or e.received_at > s.last_activity_at) as outside_its_session,
				(select count(*)::int from events e
				 where e.session_id is not null
					and not exists (select 1 from sessions s where s.id = e.session_id and s.site_id = e.site_id)) as no_session_row,
				(select count(*)::int from sessions s
				 where not exists (select 1 from events e where e.session_id = s.id and e.site_id = s.site_id)) as session_with_no_event`);
		expect(found.rows[0]).toEqual({
			another_visitor: 0,
			outside_its_session: 0,
			no_session_row: 0,
			session_with_no_event: 0,
		});
	});
});

describe("the store answers as the statements before #158 did", () => {
	it("for a series and for totals: every metric set, interval and filter", async () => {
		const comparisons = datasets.flatMap((dataset) => [
			...dataset.main.flatMap((r) => seriesComparisons(dataset, r, true)),
			...dataset.others.flatMap((r) => seriesComparisons(dataset, r, false)),
		]);
		const withRows = await compareAll(comparisons);
		console.log(
			`equivalence: ${comparisons.length} series compared, ${withRows} of them with a number that is not zero`,
		);
		expect(comparisons.length).toBeGreaterThan(1000);
		expect(withRows).toBeGreaterThan(comparisons.length / 2);
	}, 300_000);

	it("for a breakdown: every allowed pair of a metric and a dimension, and every filter", async () => {
		const comparisons = datasets.flatMap((dataset) => [
			...dataset.main.flatMap((r) => breakdownComparisons(dataset, r, true)),
			...dataset.others.flatMap((r) => breakdownComparisons(dataset, r, false)),
		]);
		const withRows = await compareAll(comparisons);
		console.log(
			`equivalence: ${comparisons.length} breakdowns compared, ${withRows} of them with rows`,
		);
		expect(comparisons.length).toBeGreaterThan(1000);
		expect(withRows).toBeGreaterThan(comparisons.length / 2);
	}, 300_000);

	it("for a breakdown of several metrics, sorted each way and read page by page to the last one", async () => {
		const comparisons: Comparison[] = [];
		let pagesRead = 0;
		let partialLastPages = 0;
		let walksOfSeveralPages = 0;
		const wanted = datasets.filter((d) =>
			[
				"the fixture, site A",
				"edges, UTC",
				"edges, Havana, no midnight",
			].includes(d.name),
		);
		for (const dataset of wanted) {
			const range = dataset.main[0] as LocalDateRange;
			for (const dimension of [...SESSION_DIMENSIONS, ...EVENT_DIMENSIONS]) {
				for (const grain of ["event", "session"] as const) {
					const metrics = grainOf(grain).filter((m) =>
						isAllowedPair(m, dimension),
					);
					if (metrics.length === 0) continue;
					const sorts: SortField[] = [...metrics, SORT_VALUE];
					for (const sortBy of sorts) {
						for (const direction of DIRECTIONS) {
							// Cycle independently. Three calls to taking per walk used
							// to lock both choices to the same slot for the whole test.
							// A single row per page also exercises short lists like device.
							const walk = comparisons.length;
							const filters =
								walk % 3 === 2
									? taking(filterCases(dataset, metrics).slice(1)).filters
									: [];
							const limit = 1 + (walk % 4);
							comparisons.push({
								what: "pages",
								run: async () => {
									let pages = 0;
									let rows = 0;
									for (let offset = 0; ; offset += limit) {
										const query = breakdownQuery(
											dataset,
											range,
											dimension,
											metrics,
											filters,
											{
												sortBy,
												direction: direction as Direction,
												limit,
												offset,
											},
										);
										const want = await referenceBreakdown(reference, query);
										const got = await store.breakdown(query);
										expect(
											got,
											`${dataset.name}: ${metrics.join(", ")} by ${dimension}, sorted by ${sortBy} ${direction}, ${limit} rows from ${offset}`,
										).toEqual(want);
										pages++;
										pagesRead++;
										rows += want.rows.length;
										if (!want.hasMore) {
											if (want.rows.length > 0 && want.rows.length < limit) {
												partialLastPages++;
											}
											break;
										}
										if (pages > 40) throw new Error("The pages do not end.");
									}
									if (pages > 2) walksOfSeveralPages++;
									return { empty: rows === 0 };
								},
							});
						}
					}
				}
			}
		}
		const withRows = await compareAll(comparisons);
		console.log(
			`equivalence: ${comparisons.length} sorted breakdowns read to the end in ${pagesRead} pages, ${walksOfSeveralPages} over more than two pages, ${partialLastPages} ending on a page that is not full, ${withRows} with rows`,
		);
		expect(walksOfSeveralPages).toBeGreaterThan(comparisons.length / 4);
		expect(partialLastPages).toBeGreaterThan(20);
		expect(withRows).toBeGreaterThan(comparisons.length / 2);
	}, 300_000);

	it("for the pages past the last row and at the row limit", async () => {
		const dataset = datasets.find((d) => d.name === "edges, UTC") as Dataset;
		const range = dataset.main[0] as LocalDateRange;
		const comparisons: Comparison[] = [];
		for (const dimension of ["channel", "page_path"] as const) {
			for (const [limit, offset] of [
				[10, 500],
				[100, 950],
				[100, 1000],
				[1, 0],
			] as const) {
				comparisons.push(
					compareBreakdown(
						dataset,
						breakdownQuery(dataset, range, dimension, ["visitors"], [], {
							limit,
							offset,
						}),
						`visitors by ${dimension}, ${limit} rows from ${offset}`,
					),
				);
			}
		}
		await compareAll(comparisons);
	});

	it("for a range and the period before it, asked together as compare does", async () => {
		let compared = 0;
		for (const dataset of datasets) {
			for (const range of [...dataset.main, ...dataset.others]) {
				for (const interval of ["all", "day"] as const) {
					for (const metrics of [
						[...METRICS],
						["visitors"],
						["visitors", "pageviews", "sessions"],
					] as Metric[][]) {
						const filters = taking(filterCases(dataset, metrics)).filters;
						const queries: SeriesQuery[] = [range, previousRange(range)].map(
							(r) => ({
								siteId: dataset.siteId,
								timeZone: dataset.timeZone,
								range: r,
								interval,
								metrics,
								filters,
							}),
						);
						const want = [
							await referenceSeries(reference, queries[0] as SeriesQuery),
							await referenceSeries(reference, queries[1] as SeriesQuery),
						];
						const got = await store.timeSeriesMany(queries);
						expect(
							got,
							`${dataset.name}: ${metrics.join(", ")} by ${interval}, ${said(range)} and the period before`,
						).toEqual(want);
						compared++;
					}
				}
			}
		}
		console.log(
			`equivalence: ${compared} ranges compared with the period before`,
		);
		expect(compared).toBeGreaterThan(100);
	}, 300_000);
});

describe("the store answers as the reference for the kinds asked for (#249)", () => {
	// The comparisons above ask for the default, people, on edge rows of every
	// kind. Here each other set of kinds is asked on every range of the edges.
	const KIND_SETS: (readonly ActorKind[])[] = [
		["crawler"],
		["bot", "person"],
		["agent", "bot", "crawler"],
		[...ACTOR_KINDS],
		[],
	];
	const edges = () => datasets.filter((d) => d.name.startsWith("edges"));

	it("holds rows of every kind, in sessions and without one", async () => {
		const found = await scratch().pool.query<{
			kind: string;
			sessions: number;
			lone: number;
		}>(
			`select k.kind,
				(select count(*)::int from sessions s where s.kind = k.kind and s.site_id = any($1::uuid[])) as sessions,
				(select count(*)::int from events e where e.kind = k.kind and e.session_id is null and e.site_id = any($1::uuid[])) as lone
			 from unnest($2::text[]) as k(kind) order by 1`,
			[edges().map((d) => d.siteId), [...ACTOR_KINDS]],
		);
		for (const row of found.rows) {
			expect(row.sessions, row.kind).toBeGreaterThan(10);
			expect(row.lone, row.kind).toBeGreaterThan(5);
		}
		const mismatched = await scratch().pool.query(
			"select 1 from events e join sessions s on s.id = e.session_id where e.kind <> s.kind",
		);
		expect(mismatched.rows).toEqual([]);
	});

	it("for a series and for totals", async () => {
		const comparisons = edges().flatMap((dataset) =>
			KIND_SETS.flatMap((kinds) =>
				[...dataset.main, ...dataset.others].flatMap((r) =>
					seriesComparisons(dataset, r, false, kinds),
				),
			),
		);
		const withRows = await compareAll(comparisons);
		console.log(
			`equivalence by kind: ${comparisons.length} series compared, ${withRows} of them with a number that is not zero`,
		);
		expect(withRows).toBeGreaterThan(comparisons.length / 2);
	}, 300_000);

	it("for a breakdown", async () => {
		const comparisons = edges().flatMap((dataset) =>
			KIND_SETS.flatMap((kinds) =>
				[...dataset.main, ...dataset.others].flatMap((r) =>
					breakdownComparisons(dataset, r, false, kinds),
				),
			),
		);
		const withRows = await compareAll(comparisons);
		console.log(
			`equivalence by kind: ${comparisons.length} breakdowns compared, ${withRows} of them with rows`,
		);
		expect(withRows).toBeGreaterThan(comparisons.length / 2);
	}, 300_000);
});

describe("the store answers as before under a filter on a session dimension (#163)", () => {
	// The comparisons above give a filter on a session dimension its turn among
	// the others. Here every session dimension is asked with every operator on
	// the main range of every dataset, the edges of 24 hours included, for the
	// totals, the series and every breakdown that counts visitors. The other
	// ranges are asked with a filter on each dimension the Overview's own cards
	// show, for what one Overview load asks.
	const OVERVIEW_FILTERS: AvailableDimension[] = [
		"channel",
		"source",
		"utm_campaign",
		"landing_page",
		"exit_page",
	];
	const cases = (
		dataset: Dataset,
		dimensions: readonly AvailableDimension[],
	): FilterCase[] =>
		dimensions.flatMap((dimension) =>
			OPERATORS.map((operator) => ({
				said: `${operator} on ${dimension}`,
				filters: [filterOf(dataset, dimension, operator)],
			})),
		);
	const asked = (dataset: Dataset) => [
		...dataset.main.map((range) => ({
			range,
			full: true,
			filters: cases(dataset, SESSION_DIMENSIONS),
		})),
		...dataset.others.map((range) => ({
			range,
			full: false,
			filters: cases(dataset, OVERVIEW_FILTERS),
		})),
	];

	it("for totals and a series", async () => {
		const comparisons: Comparison[] = [];
		for (const dataset of datasets) {
			for (const { range, full, filters } of asked(dataset)) {
				const days = daysBetween(range.startDate, range.endDate);
				const series: [SeriesQuery["interval"], Metric[]][] = [
					["all", [...METRICS]],
					["day", ["visitors"]],
				];
				if (full) series.push(["day", ["visitors", "pageviews", "events"]]);
				if (full && days <= LIMITS.maxHourlyRangeDays) {
					series.push(["hour", ["visitors"]]);
				}
				for (const one of filters) {
					for (const [interval, metrics] of series) {
						comparisons.push(
							compareSeries(
								dataset,
								{
									siteId: dataset.siteId,
									timeZone: dataset.timeZone,
									range,
									interval,
									metrics,
									filters: one.filters,
								},
								`series of ${metrics.join(", ")} by ${interval}, ${said(range)}, ${one.said}`,
							),
						);
					}
				}
			}
		}
		const withRows = await compareAll(comparisons);
		console.log(
			`equivalence under a session filter: ${comparisons.length} series compared, ${withRows} of them with a number that is not zero`,
		);
		expect(withRows).toBeGreaterThan(comparisons.length / 2);
	}, 300_000);

	it("for every breakdown", async () => {
		const comparisons: Comparison[] = [];
		for (const dataset of datasets) {
			for (const { range, full, filters } of asked(dataset)) {
				const metricSets: Metric[][] = full
					? [["visitors"], ["visitors", "pageviews"]]
					: [["visitors"]];
				const dimensions: AvailableDimension[] = full
					? [...SESSION_DIMENSIONS, ...EVENT_DIMENSIONS]
					: ["channel", "page_path"];
				for (const one of filters) {
					for (const metrics of metricSets) {
						for (const dimension of dimensions) {
							if (!metrics.every((m) => isAllowedPair(m, dimension))) continue;
							comparisons.push(
								compareBreakdown(
									dataset,
									breakdownQuery(
										dataset,
										range,
										dimension,
										metrics,
										one.filters,
									),
									`breakdown of ${metrics.join(", ")} by ${dimension}, ${said(range)}, ${one.said}`,
								),
							);
						}
					}
				}
			}
		}
		const withRows = await compareAll(comparisons);
		console.log(
			`equivalence under a session filter: ${comparisons.length} breakdowns compared, ${withRows} of them with rows`,
		);
		expect(withRows).toBeGreaterThan(comparisons.length / 2);
	}, 600_000);
});

describe("which statement a request gets", () => {
	// A fast statement is exact only for some requests, so the choice is part
	// of what makes the answers right. Each kind of request is sent through a
	// store that writes down its SQL, and the statement that counts is told
	// by a few words only it holds.
	const seen: string[] = [];
	let spied: PgEventStore;
	let dataset: Dataset;
	let range: LocalDateRange;

	beforeAll(() => {
		const pool = scratch().pool;
		// A client comes back from the pool many times and is wrapped once.
		const wrapped = new WeakSet<object>();
		const spy = {
			connect: async () => {
				const client = await pool.connect();
				if (wrapped.has(client)) return client;
				wrapped.add(client);
				const original = client.query.bind(client) as (
					...args: unknown[]
				) => unknown;
				// biome-ignore lint/suspicious/noExplicitAny: wraps the driver's overloads
				(client as any).query = (...args: unknown[]) => {
					const first = args[0] as string | { text?: string };
					const text = typeof first === "string" ? first : first?.text;
					if (text) seen.push(text);
					return original(...args);
				};
				return client;
			},
			end: async () => {},
		};
		// biome-ignore lint/suspicious/noExplicitAny: the dialect needs only connect and end
		spied = new PgEventStore(spy as any);
		dataset = datasets.find((d) => d.name === "edges, UTC") as Dataset;
		range = dataset.main[0] as LocalDateRange;
	});

	/** The statements that count, with white space made single. */
	const counting = () =>
		seen
			.filter((text) => text.includes('"m0"'))
			.map((text) => text.replace(/\s+/g, " "));

	const FORMS = {
		onePass: (text: string) =>
			text.includes("width_bucket(") &&
			!text.includes("group by 1, 2") &&
			!text.includes("cross join lateral"),
		// The count of visitors from session rows reads the events of a cut
		// session in a lateral probe too since #249, and has the events with
		// no session, which this one has not.
		bucketByBucket: (text: string) =>
			text.includes("cross join lateral") &&
			!text.includes("width_bucket(") &&
			!text.includes("e.session_id is null"),
		onePassInTwoSteps: (text: string) =>
			text.includes("width_bucket(e.received_at") &&
			text.includes("group by 1, 2") &&
			!text.includes("cross join lateral"),
		asItWas: (text: string) =>
			text.includes("group by 1 )") &&
			!text.includes("group by 1, 2") &&
			!text.includes("width_bucket(") &&
			!text.includes("union all"),
		fromSessions: (text: string) =>
			text.includes("union all") &&
			text.includes("e.session_id is null") &&
			text.includes("s.last_activity_at <") &&
			!text.includes("width_bucket("),
		fromSessionsByBucket: (text: string) =>
			text.includes("width_bucket(s.started_at") &&
			text.includes("cross join lateral") &&
			text.includes("e.session_id is null"),
		// Since #249 the sessions are joined among the kinds asked for, as
		// `left join (select ... from sessions where kind = ...) s`.
		bySessionOfEvents: (text: string) =>
			text.includes(" s on s.id = v.session_id") &&
			text.includes("count(distinct v.visitor_id)") &&
			!text.includes("union all"),
		twoSteps: (text: string) =>
			text.includes("e.visitor_id") &&
			text.includes("group by 1, 2 ) v group by v.dim") &&
			!text.includes("union all") &&
			!text.includes("v.session_id"),
	};
	type Form = keyof typeof FORMS;

	const onSession = () => [filterOf(dataset, "channel", "eq")];
	const onEvent = () => [filterOf(dataset, "page_path", "eq")];

	const seriesCases: [string, Metric[], () => QueryFilter[], Form[]][] = [
		["visitors, no filter", ["visitors"], () => [], ["bucketByBucket"]],
		[
			"visitors and page views, a filter on a page",
			["visitors", "pageviews"],
			onEvent,
			["bucketByBucket"],
		],
		[
			"visitors, a filter on a channel",
			["visitors"],
			onSession,
			["fromSessionsByBucket"],
		],
		[
			"visitors, filters on a channel and on an entry page",
			["visitors"],
			() => [...onSession(), filterOf(dataset, "landing_page", "neq")],
			["fromSessionsByBucket"],
		],
		[
			"visitors, filters on a page and on a channel",
			["visitors"],
			() => [...onEvent(), ...onSession()],
			["onePassInTwoSteps"],
		],
		[
			"visitors and page views, a filter on a channel",
			["visitors", "pageviews"],
			onSession,
			["onePassInTwoSteps"],
		],
		[
			"visitors and events, filters on a page and on a channel",
			["visitors", "events"],
			() => [...onEvent(), ...onSession()],
			["onePassInTwoSteps"],
		],
		["page views, no filter", ["pageviews"], () => [], ["onePass"]],
		[
			"page views, a filter on a channel",
			["pageviews"],
			onSession,
			["onePass"],
		],
		["sessions, no filter", ["sessions", "bounce_rate"], () => [], ["onePass"]],
		[
			"visitors and sessions, one statement for each table",
			["visitors", "sessions"],
			() => [],
			["bucketByBucket", "onePass"],
		],
	];
	for (const [said, metrics, filters, forms] of seriesCases) {
		it(`a series of ${said}`, async () => {
			seen.length = 0;
			await spied.timeSeries({
				siteId: dataset.siteId,
				timeZone: dataset.timeZone,
				range,
				interval: "day",
				metrics,
				filters: filters(),
			});
			const texts = counting();
			expect(texts).toHaveLength(forms.length);
			for (const [i, form] of forms.entries()) {
				const got = (Object.keys(FORMS) as Form[]).filter((name) =>
					FORMS[name](texts[i] as string),
				);
				expect(got, texts[i]).toEqual([form]);
			}
		});
	}

	const breakdownCases: [
		string,
		AvailableDimension,
		Metric[],
		() => QueryFilter[],
		Form,
	][] = [
		["visitors by channel", "channel", ["visitors"], () => [], "fromSessions"],
		[
			"visitors by exit page, a filter on a channel",
			"exit_page",
			["visitors"],
			onSession,
			"fromSessions",
		],
		[
			"visitors by channel, a filter on a page",
			"channel",
			["visitors"],
			onEvent,
			"bySessionOfEvents",
		],
		[
			"visitors by channel, filters on a page and on a channel",
			"channel",
			["visitors"],
			() => [...onEvent(), ...onSession()],
			"bySessionOfEvents",
		],
		[
			"visitors and page views by channel",
			"channel",
			["visitors", "pageviews"],
			() => [],
			"bySessionOfEvents",
		],
		["page views by channel", "channel", ["pageviews"], () => [], "asItWas"],
		[
			"page views and events by source, a filter on a channel",
			"source",
			["pageviews", "events"],
			onSession,
			"asItWas",
		],
		[
			"sessions and bounce rate by channel",
			"channel",
			["sessions", "bounce_rate"],
			() => [],
			"asItWas",
		],
		["visitors by page", "page_path", ["visitors"], () => [], "asItWas"],
		[
			"visitors by page, a filter on a page",
			"page_path",
			["visitors"],
			onEvent,
			"asItWas",
		],
		[
			"visitors by page, a filter on a channel",
			"page_path",
			["visitors"],
			onSession,
			"twoSteps",
		],
		[
			"visitors and page views by page",
			"page_path",
			["visitors", "pageviews"],
			() => [],
			"twoSteps",
		],
		[
			"visitors by event name",
			"event_name",
			["visitors"],
			() => [],
			"twoSteps",
		],
		[
			"visitors and events by a property",
			"event_property",
			["visitors", "events"],
			() => [],
			"twoSteps",
		],
		["page views by page", "page_path", ["pageviews"], () => [], "asItWas"],
	];
	for (const [said, dimension, metrics, filters, form] of breakdownCases) {
		it(`a breakdown of ${said}`, async () => {
			seen.length = 0;
			await spied.breakdown(
				breakdownQuery(dataset, range, dimension, metrics, filters()),
			);
			const texts = counting();
			expect(texts).toHaveLength(1);
			const got = (Object.keys(FORMS) as Form[]).filter((name) =>
				FORMS[name](texts[0] as string),
			);
			expect(got, texts[0]).toEqual([form]);
		});
	}

	it("has a case for every form, so none is told apart by nothing", () => {
		const used = new Set<Form>([
			...seriesCases.flatMap((one) => one[3]),
			...breakdownCases.map((one) => one[4]),
		]);
		expect([...used].sort()).toEqual((Object.keys(FORMS) as Form[]).sort());
	});
});
