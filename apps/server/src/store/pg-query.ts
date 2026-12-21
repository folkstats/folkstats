import { AUTOMATION_FLAGS, holdsEmailAddress } from "@folkstats/core";
import { type QueryExecutorProvider, type RawBuilder, sql } from "kysely";
import { KNOWN_COUNTRY_CODES } from "../country.js";
import { latestTime } from "../freshness.js";
import {
	ACTOR_KINDS,
	type ActorKind,
	type AvailableDimension,
	DEFAULT_KINDS,
	type Direction,
	isActorFilterDimension,
	isAllowedPair,
	isSessionDimension,
	LIMITS,
	METRIC_GRAIN,
	type Metric,
	type MetricValues,
	type Operator,
	type QueryFilter,
} from "../query/definitions.js";
import { daysBetween } from "../query/range.js";
import type { Channel } from "../sources/channels.js";
import type {
	ActorKey,
	ActorListQuery,
	ActorListResult,
	BreakdownQuery,
	BreakdownResult,
	BreakdownRow,
	BuyerPathsQuery,
	BuyerPathsResult,
	FirstPaymentQuery,
	FunnelCounts,
	FunnelQuery,
	FunnelResult,
	HostnameActivity,
	HostnameActivityQuery,
	JourneyItem,
	JourneyPosition,
	JourneyQuery,
	JourneyResult,
	JourneyRevenue,
	JourneySession,
	JourneyStep,
	LatestByKind,
	LinkProof,
	LiveCountry,
	LiveQuery,
	LiveResult,
	PurchaseTimeResult,
	RevenueBreakdownQuery,
	SeriesPoint,
	SeriesQuery,
	SeriesResult,
	SessionInvariants,
	SessionInvariantsQuery,
	SiteActivity,
	SiteActivityQuery,
	SiteActivityResult,
	StoredTrait,
	TrafficQuery,
	TrafficResult,
} from "./event-store.js";
import { AUTOMATION_BITS } from "./event-store.js";
import {
	actorRevenueSql,
	eventLinkJoinSql,
	sessionLinkJoinSql,
	sessionUserSql,
	sharedVisitorSql,
	userSessionIdsSql,
} from "./pg-identity.js";
import { conversionRevenue, siteRevenue } from "./pg-revenue-query.js";
import { escapeLike } from "./pg-site-store.js";

/**
 * The SQL of the query API (#13). It is the Postgres half of `EventStore`,
 * kept in its own file, and it is called only from `pg-event-store.ts`.
 *
 * Every piece of SQL that depends on the request is a value of one of the
 * maps below, found by a key that is a member of a fixed list. `lookup`
 * refuses a key that is not an own key of its map. Text from a request is
 * never joined into a statement. A filter value, a property key, a date, a
 * time zone, a limit and an offset are bound parameters. The only
 * identifiers made at run time are `m0`, `m1` and so on for a metric, and
 * `p0`, `p1` and so on for a count that is carried from one step of a
 * statement to the next, each from a counter, and they are quoted.
 *
 * Several statements changed with #158 so that a report on a large site
 * answers in time. Which statement a request gets is decided in
 * `seriesOfGrain` and `runBreakdown`, and each returns the rows of the one
 * statement there was before, which `query-equivalence.itest.ts` holds.
 *
 * Aliases. `e` is an event, `s` is a session, `v` is the rows of the step
 * before, and `c` is a session that a range cuts.
 */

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

/**
 * Event metrics counted in two steps (#158), for a statement that counts
 * visitors. Postgres counts `count(distinct ...)` by sorting every row, and a
 * site's events of 90 days do not fit a sort in memory. So the first step
 * makes one row for each visitor id, and for whatever else the statement
 * groups by, which Postgres does with a hash. `part` is what the first step
 * counts over the events of that row. The second step counts the rows that
 * have a visitor id, and adds the parts up.
 *
 * It is the same number. A row with no visitor id is one row of the first
 * step and is not counted by `count(v.visitor_id)`, as `count(distinct ...)`
 * does not count it. A sum of whole numbers is exact in `float8` far beyond
 * any count of events.
 */
const TWO_STEPS: Record<
	Metric,
	{ part: Fragment | null; whole: (part: Fragment) => Fragment } | null
> = {
	visitors: { part: null, whole: () => sql`count(v.visitor_id)::float8` },
	pageviews: {
		part: sql`count(*) filter (where e.type = 'pageview')`,
		whole: (part) => sql`coalesce(sum(${part}), 0)::float8`,
	},
	events: {
		part: sql`count(*)`,
		whole: (part) => sql`coalesce(sum(${part}), 0)::float8`,
	},
	// Session metrics are counted from the session rows and need no second step.
	sessions: null,
	bounce_rate: null,
	avg_session_duration: null,
	views_per_session: null,
};

/**
 * The select lists of the two steps for these event metrics. `parts` goes
 * after the columns the first step groups by and starts with a comma when it
 * holds anything. `wholes` is the list of the second step, named `m0`, `m1`
 * and so on, and reads the rows of the first under the alias `v`.
 */
function twoSteps(metrics: Metric[]): {
	parts: Fragment;
	wholes: Fragment;
} {
	const parts: Fragment[] = [];
	const wholes: Fragment[] = [];
	for (const [i, metric] of metrics.entries()) {
		const steps = lookup(TWO_STEPS, metric, "metric");
		if (steps === null) throw new Error("Not an event metric.");
		const part = sql.id(`p${i}`);
		if (steps.part !== null) parts.push(sql`, ${steps.part} as ${part}`);
		wholes.push(sql`${steps.whole(sql`v.${part}`)} as ${sql.id(`m${i}`)}`);
	}
	return { parts: sql.join(parts, sql``), wholes: sql.join(wholes) };
}

/**
 * A kind of actor as a literal of the statement's text (#249). Only a member
 * of `ACTOR_KINDS` is ever written, the one the list holds, so nothing from a
 * request becomes SQL. It is a literal and not a bound value so that the
 * planner sees, under any plan, a generic one included, that the condition
 * of a partial index on the kind holds (migration 0036).
 */
function kindLiteral(kind: ActorKind): Fragment {
	const found = ACTOR_KINDS.find((one) => one === kind);
	if (found === undefined) throw new Error("Unknown kind.");
	return sql.lit(found);
}

/**
 * The rows of `events` or `sessions` of the kinds asked for, as a relation
 * to read from in place of the table (#249). Left out, people only, so a
 * caller that names none counts people.
 *
 * Each index a report reads is split in two (migration 0036): one for people
 * with `where kind = 'person'`, in the shape it had before the kind, and a
 * twin for every other kind with the kind after the site and `where kind <>
 * 'person'`. So the rows are read in at most two branches. People are the
 * branch `kind = 'person'`, which only the people indexes answer. The other
 * kinds asked for are the branch `kind <> 'person' and kind in (...)`, which
 * only the twins answer. A request for both is the two branches as one
 * relation (`union all`), so a distinct count over it counts a visitor once
 * whichever branch its rows came from. The planner pulls the branches up and
 * gives each its own plan, with the statement's conditions on each. An empty
 * list reads nothing.
 *
 * This is the one place a statement chooses its rows by kind. The table
 * name is one of two fixed words.
 */
export function ofKinds(
	table: "events" | "sessions",
	kinds: readonly ActorKind[] | undefined,
): Fragment {
	const asked = new Set<ActorKind>(kinds ?? DEFAULT_KINDS);
	for (const kind of asked) kindLiteral(kind);
	const name = table === "events" ? sql`events` : sql`sessions`;
	const columns = sql.raw(TABLE_COLUMNS[table].join(", "));
	const branches: Fragment[] = [];
	if (asked.has("person")) {
		// The kind of this branch is the literal and not the column, so a
		// statement that reads the kind can still read the people index alone,
		// which holds no kind.
		branches.push(
			sql`select ${columns}, ${kindLiteral("person")}::text as kind from ${name} where kind = ${kindLiteral("person")}`,
		);
	}
	const others = ACTOR_KINDS.filter(
		(kind) => kind !== "person" && asked.has(kind),
	);
	if (others.length > 0) {
		branches.push(
			sql`select ${columns}, kind from ${name} where kind <> ${kindLiteral("person")} and kind in (${sql.join(others.map(kindLiteral))})`,
		);
	}
	if (branches.length === 0) {
		branches.push(sql`select ${columns}, kind from ${name} where false`);
	}
	return sql`(${sql.join(branches, sql` union all `)})`;
}

/**
 * The columns of the two tables but the kind, which `ofKinds` gives each
 * branch by itself. `kinds-plan.itest.ts` holds them equal to the tables'
 * own, so a column added later fails there first.
 */
const TABLE_COLUMNS = {
	events: [
		"id",
		"received_at",
		"type",
		"site_id",
		"name",
		"properties",
		"visitor_id",
		"session_id",
		"hostname",
		"path",
		"params",
		"has_click_id",
		"origin",
		"user_id",
		"underlying_kind",
		"declared_bot",
	],
	sessions: [
		"id",
		"site_id",
		"visitor_id",
		"started_at",
		"last_activity_at",
		"entry_page",
		"exit_page",
		"pageviews",
		"events",
		"duration_seconds",
		"bounce",
		"channel",
		"source",
		"referrer_host",
		"utm_source",
		"utm_medium",
		"utm_campaign",
		"utm_term",
		"utm_content",
		"landing_page",
		"rules_version",
		"automation",
		"bot_version",
		"bot_reasons",
		"bot_protected",
		"saw_script",
		"underlying_kind",
		"device",
		"browser",
		"browser_major",
		"os",
		"os_major",
		"country",
	],
} as const;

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

/**
 * The same filter for an event that has no session. Its session dimensions
 * have no value, which is what the left join to `sessions` gives such an
 * event. So `neq` lets it through and every other operator does not.
 */
function predicateWithNoSession(filter: QueryFilter): Fragment {
	if (!isSessionDimension(filter.dimension)) {
		throw new Error("Not a session dimension.");
	}
	return lookup(
		OPERATOR_SQL,
		filter.operator,
		"operator",
	)(sql`null::text`, filter.values);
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
	// The kind of an event is read from the event, and of a session from the
	// session (#249), by reading the rows of those kinds (`ofKinds`). An event
	// of a session has its session's kind, so the sessions joined to the
	// events are read among the same kinds, which changes no row and lets the
	// join read the sessions' own index for those kinds.
	const conditions =
		grain === "event"
			? [
					sql`e.site_id = ${siteId}::uuid`,
					sql`e.received_at >= ${from}::timestamptz`,
					sql`e.received_at < ${to}::timestamptz`,
				]
			: [
					sql`s.site_id = ${siteId}::uuid`,
					sql`s.started_at >= ${from}::timestamptz`,
					sql`s.started_at < ${to}::timestamptz`,
				];
	const where = sql.join(
		[...conditions, ...filters.map(predicate), ...extra],
		sql` and `,
	);
	if (grain === "session") {
		return {
			from: sql`${ofKinds("sessions", kinds)} s`,
			where,
			time: sql`s.started_at`,
		};
	}
	const events = ofKinds("events", kinds);
	return {
		from: joinSession
			? sql`${events} e left join ${ofKinds("sessions", kinds)} s on s.id = e.session_id and s.site_id = e.site_id`
			: sql`${events} e`,
		where,
		time: sql`e.received_at`,
	};
}

/** The unpaginated additive half of a mixed breakdown (#399). Rank
 * only after the two sources have been combined by label. */
export function nativeCounts(query: BreakdownQuery, from: Date, to: Date) {
	const d = query.dimension;
	if (d === "kind") throw new Error("Cannot combine actor kinds.");
	const extra =
		d === "event_property"
			? [sql`jsonb_exists(e.properties,${query.propertyKey}::text)`]
			: [];
	const src = source(
		"event",
		query.siteId,
		query.kinds,
		from,
		to,
		needsSession(d, query.filters),
		query.filters,
		extra,
	);
	return sql`select ${column(d, query.propertyKey)} as dim, count(*) filter(where e.type='pageview') as pageviews, count(*) as events, null::bigint as visitors
 from ${src.from} where ${src.where} group by 1`;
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
export async function resolveRange(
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

/**
 * One read for both the summary sort and freshness. A live secret adds
 * one row even before any delivery. Read only the verification time
 * (#42), never sealed data, Stripe event bodies or the revenue history.
 */
async function latestByKind(
	exec: QueryExecutorProvider,
	ids: readonly string[],
): Promise<Map<string, LatestByKind>> {
	const out = new Map<string, LatestByKind>();

	if (ids.length === 0) return out;
	for (const id of ids) {
		out.set(id, { browser: null, server: null, request: null });
	}
	const rows = await sql<{ site_id: string; origin: string; at: Date | null }>`
		select site_id, origin, at from site_latest_events
		where site_id = any(${ids}::uuid[])
		union all
		select site_id, 'stripe', last_verified_at from stripe_webhook_secrets
		where livemode and site_id = any(${ids}::uuid[])`.execute(exec);
	for (const row of rows.rows) {
		const kinds = out.get(row.site_id);
		if (kinds === undefined) throw new Error(NOT_ASKED_FOR);
		if (
			row.origin === "browser" ||
			row.origin === "server" ||
			row.origin === "request" ||
			row.origin === "stripe"
		) {
			kinds[row.origin] = row.at;
		}
	}
	return out;
}

/** The latest event of one site, of any kind and of each kind. */
export async function latestOfSite(
	exec: QueryExecutorProvider,
	siteId: string,
): Promise<{ lastEventAt: Date | null; lastEventAtByKind: LatestByKind }> {
	const kinds = await latestByKind(exec, [siteId]);
	const byKind = kinds.get(siteId);
	if (byKind === undefined) throw new Error(NOT_ASKED_FOR);
	return { lastEventAt: latestTime(byKind), lastEventAtByKind: byKind };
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
export function buckets(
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

/**
 * One grain's metrics over every bucket of the range.
 *
 * Three statements, and which one is sent depends on the request alone
 * (#158). Each returns the rows the first one returns, which a test checks
 * against the statement as it was before there were three
 * (`query-equivalence.itest.ts`).
 *
 *   1. ONE PASS. Every row of the range is read once and goes to the bucket
 *      whose start is the last one at or before its time. The buckets tile the
 *      range and the rows are inside it, so that is the bucket whose
 *      `[start, end)` holds the time, and a row lands in exactly one. The
 *      search is one binary search of the starts for each row. Sent for
 *      session metrics, and for event metrics when visitors are not asked for.
 *   2. BUCKET BY BUCKET. Visitors, with no filter on a session dimension. For
 *      each bucket the events from its start to its end are read by the index
 *      of the site and time, and counted in two steps (`TWO_STEPS`). An event
 *      is in the bucket whose `[start, end)` holds its time, which is the
 *      bucket of statement 1, because the buckets tile the range. Measured
 *      2026-12-08 on a site with 1.26 million events in 90 days: 243 ms for
 *      90 days by day, where one pass in two steps took 507 ms and one pass
 *      with `count(distinct ...)` 974 ms.
 *   3. ONE PASS IN TWO STEPS. Visitors with another metric beside them and a
 *      filter on a session dimension, or visitors with filters on both kinds
 *      of dimension. The events are joined to their sessions once, as in
 *      statement 1, and counted in two steps. Bucket by bucket would join for
 *      every bucket.
 *   4. FROM SESSIONS BY BUCKET (#163). Visitors alone, with every filter on a
 *      session dimension. Counted from the session rows, and from the events
 *      of the sessions a bucket's edge cuts (`visitorsFromSessionsByBucket`).
 */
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
	const made = buckets(query.interval, query.timeZone, query.range, from, to);
	const twoStep = grain === "event" && metrics.includes("visitors");
	if (
		twoStep &&
		metrics.length === 1 &&
		query.filters.length > 0 &&
		query.filters.every((f) => isSessionDimension(f.dimension))
	) {
		const result = await sql<GroupRow>`
			with b as (
				select row_number() over (order by start_at) as n, start_at, end_at, label
				from (${made}) as made
			),
			starts as (select array_agg(start_at order by start_at) as at from b),
			a as (${visitorsFromSessionsByBucket(query.siteId, query.kinds, from, to, query.filters)}
			)
			select b.start_at, b.end_at, b.label, coalesce(a."m0", 0) as "m0"
			from b left join a on a.n = b.n
			order by b.n`.execute(exec);
		return result.rows;
	}
	if (twoStep && !joinSession) {
		const { parts, wholes } = twoSteps(metrics);
		const outputs = sql.join(metrics.map((_, i) => sql`a.${sql.id(`m${i}`)}`));
		// The range is in the conditions as well as the bucket, so the planner
		// leaves out the partitions of other months before it runs anything.
		const result = await sql<GroupRow>`
			with b as (
				select row_number() over (order by start_at) as n, start_at, end_at, label
				from (${made}) as made
			)
			select b.start_at, b.end_at, b.label, ${outputs}
			from b cross join lateral (
				select ${wholes}
				from (
					select e.visitor_id${parts}
					from ${src.from}
					where ${src.where} and e.received_at >= b.start_at and e.received_at < b.end_at
					group by e.visitor_id
				) v
			) a
			order by b.n`.execute(exec);
		return result.rows;
	}
	const outputs = sql.join(
		metrics.map((metric, i) => {
			const alias = sql.id(`m${i}`);
			return lookup(METRIC_SQL, metric, "metric").zeroWhenEmpty
				? sql`coalesce(a.${alias}, 0) as ${alias}`
				: sql`a.${alias} as ${alias}`;
		}),
	);
	let counted: Fragment;
	if (twoStep) {
		const { parts, wholes } = twoSteps(metrics);
		counted = sql`
				select v.n, ${wholes}
				from (
					select width_bucket(${src.time}, starts.at) as n, e.visitor_id${parts}
					from starts, ${src.from}
					where ${src.where}
					group by 1, 2
				) v
				group by v.n`;
	} else {
		counted = sql`
				select width_bucket(${src.time}, starts.at) as n, ${selectMetrics(metrics)}
				from starts, ${src.from}
				where ${src.where}
				group by 1`;
	}
	const result = await sql<GroupRow>`
		with b as (
			select row_number() over (order by start_at) as n, start_at, end_at, label
			from (${made}) as made
		),
		starts as (select array_agg(start_at order by start_at) as at from b),
		a as (${counted}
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

export async function runSeries(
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
	if (query.conversions && points.length) {
		// Match the exact half-open buckets used by the visitor denominator.
		// In a fall-back hour two buckets can have the same local label.
		const src = source(
			"event",
			query.siteId,
			query.kinds,
			from,
			to,
			needsSession(null, query.filters),
			query.filters,
		);
		const starts = points.map((point) => point.start.toISOString());
		const counts = await markedVisitors(
			exec,
			query,
			from,
			to,
			points.map((_, i) => String(i + 1)),
			sql`width_bucket(e.received_at,${starts}::timestamptz[])::text`,
			src,
			starts,
		);
		if (counts)
			for (const [i, point] of points.entries()) {
				const visitors = counts.get(String(i + 1)) ?? 0;
				point.conversions = {
					visitors,
					rate: point.values.visitors ? visitors / point.values.visitors : null,
				};
			}
	}
	return {
		from,
		to,
		points,
		...(await latestOfSite(exec, query.siteId)),
	};
}

/**
 * A session this long or longer is looked for through its own small index
 * (`sessions_site_long`, migration `0011`). The text is the same as in the
 * index, so the planner can tell the index answers the condition. It is a
 * count of hours and not "1 day", which is 23 or 25 hours where the clocks
 * change.
 */
const LONG = sql`interval '24 hours'`;
const IS_LONG = sql`(s.last_activity_at - s.started_at) >= interval '24 hours'`;

/**
 * Visitors by a session dimension, counted from the session rows (#158).
 *
 * The statement before it read every event of the range, joined each to its
 * session and counted distinct visitor ids for each value: 3.6 seconds for a
 * site with 1.26 million events in 90 days. A site has three events for each
 * session, and the session row already holds the visitor id and the value.
 * So this reads the sessions. Measured 2026-12-08 on the same site: 220 ms.
 *
 * Three parts, added up and then counted in two steps.
 *
 *   A. Sessions that start in the range and were last active before its end.
 *      Each gives its value and its visitor id, from the session row alone.
 *   B. Sessions the range cuts: started before it and active in it or after
 *      it, or started in it and active after its end. A session row cannot
 *      say whether one of these has an event inside the range, so their
 *      events in the range are read, and each event gives its session's value
 *      and its own visitor id. They are few. They are found by start time
 *      within 24 hours of the edge, and beyond that through the index of
 *      sessions that last 24 hours or longer, so the search does not grow
 *      with the history of the site. Their events are read one session at a
 *      time by the index of the site, visitor id and time, from the
 *      session's start to its last activity (the review of #249: written as
 *      a join, Postgres read every event of the site in the range a second
 *      time, from the index by site, kind and time, and hashed it against
 *      the few cut sessions, on `main` as well). The range is in the
 *      conditions as constants too, so the planner keeps only its months,
 *      and `offset 0` keeps the subquery a probe for each session, which
 *      Postgres would otherwise turn back into the join.
 *   C. Events with no session. Each gives no value and its visitor id.
 *
 * IT IS THE SAME ANSWER ONLY WHILE THREE THINGS HOLD for every row. Each is
 * held by a test of the write path (`session-invariants.itest.ts`), and
 * `insertBatch` keeps the second by itself.
 *
 *   1. An event carries the visitor id of its session. Otherwise A counts a
 *      session's id where the events hold another.
 *   2. An event's time lies from its session's start to its last activity,
 *      both included. Otherwise a session that A or B leaves out, because
 *      its row lies outside the range, has an event inside it, or a session
 *      A counts has no event inside it.
 *   3. A session row and its events exist together. An event that names a
 *      session has that row, or C misses it, and a session row has at least
 *      one event, or A counts a session that no event stands for.
 *
 * And a fourth since #249. An event of a session has its session's kind,
 * because A and B read the kind of a session from its row and C, like every
 * other statement, from the event. `insertBatch` copies the stored row's
 * kind to each event it writes (`kinds.itest.ts`), and whatever changes a
 * kind later changes the row and its events in one transaction.
 *
 * Whatever deletes events later (a prune, #102, or a delete of one
 * visitor's rows) has to take the sessions whose events it removes with
 * them, or the third stops holding and this statement must go.
 *
 * It is sent only where it is exact: `visitors` alone, by a session
 * dimension, with no filter on an event dimension. A filter on a session
 * dimension is applied to the sessions of A and B. In C it is applied to a
 * row with no value, as the left join of the statement before did, so `neq`
 * keeps those events and every other operator drops them.
 */
function visitorsFromSessions(
	siteId: string,
	kinds: readonly ActorKind[] | undefined,
	from: Date,
	to: Date,
	dim: Fragment,
	sessionFilters: QueryFilter[],
): Fragment {
	const site = sql`${siteId}::uuid`;
	const kindSessions = ofKinds("sessions", kinds);
	const kindEvents = ofKinds("events", kinds);
	const start = sql`${from}::timestamptz`;
	const end = sql`${to}::timestamptz`;
	const and = (predicates: Fragment[]) =>
		sql.join(
			predicates.map((one) => sql` and ${one}`),
			sql``,
		);
	const kept = and(sessionFilters.map(predicate));
	const keptWithNoSession = and(sessionFilters.map(predicateWithNoSession));
	const cut = (when: Fragment) => sql`
						select s.id, s.site_id, s.visitor_id, s.started_at, s.last_activity_at, ${dim} as dim
						from ${kindSessions} s
						where s.site_id = ${site} and ${when}${kept}`;
	return sql`
				select v.dim, count(v.visitor_id)::float8 as "m0"
				from (
					select u.dim, u.visitor_id
					from (
						select ${dim} as dim, s.visitor_id
						from ${kindSessions} s
						where s.site_id = ${site}
							and s.started_at >= ${start} and s.started_at < ${end}
							and s.last_activity_at < ${end}${kept}
						union all
						select c.dim, e.visitor_id
						from (${cut(sql`s.started_at >= ${start} - ${LONG} and s.started_at < ${start} and s.last_activity_at >= ${start}`)}
							union all${cut(sql`${IS_LONG} and s.started_at < ${start} - ${LONG} and s.last_activity_at >= ${start}`)}
							union all${cut(sql`s.started_at >= greatest(${start}, ${end} - ${LONG}) and s.started_at < ${end} and s.last_activity_at >= ${end}`)}
							union all${cut(sql`${IS_LONG} and s.started_at >= ${start} and s.started_at < ${end} - ${LONG} and s.last_activity_at >= ${end}`)}
						) c
						cross join lateral (
							select e.visitor_id
							from events e
							where e.site_id = ${site} and e.site_id = c.site_id
								and e.visitor_id = c.visitor_id and e.session_id = c.id
								and e.received_at >= greatest(${start}, c.started_at)
								and e.received_at <= c.last_activity_at
								and e.received_at >= ${start} and e.received_at < ${end}
								offset 0
						) e
						union all
						select null::text as dim, e.visitor_id
						from ${kindEvents} e
						where e.site_id = ${site}
							and e.received_at >= ${start} and e.received_at < ${end}
							and e.session_id is null${keptWithNoSession}
					) u
					group by 1, 2
				) v
				group by v.dim`;
}

/**
 * Count visitors for the labels on a page of revenue (#286). The four
 * labels and every filter are session dimensions, so this is case 2 of
 * runBreakdown. Restrict its groups by value, including a missing label.
 * Taking the same page of traffic would lose labels ranked lower there.
 */
export async function revenueVisitors(
	exec: QueryExecutorProvider,
	query: RevenueBreakdownQuery,
	from: Date,
	to: Date,
	values: (string | null)[],
): Promise<Map<string | null, number>> {
	if (values.length === 0) return new Map();
	const filters = query.filters.map((filter) => ({
		...filter,
		propertyKey: null,
	}));
	checkLimits(["visitors"], query.range, null);
	checkPairs(["visitors"], query.dimension, filters);
	const grouped = visitorsFromSessions(
		query.siteId,
		undefined,
		from,
		to,
		column(query.dimension, null),
		filters,
	);
	const result = await sql<{ dim: string | null; m0: number }>`
		select t.dim, t.m0
		from (${grouped}) t
		where t.dim = any(${values}::text[])
			or (t.dim is null and ${values.includes(null)}::boolean)`.execute(exec);
	return new Map(result.rows.map((row) => [row.dim, row.m0]));
}

/**
 * Visitors alone in each bucket of a series, with every filter on a session
 * dimension, counted from the session rows (#163). The part `a` of the
 * series statement, which reads `starts`. Each row is a bucket's number and
 * its `m0`.
 *
 * The statement before it joined every event of the range to its session
 * and kept the events whose session passes the filter: 520 ms for 90 days by
 * day on a site with 1.24 million events, with a filter that half of its
 * sessions pass. This reads the sessions first and only the events of the
 * few that a row cannot answer for: 210 ms on the same site (measured
 * 2026-12-09, Postgres 19 held to 1 GiB and one core).
 *
 * The three parts of `visitorsFromSessions`, with a bucket for the value.
 *
 *   A. Sessions that pass the filter, start in the range, were last active
 *      before its end, and start and end in one bucket. Each gives that
 *      bucket and its visitor id, from the row alone.
 *   B. Sessions that pass the filter and that the range or a bucket's edge
 *      cuts: started before the range and active in it or after it (within
 *      24 hours of its start, or beyond that through the index of sessions
 *      that last 24 hours or longer), or started in it and active after its
 *      end or in another bucket. Their events in the range are read, one
 *      session at a time by the index of the site, visitor id and time, and
 *      each event gives its own bucket and visitor id.
 *   C. Events with no session, under the filter as a row with no value, as
 *      in `visitorsFromSessions`.
 *
 * It rests on the three things `visitorsFromSessions` rests on, held by the
 * same tests. B looks for a session's events only from its start to its last
 * activity, which is the second of them. The search for cut sessions within
 * 24 hours of the start, and beyond that among the long ones, is what finds
 * every session that started before the range and has an event in it: one
 * that started earlier and is shorter than 24 hours ended before the range.
 * It is sent only where it is exact: `visitors` alone, with at least one
 * filter, and every filter on a session dimension.
 */
function visitorsFromSessionsByBucket(
	siteId: string,
	kinds: readonly ActorKind[] | undefined,
	from: Date,
	to: Date,
	sessionFilters: QueryFilter[],
): Fragment {
	const site = sql`${siteId}::uuid`;
	const kindSessions = ofKinds("sessions", kinds);
	const kindEvents = ofKinds("events", kinds);
	const start = sql`${from}::timestamptz`;
	const end = sql`${to}::timestamptz`;
	const and = (predicates: Fragment[]) =>
		sql.join(
			predicates.map((one) => sql` and ${one}`),
			sql``,
		);
	const kept = and(sessionFilters.map(predicate));
	const keptWithNoSession = and(sessionFilters.map(predicateWithNoSession));
	const bucketOf = (at: Fragment) => sql`width_bucket(${at}, starts.at)`;
	const oneBucket = sql`${bucketOf(sql`s.last_activity_at`)} = ${bucketOf(sql`s.started_at`)}`;
	const cut = (when: Fragment) => sql`
							select s.id, s.site_id, s.visitor_id, s.started_at, s.last_activity_at
							from starts, ${kindSessions} s
							where s.site_id = ${site} and ${when}${kept}`;
	return sql`
				select v.n, count(v.visitor_id)::float8 as "m0"
				from (
					select u.n, u.visitor_id
					from (
						select ${bucketOf(sql`s.started_at`)} as n, s.visitor_id
						from starts, ${kindSessions} s
						where s.site_id = ${site}
							and s.started_at >= ${start} and s.started_at < ${end}
							and s.last_activity_at < ${end} and ${oneBucket}${kept}
						union all
						select ${bucketOf(sql`e.received_at`)} as n, e.visitor_id
						from starts, (${cut(sql`s.started_at >= ${start} - ${LONG} and s.started_at < ${start} and s.last_activity_at >= ${start}`)}
							union all${cut(sql`${IS_LONG} and s.started_at < ${start} - ${LONG} and s.last_activity_at >= ${start}`)}
							union all${cut(sql`s.started_at >= ${start} and s.started_at < ${end} and (s.last_activity_at >= ${end} or not (${oneBucket}))`)}
						) c
						cross join lateral (
							select e.received_at, e.visitor_id
							from events e
							where e.site_id = ${site} and e.site_id = c.site_id
								and e.visitor_id = c.visitor_id and e.session_id = c.id
								and e.received_at >= greatest(${start}, c.started_at)
								and e.received_at <= c.last_activity_at
								and e.received_at >= ${start} and e.received_at < ${end}
								offset 0
						) e
						union all
						select ${bucketOf(sql`e.received_at`)} as n, e.visitor_id
						from starts, ${kindEvents} e
						where e.site_id = ${site}
							and e.received_at >= ${start} and e.received_at < ${end}
							and e.session_id is null${keptWithNoSession}
					) u
					group by 1, 2
				) v
				group by v.n`;
}

/**
 * Event metrics by a session dimension when visitors are asked for and the
 * statement above is not exact: with another metric beside visitors, or with
 * a filter on an event dimension (#158).
 *
 * It rests on nothing but the rows. The events of the range are cut down to
 * one row for each session and visitor id first, and only those rows are
 * joined to their sessions, where the statement before joined every event
 * and then sorted them all. A filter on an event dimension is applied to the
 * events, and one on a session dimension after the join, to a row with no
 * value when the event has no session, as before. Measured 2026-12-08 for a
 * site with 1.26 million events in 90 days: 1,100 to 1,300 ms against 1,750
 * to 1,900 ms.
 *
 * The distinct visitor ids are counted at the end, over one row for each
 * session, and not in a second grouping step. With a second step that also
 * adds up the page views, Postgres 19 moved a part of that sum below the
 * join (its eager aggregation), guessed 40,000 rows where there were
 * 400,000 and looked each one up in `sessions` by itself: 3.2 seconds. A
 * distinct count cannot be split that way, so the join stays one hash join.
 * The read transaction now switches eager aggregation off as well (see
 * `readOnly` in `pg-event-store.ts`), which keeps the statement "as it always
 * was" for page views by a session dimension from the same plan.
 */
function bySessionOfEvents(
	siteId: string,
	kinds: readonly ActorKind[] | undefined,
	from: Date,
	to: Date,
	dim: Fragment,
	metrics: Metric[],
	eventFilters: QueryFilter[],
	sessionFilters: QueryFilter[],
): Fragment {
	const parts: Fragment[] = [];
	const carried: Fragment[] = [];
	const wholes: Fragment[] = [];
	for (const [i, metric] of metrics.entries()) {
		const steps = lookup(TWO_STEPS, metric, "metric");
		if (steps === null) throw new Error("Not an event metric.");
		const part = sql.id(`p${i}`);
		const whole = sql.id(`m${i}`);
		if (steps.part === null) {
			wholes.push(sql`count(distinct v.visitor_id)::float8 as ${whole}`);
		} else {
			parts.push(sql`, ${steps.part} as ${part}`);
			carried.push(sql`, v.${part}`);
			wholes.push(sql`${steps.whole(sql`v.${part}`)} as ${whole}`);
		}
	}
	const events = source("event", siteId, kinds, from, to, false, eventFilters);
	const kept =
		sessionFilters.length === 0
			? sql``
			: sql`
					where ${sql.join(sessionFilters.map(predicate), sql` and `)}`;
	return sql`
				select v.dim, ${sql.join(wholes)}
				from (
					select ${dim} as dim, v.visitor_id${sql.join(carried, sql``)}
					from (
						select e.session_id, e.visitor_id${sql.join(parts, sql``)}
						from ${events.from}
						where ${events.where}
						group by 1, 2
					) v
					left join ${ofKinds("sessions", kinds)} s on s.id = v.session_id and s.site_id = ${siteId}::uuid${kept}
				) v
				group by v.dim`;
}

function clamp(value: number, low: number, high: number): number {
	if (!Number.isFinite(value)) return low;
	return Math.min(Math.max(Math.trunc(value), low), high);
}

/**
 * A qualifying event and a marked event need the same session and visitor
 * in this site and window. The marked event need not occur on the page
 * whose visitors are counted. Group by the exact labels on this page.
 */
async function markedVisitors(
	exec: QueryExecutorProvider,
	query: Pick<SeriesQuery, "siteId" | "kinds">,
	from: Date,
	to: Date,
	labels: (string | null)[],
	dim: Fragment,
	src: ReturnType<typeof source>,
	starts?: string[],
) {
	const marks = await sql<{ name: string }>`
		select name from tracking_plan_events where site_id=${query.siteId}::uuid and conversion
	`.execute(exec);
	if (!marks.rows.length) return;
	const names = marks.rows.map((row) => row.name);

	const matched = await sql<{ label: string | null; visitors: number }>`
		with converted as (
			select distinct session_id,visitor_id ${starts ? sql`,width_bucket(c.received_at,${starts}::timestamptz[]) as bucket` : sql``} from ${ofKinds("events", query.kinds)} c
			where c.site_id=${query.siteId}::uuid and c.received_at >= ${from}::timestamptz and c.received_at < ${to}::timestamptz
				and c.type='event' and c.name=any(${names}::text[]) and c.session_id is not null
		)
		select ${dim} as label, count(distinct e.visitor_id)::float8 as visitors
		from ${src.from}
		join converted c on c.session_id=e.session_id and c.visitor_id=e.visitor_id
 ${starts ? sql`and c.bucket::text=${dim}` : sql``}
		where ${src.where}
			and (${dim}=any(${labels}::text[]) or (${dim} is null and ${labels.includes(null)}::boolean))
		group by 1
	`.execute(exec);
	return new Map(matched.rows.map((x) => [x.label, x.visitors]));
}

export async function convertedVisitors(
	exec: QueryExecutorProvider,
	query: SeriesQuery,
	from: Date,
	to: Date,
) {
	const { siteId, kinds, filters } = query;
	const src = source(
		"event",
		siteId,
		kinds,
		from,
		to,
		needsSession(null, filters),
		filters,
	);
	const counts = await markedVisitors(
		exec,
		query,
		from,
		to,
		[null],
		sql`null::text`,
		src,
	);
	return counts ? (counts.get(null) ?? 0) : null;
}
async function addConversions(
	exec: QueryExecutorProvider,
	query: BreakdownQuery,
	rows: BreakdownRow[],
	from: Date,
	to: Date,
	base: string | null,
	dim: Fragment,
	src: ReturnType<typeof source>,
) {
	if (!rows.length) return;
	const labels = rows.map((row) => row.value);
	const counts = await markedVisitors(exec, query, from, to, labels, dim, src);
	const money =
		base === null
			? null
			: await conversionRevenue(exec, query, base, from, to, labels);
	for (const row of rows) {
		const revenue = money?.get(row.value);
		if (!counts) {
			if (revenue) row.revenue = revenue;
			continue;
		}
		row.conversions = {
			visitors: counts.get(row.value) ?? 0,
			revenue: revenue ?? null,
		};
	}
}

/** The same filtered events as the ranking, restricted to names on its
 * current page and read on the same snapshot. As for an Extended funnel,
 * prefer an explicit account, then a proven session link, else a daily ID.
 * Keep account and anonymous namespaces separate and omit unidentified rows
 * from the distinct count. Only aggregate counts and property labels leave SQL. */
async function addEventDetails(
	exec: QueryExecutorProvider,
	src: ReturnType<typeof source>,
	rows: BreakdownRow[],
) {
	if (!rows.length) return;
	const result = await sql<
		NonNullable<BreakdownRow["details"]> & { name: string }
	>`
		with selected as (
			select e.name, e.properties, coalesce(e.user_id, l.user_id) as account, e.visitor_id
			from ${src.from} ${eventLinkJoinSql()}
			where ${src.where} and e.name = any(${rows.map((r) => r.value)}::text[])
		), counts as (
			select name, count(distinct (account, case when account is null then visitor_id end))
				filter(where account is not null or visitor_id is not null)::float8 as actors
			from selected group by name
		), ranked as (
			select name, p.key, p.value, count(*) as occurrences,
				sum(count(*)) over (partition by name, p.key) as total,
				row_number() over (partition by name, p.key order by count(*) desc, p.value collate "C") as position
			from selected cross join lateral jsonb_each_text(properties) p
			group by name, p.key, p.value
		), keys as (
			select name, key, total,
				row_number() over(partition by name order by total desc, key collate "C") as position,
				jsonb_agg(jsonb_build_object('value', value, 'count', occurrences) order by position) as labels
			from ranked where position <= 5 group by name, key, total
		)
		select c.name, c.actors, coalesce(jsonb_agg(
			jsonb_build_object('key', k.key, 'count', k.total, 'values', k.labels)
			order by k.position) filter(where k.key is not null), '[]'::jsonb) as properties
		from counts c left join keys k on c.name = k.name and k.position <= 10
		group by c.name, c.actors`.execute(exec);
	const details = new Map(result.rows.map(({ name, ...data }) => [name, data]));
	for (const row of rows) {
		const data = row.value !== null && details.get(row.value);
		if (!data) throw new Error("Missing custom event summary.");
		row.details = data;
	}
}

export async function runBreakdown(
	exec: QueryExecutorProvider,
	query: BreakdownQuery,
): Promise<BreakdownResult> {
	const dimension = query.dimension;
	checkLimits(query.metrics, query.range, null);
	checkPairs(
		query.metrics,
		dimension === "kind" ? null : dimension,
		query.filters,
	);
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
	const latest = await latestOfSite(exec, query.siteId);
	if (take <= 0) {
		return { from, to, rows: [], hasMore: false, ...latest };
	}
	const joinSession = needsSession(
		dimension === "kind" ? null : dimension,
		query.filters,
	);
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
	const dim =
		dimension === "kind"
			? grain === "event"
				? sql`e.kind`
				: sql`s.kind`
			: column(dimension, query.propertyKey);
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
	// Five statements for the rows, and the request alone decides (#158). Each
	// gives one row for each value of the dimension with `m0`, `m1` and so on,
	// and the sort and the page are the same lines for all of them. A test
	// compares each with the one statement there was before
	// (`query-equivalence.itest.ts`).
	let grouped: Fragment;
	const bySession = dimension !== "kind" && isSessionDimension(dimension);
	const eventFilters = query.filters.filter(
		(f) => !isSessionDimension(f.dimension),
	);
	const sessionFilters = query.filters.filter((f) =>
		isSessionDimension(f.dimension),
	);
	const visitorsAlone =
		query.metrics.length === 1 && query.metrics[0] === "visitors";
	if (grain === "session" || !query.metrics.includes("visitors")) {
		// 1. As it always was. Session metrics, and event metrics that need no
		// distinct count.
		grouped = sql`
				select ${dim} as dim, ${selectMetrics(query.metrics)}
				from ${src.from}
				where ${src.where}
				group by 1`;
	} else if (bySession && visitorsAlone && eventFilters.length === 0) {
		// 2. Visitors by a session dimension, from the session rows.
		grouped = visitorsFromSessions(
			query.siteId,
			query.kinds,
			from,
			to,
			dim,
			sessionFilters,
		);
	} else if (bySession) {
		// 3. By a session dimension where 2 is not exact.
		grouped = bySessionOfEvents(
			query.siteId,
			query.kinds,
			from,
			to,
			dim,
			query.metrics,
			eventFilters,
			sessionFilters,
		);
	} else if (dimension === "page_path" && visitorsAlone && !joinSession) {
		// 4. Visitors by page. As it always was, because the index by site,
		// path and visitor id (migration `0011`) hands Postgres the rows in the
		// order this count needs, so nothing is sorted. Measured 2026-12-08 for
		// a site with 1.26 million events in 90 days: 290 ms, where two steps
		// took 800 to 1,000 ms.
		grouped = sql`
				select ${dim} as dim, ${selectMetrics(query.metrics)}
				from ${src.from}
				where ${src.where}
				group by 1`;
	} else {
		// 5. Visitors by an event dimension, in two steps (`TWO_STEPS`): one
		// row for each value and visitor id, then one for each value. For page
		// views beside visitors by page, 950 ms against 1,600 ms for the
		// distinct count, which sorted every event on disk. With a filter on a
		// channel, 720 ms against 1,100 ms.
		const { parts, wholes } = twoSteps(query.metrics);
		grouped = sql`
				select v.dim, ${wholes}
				from (
					select ${dim} as dim, e.visitor_id${parts}
					from ${src.from}
					where ${src.where}
					group by 1, 2
				) v
				group by v.dim`;
	}
	const result = await sql<{ dim: string | null; [alias: string]: unknown }>`
		select t.dim, ${outputs}
		from (${grouped}
		) t
		order by ${order}
		limit ${take + 1}::int offset ${offset}::int`.execute(exec);
	const rows: BreakdownRow[] = result.rows.slice(0, take).map((row) => {
		const values: MetricValues = {};
		for (const [i, metric] of query.metrics.entries()) {
			const value = row[`m${i}`];
			values[metric] = value === null ? null : Number(value);
		}
		return { value: row.dim, values };
	});
	if (query.eventDetails) await addEventDetails(exec, src, rows);
	if (
		query.conversionBase !== undefined &&
		query.metrics.includes("visitors")
	) {
		await addConversions(
			exec,
			query,
			rows,
			from,
			to,
			query.conversionBase,
			dim,
			src,
		);
	}
	return {
		from,
		to,
		rows,
		hasMore:
			result.rows.length > take && offset + take < LIMITS.maxBreakdownRows,
		...latest,
	};
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const NOT_ASKED_FOR = "A site that was not asked for came back.";
/** The points of the small graph. A whole day of whole hours. */
const HOURLY_POINTS = 24;

/**
 * The Sites page's numbers (#118): for each site given, the last 24 hours,
 * the 24 hours before and 24 hourly points, and the latest event.
 *
 * Three statements, however many sites are given.
 *
 *   1. Every event of the sites given from `previousSince` to `until`, once.
 *      One pass gives the site totals (a group by site) and the hours (a
 *      group by site and hour slot). Visitors are distinct visitor ids, and an
 *      event with no visitor id is not counted as one.
 *   2. Each site's latest event by kind and its live Stripe verification
 *      time (#212), which can be older than the window by any amount.
 *   3. Live revenue for these same sites and windows (#171).
 *
 * The sites are the `siteIds` argument and nothing else: the first statement
 * is `site_id = any(...)` and the second starts from the list. Dates are
 * bound parameters. The hour a point belongs to is counted from the start of
 * the first point, so no time zone enters.
 */
export async function runSiteActivity(
	exec: QueryExecutorProvider,
	query: SiteActivityQuery,
): Promise<SiteActivityResult> {
	const until = query.now;
	const since = new Date(until.getTime() - DAY_MS);
	const previousSince = new Date(since.getTime() - DAY_MS);
	// The first point starts on a whole hour 23 hours before the hour in
	// progress. UTC hours are whole multiples of an hour since the epoch.
	const hourInProgress = Math.floor(until.getTime() / HOUR_MS) * HOUR_MS;
	const firstPoint = hourInProgress - (HOURLY_POINTS - 1) * HOUR_MS;
	const empty = (): SiteActivity["current"] => ({ visitors: 0, pageviews: 0 });
	const byId = new Map<string, SiteActivity>();
	for (const siteId of query.siteIds) {
		byId.set(siteId, {
			siteId,
			revenue: null,
			current: empty(),
			previous: empty(),
			hourly: Array.from({ length: HOURLY_POINTS }, (_, i) => ({
				start: new Date(firstPoint + i * HOUR_MS),
				...empty(),
			})),
			lastEventAt: null,
			lastEventAtByKind: { browser: null, server: null, request: null },
		});
	}
	if (byId.size > 0) {
		const ids = [...byId.keys()];
		const counted = await sql<{
			site_id: string;
			slot: number | null;
			cur_v: string;
			cur_p: string;
			prev_v: string;
			prev_p: string;
		}>`
			with ev as materialized (
				select
					e.site_id,
					e.visitor_id,
					e.type,
					e.received_at,
					floor(extract(epoch from (e.received_at - ${new Date(firstPoint).toISOString()}::timestamptz)) / 3600)::int as slot
				from ${ofKinds("events", query.kinds)} e
				where e.site_id = any(${ids}::uuid[])
					and e.received_at >= ${previousSince.toISOString()}::timestamptz
					and e.received_at < ${until.toISOString()}::timestamptz
			)
			select
				site_id,
				null::int as slot,
				count(distinct visitor_id) filter (where received_at >= ${since.toISOString()}::timestamptz) as cur_v,
				count(*) filter (where type = 'pageview' and received_at >= ${since.toISOString()}::timestamptz) as cur_p,
				count(distinct visitor_id) filter (where received_at < ${since.toISOString()}::timestamptz) as prev_v,
				count(*) filter (where type = 'pageview' and received_at < ${since.toISOString()}::timestamptz) as prev_p
			from ev
			group by site_id
			union all
			select
				site_id,
				slot,
				count(distinct visitor_id) as cur_v,
				count(*) filter (where type = 'pageview') as cur_p,
				0 as prev_v,
				0 as prev_p
			from ev
			where slot between 0 and ${HOURLY_POINTS - 1}
			group by site_id, slot`.execute(exec);
		for (const row of counted.rows) {
			const activity = byId.get(row.site_id);
			// A row of a site that was not asked for is a fault, never an answer.
			if (activity === undefined) throw new Error(NOT_ASKED_FOR);
			if (row.slot === null) {
				activity.current = {
					visitors: Number(row.cur_v),
					pageviews: Number(row.cur_p),
				};
				activity.previous = {
					visitors: Number(row.prev_v),
					pageviews: Number(row.prev_p),
				};
			} else {
				const point = activity.hourly[row.slot];
				if (point !== undefined) {
					point.visitors = Number(row.cur_v);
					point.pageviews = Number(row.cur_p);
				}
			}
		}
		const kinds = await latestByKind(exec, ids);
		for (const [siteId, byKind] of kinds) {
			const activity = byId.get(siteId);
			if (activity === undefined) throw new Error(NOT_ASKED_FOR);
			activity.lastEventAt = latestTime(byKind);
			activity.lastEventAtByKind = byKind;
		}
		const enabled = new Set(query.revenueSiteIds);
		const extended = new Map([...byId].filter(([id]) => enabled.has(id)));
		if (extended.size)
			await siteRevenue(exec, extended, previousSince, since, until);
	}
	return {
		since,
		until,
		previousSince,
		activities: query.siteIds.map((id) => byId.get(id) as SiteActivity),
	};
}

/**
 * Visitors with an event in a window of time, for one site. Both ends are
 * included, so an event exactly five minutes old still counts. An event with
 * no visitor id is not counted, as in the `visitors` metric.
 */
export async function runLive(
	exec: QueryExecutorProvider,
	query: LiveQuery,
): Promise<LiveResult> {
	const scope = sql`e.site_id = ${query.siteId}::uuid
			and e.received_at >= ${query.since}::timestamptz
			and e.received_at <= ${query.until}::timestamptz`;
	if (query.countries) {
		// Choose one event per visitor before joining. A missing, mismatched
		// or unlocated session stays in the null group. Computing the total
		// from these same groups prevents a concurrent write skewing it.
		const { rows: countries } = await sql<LiveCountry>`
			with latest as (
				select distinct on (e.visitor_id)
					e.site_id, e.visitor_id, e.session_id, e.received_at, e.kind
				from ${ofKinds("events", query.kinds)} e
				where ${scope} and e.visitor_id is not null
				order by e.visitor_id, e.received_at desc, e.id desc
			)
			select case when s.country = any(${KNOWN_COUNTRY_CODES}::text[]) then s.country end as country,
				count(*)::float8 as visitors,
				count(*) filter (where l.received_at >= ${query.until}::timestamptz - interval '15 seconds')::float8 as recent
			from latest l
			left join sessions s on s.site_id = l.site_id and s.id = l.session_id
				and s.visitor_id = l.visitor_id and s.kind = l.kind
			group by 1 order by visitors desc, 1 asc nulls last`.execute(exec);
		return {
			visitors: countries.reduce((sum, row) => sum + row.visitors, 0),
			countries,
			...(await latestOfSite(exec, query.siteId)),
		};
	}
	const result = await sql<{ visitors: string }>`
		select count(distinct e.visitor_id) as visitors
		from ${ofKinds("events", query.kinds)} e
		where ${scope}`.execute(exec);
	return {
		visitors: Number(result.rows[0]?.visitors ?? 0),
		...(await latestOfSite(exec, query.siteId)),
	};
}

/**
 * The latest browser event of each host name of one site (#97). One probe for
 * each host name, which names the site as a range of one value and sorts by
 * the site and then the time, so that only an index
 * that starts with the site and the time gives the order and no row of
 * another site is read. A host name that went quiet is found by walking the
 * site's events from the newest down, and the caller's time limit stops that.
 * `unnest ... with ordinality` keeps the order given. The host names are bound
 * as one array and never become SQL.
 *
 * The index by site and time is split by the kind of actor (#249, migration
 * 0036): people in one, with no kind, and the other kinds in a twin with the
 * kind after the site, whose order is the time within one kind. An event of
 * any kind except a retained declared crawler shows the script ran on the
 * host. There is one probe for each
 * kind, each naming its kind as a literal, and the latest of them is the
 * answer.
 */
export async function runHostnameActivity(
	exec: QueryExecutorProvider,
	query: HostnameActivityQuery,
): Promise<HostnameActivity[]> {
	if (query.hostnames.length === 0) return [];
	// One probe for each kind, each naming its kind as a literal, so people
	// are read through their own index and the other kinds through the twin
	// (migration 0036). `greatest` passes over the probes that found nothing.
	const site = sql`e.site_id >= ${query.siteId}::uuid and e.site_id <= ${query.siteId}::uuid`;
	const probes = ACTOR_KINDS.map((kind) =>
		kind === "person"
			? sql`(select e.received_at from events e
				where ${site} and e.kind = ${kindLiteral(kind)}
					and e.origin = 'browser' and e.hostname = h.name
				order by e.site_id desc, e.received_at desc limit 1)`
			: // The kind as a range of one value as well, so the order by the site,
				// the kind and the time is one only the twin gives.
				sql`(select e.received_at from events e
				where ${site} and e.kind <> ${kindLiteral("person")}
					and e.kind >= ${kindLiteral(kind)} and e.kind <= ${kindLiteral(kind)}
					${kind === "crawler" ? sql`and e.declared_bot is null` : sql``}
					and e.origin = 'browser' and e.hostname = h.name
				order by e.site_id desc, e.kind desc, e.received_at desc limit 1)`,
	);
	const result = await sql<{ hostname: string; at: Date | null }>`
		select h.name as hostname,
			greatest(${sql.join(probes)}) as at
		from unnest(${query.hostnames}::text[]) with ordinality as h(name, ord)
		order by h.ord`.execute(exec);
	return result.rows.map((row) => ({
		hostname: row.hostname,
		lastBrowserEventAt: row.at,
	}));
}

/**
 * The rows of one site that break the four session invariants (#185), in one
 * statement, so every count and the number of sessions come from one
 * snapshot. A row written by ingest is written with its session row in one
 * transaction, so a read that saw one and not the other would count a break
 * that is not there.
 *
 * The site's events that name a session are joined to the site's session rows
 * on the session id, each side bounded to the site before the join, so a
 * session of another site that shares the id is never matched, and an event
 * that names one is an event without a session. A full join gives the events
 * with no session row and the sessions with no event in the same pass. Both
 * sides are read from indexes that start with the site and hold every column
 * the statement needs (`events_site_time_cover` and
 * `sessions_site_started_cover`, from migration 0011), so no other site's row
 * is read. The number of sessions is read from the same index.
 *
 * An event with no session id, which every server event is, is left out of
 * the join. An event whose visitor id is null and that names a session counts
 * as a visitor that is another.
 */
export async function runSessionInvariants(
	exec: QueryExecutorProvider,
	query: SessionInvariantsQuery,
): Promise<SessionInvariants> {
	const result = await sql<{
		sessions: string;
		event_visitor_mismatch: string;
		event_outside_session: string;
		event_without_session: string;
		session_without_events: string;
	}>`
		select
			(select count(*) from sessions c where c.site_id = ${query.siteId}::uuid) as sessions,
			count(*) filter (
				where e.session_id is not null and s.id is not null
					and e.visitor_id is distinct from s.visitor_id
			) as event_visitor_mismatch,
			count(*) filter (
				where e.session_id is not null and s.id is not null
					and (e.received_at < s.started_at or e.received_at > s.last_activity_at)
			) as event_outside_session,
			count(*) filter (where s.id is null) as event_without_session,
			count(*) filter (where e.session_id is null) as session_without_events
		from (
			select ev.session_id, ev.visitor_id, ev.received_at
			from events ev
			where ev.site_id = ${query.siteId}::uuid and ev.session_id is not null
		) e
		full join (
			select se.id, se.visitor_id, se.started_at, se.last_activity_at
			from sessions se
			where se.site_id = ${query.siteId}::uuid
		) s on s.id = e.session_id`.execute(exec);
	const row = result.rows[0];
	return {
		sessions: Number(row?.sessions ?? 0),
		eventVisitorMismatch: Number(row?.event_visitor_mismatch ?? 0),
		eventOutsideSession: Number(row?.event_outside_session ?? 0),
		eventWithoutSession: Number(row?.event_without_session ?? 0),
		sessionWithoutEvents: Number(row?.session_without_events ?? 0),
	};
}

/**
 * The order of the actors list (#68) after its sort. A row is placed by the
 * sort, then by the last seen time, newest first, for a sort by sessions,
 * then by the type and the actor in byte order, so no two rows tie.
 */
interface KeyPart {
	expr: Fragment;
	value: Fragment;
	direction: Direction;
}

/** The rows after `key` in the order of `parts`, as one predicate. */
function afterKey(parts: KeyPart[]): Fragment {
	const [head, ...rest] = parts;
	if (head === undefined) throw new Error("A key needs a part.");
	const beyond = head.direction === "asc" ? sql`>` : sql`<`;
	const here = sql`${head.expr} ${beyond} ${head.value}`;
	if (rest.length === 0) return here;
	return sql`(${here} or (${head.expr} = ${head.value} and ${afterKey(rest)}))`;
}

function actorOrder(query: ActorListQuery, key: ActorKey | null) {
	const lastUs = sql`(extract(epoch from g.last_at) * 1000000)::bigint`;
	const parts = (k: ActorKey | null): KeyPart[] => {
		const value = (fragment: Fragment) => (k === null ? sql`null` : fragment);
		const last = (direction: Direction): KeyPart => ({
			expr: lastUs,
			value: value(sql`${k?.lastSeen ?? "0"}::bigint`),
			direction,
		});
		const tail: KeyPart[] = [
			{
				expr: sql`g.type collate "C"`,
				value: value(sql`${k?.type ?? ""}::text collate "C"`),
				direction: "asc",
			},
			{
				expr: sql`g.actor collate "C"`,
				value: value(sql`${k?.actor ?? ""}::text collate "C"`),
				direction: "asc",
			},
		];
		if (query.sort === "last_seen") return [last(query.direction), ...tail];
		return [
			{
				expr: sql`g.sessions`,
				value: value(sql`${k?.sessions ?? 0}::int`),
				direction: query.direction,
			},
			last("desc"),
			...tail,
		];
	};
	const order = sql.join(
		parts(null).map(
			(part) =>
				sql`${part.expr} ${lookup(DIRECTION_SQL, part.direction, "direction")}`,
		),
	);
	return { order, after: key === null ? null : afterKey(parts(key)) };
}

/**
 * One page of the actors of one site (#68).
 *
 * An actor is the actor of rule 6 of "The account is the root". A session
 * whose link was made before `asOf` belongs to the link's user, and every
 * other session to its visitor id, which is its own row whatever other ids or
 * users share its network. A server event belongs to its own user. So two
 * users on one visitor id are two rows, and a visitor id is never joined to a
 * user. The link tables are read through `pg-identity.ts`.
 *
 * Only what was there at `asOf` counts: sessions that started before it,
 * server events received before it and links made before it. The last
 * activity of a session that went on after `asOf` is read from its events
 * received before it, which is the session's last activity at that time.
 * So the rows of one list are the same on every page, and a keyset after the
 * last row of a page returns each row once.
 *
 * A row is made of the actor's sessions and server events of the kinds
 * asked for (#249), people when none are, and its kind is the first of
 * `ACTOR_KINDS` among them, so evidence of a person wins.
 *
 * One statement groups the sessions that started in the range and the server
 * events received in it, each through an index that starts with the site
 * (`sessions_site_started_cover` and `events_site_server_time`), filters and
 * sorts the groups and takes one page after the key. A second statement reads
 * the first source and the shared mark of the rows of that page only.
 */
export async function runActors(
	exec: QueryExecutorProvider,
	query: ActorListQuery,
): Promise<ActorListResult> {
	const days = daysBetween(query.range.startDate, query.range.endDate);
	if (days < 1 || days > LIMITS.maxRangeDays) {
		throw new Error("The range is empty or longer than the limit.");
	}
	for (const filter of query.filters) {
		if (!isActorFilterDimension(filter.dimension)) {
			throw new Error("Not a filter of the actors list.");
		}
	}
	const take = clamp(query.limit, 1, LIMITS.maxPageSize);
	const { from, to } = await resolveRange(exec, query.timeZone, query.range);
	const latest = await latestOfSite(exec, query.siteId);
	const asOf = query.asOf;
	const end = to.getTime() < asOf.getTime() ? to : asOf;
	if (end.getTime() <= from.getTime()) {
		return { from, to, rows: [], hasMore: false, ...latest };
	}
	const site = query.siteId;
	const hit =
		query.filters.length === 0
			? sql`true`
			: sql.join(query.filters.map(predicate), sql` and `);
	const identifiedSession =
		query.identified === null
			? sql``
			: query.identified
				? sql` and l.user_id is not null`
				: sql` and l.user_id is null`;
	// Keep the default people list independent of the stored evidence.
	// Group fixed sentences once per distinct set. The separator is a
	// control character that occurs in no sentence.
	const bots = query.kinds?.includes("bot");
	const sessionRows = sql`
		select case when l.user_id is null then 'visitor' else 'user' end as type,
			coalesce(l.user_id, encode(s.visitor_id, 'hex')) as actor,
			1 as sessions,
			s.started_at as first_at,
			s.kind, ${bots ? sql`case when s.underlying_kind is not null then 'An operator marked this actor as a bot.' else array_to_string(s.bot_reasons, chr(31)) end` : sql`null::text`} as reasons,
			case when s.last_activity_at < ${asOf}::timestamptz then s.last_activity_at
				else coalesce((
					select max(e.received_at) from ${ofKinds("events", query.kinds)} e
					where e.site_id = ${site}::uuid
						and e.session_id = s.id
						and e.received_at >= s.started_at
						and e.received_at < ${asOf}::timestamptz
				), s.started_at) end as last_at,
			${hit} as hit
		from ${ofKinds("sessions", query.kinds)} s
		${sessionLinkJoinSql("s", "l", site, asOf)}
		where s.site_id = ${site}::uuid
			and s.started_at >= ${from}::timestamptz
			and s.started_at < ${end}::timestamptz${identifiedSession}`;
	// A server event has no session, so it never matches a session filter, and
	// its actor is always a user. It is still counted in the row of a user that
	// a filter keeps for a session.
	const serverRows =
		query.identified === false
			? null
			: sql`
		select 'user' as type, e.user_id as actor, 0 as sessions,
			min(e.received_at) as first_at, e.kind,${bots ? sql`case when bool_or(e.underlying_kind is not null) then 'An operator marked this actor as a bot.' end` : sql`null::text`} as reasons, max(e.received_at) as last_at,
			false as hit
		from ${ofKinds("events", query.kinds)} e
		where e.site_id = ${site}::uuid and e.origin = 'server'
			and e.received_at >= ${from}::timestamptz
			and e.received_at < ${end}::timestamptz
		group by e.user_id, e.kind`;
	const conditions: Fragment[] = [];
	if (query.filters.length > 0) conditions.push(sql`g.hit`);
	if (query.hasEvent !== null) {
		// The actor of each event of that name in the range, by rule 6: its own
		// user, else its session's user, else its session's visitor id.
		conditions.push(sql`(g.type, g.actor) in (
			select case when coalesce(e.user_id, l.user_id) is null then 'visitor' else 'user' end,
				coalesce(e.user_id, l.user_id, encode(coalesce(s.visitor_id, e.visitor_id), 'hex'))
			from ${ofKinds("events", query.kinds)} e
			left join ${ofKinds("sessions", query.kinds)} s on s.id = e.session_id and s.site_id = ${site}::uuid
			${sessionLinkJoinSql("s", "l", site, asOf)}
			where e.site_id = ${site}::uuid and e.name = ${query.hasEvent}::text
				and e.received_at >= ${from}::timestamptz
				and e.received_at < ${end}::timestamptz
		)`);
	}
	const paid = query.paid ?? null;
	if (paid !== null) {
		// The actor of live money (#18). A payment with a user id belongs to
		// that user. One with only a checkout session belongs to the session's
		// actor by rule 6, its linked user or else its visitor id, and never to
		// a visitor id marked as shared. Test money and refunds are no payment.
		const payers = sql`
			select 'user', r.user_id
			from revenue_events r
			where r.site_id = ${site}::uuid and r.livemode and r.movement = 'payment'
				and r.user_id is not null and r.received_at < ${asOf}::timestamptz
			union
			select case when l.user_id is null then 'visitor' else 'user' end,
				coalesce(l.user_id, encode(s.visitor_id, 'hex'))
			from revenue_events r
			join sessions s on s.id = r.session_id and s.site_id = ${site}::uuid
			${sessionLinkJoinSql("s", "l", site, asOf)}
			where r.site_id = ${site}::uuid and r.livemode and r.movement = 'payment'
				and r.user_id is null and r.session_id is not null
				and r.received_at < ${asOf}::timestamptz
				and (l.user_id is not null
					or not ${sharedVisitorSql(site, sql`s.visitor_id`, asOf)})`;
		conditions.push(
			paid
				? sql`(g.type, g.actor) in (${payers})`
				: sql`(g.type, g.actor) not in (${payers})`,
		);
	}
	// The kind of a row is the first of these among its rows (#249), so
	// evidence of a person wins over an agent, a bot and a crawler.
	const precedence = sql`${[...ACTOR_KINDS]}`;
	const { order, after } = actorOrder(query, query.after);
	if (after !== null) conditions.push(after);
	const where =
		conditions.length === 0
			? sql``
			: sql`where ${sql.join(conditions, sql` and `)}`;
	const page = await sql<{
		type: "user" | "visitor";
		actor: string;
		kind: ActorKind;
		reasons: string | null;
		sessions: number;
		first_at: Date;
		last_at: Date;
		last_us: string;
	}>`-- actors list
		select g.type, g.actor, g.kind, g.reasons, g.sessions, g.first_at, g.last_at,
			((extract(epoch from g.last_at) * 1000000)::bigint)::text as last_us
		from (
			select a.type, a.actor, sum(a.sessions)::int as sessions,
				${bots ? sql`string_agg(distinct a.reasons, chr(31)) filter(where a.kind = 'bot')` : sql`null::text`} as reasons,
				(${precedence}::text[])[min(array_position(${precedence}::text[], a.kind))] as kind,
				min(a.first_at) as first_at, max(a.last_at) as last_at,
				bool_or(a.hit) as hit
			from (${sessionRows}${
				serverRows === null
					? sql``
					: sql`
				union all${serverRows}`
			}
			) a
			group by a.type, a.actor
		) g
		${where}
		order by ${order}
		limit ${take + 1}::int`.execute(exec);
	const rows = page.rows.slice(0, take);
	if (rows.length === 0) {
		return { from, to, rows: [], hasMore: false, ...latest };
	}
	const visitor = sql`case when p.type = 'visitor' then decode(p.actor, 'hex') end`;
	const extra = await sql<{
		channel: Channel | null;
		source: string | null;
		shared: boolean;
	}>`-- actors page
		select fs.channel, fs.source,
			case when p.type = 'visitor'
				then ${sharedVisitorSql(site, visitor, asOf)} else false end as shared
		from unnest(${rows.map((r) => r.type)}::text[], ${rows.map((r) => r.actor)}::text[])
			with ordinality as p(type, actor, ord)
		left join lateral (
			select x.channel, x.source from (
				(select s.channel, s.source, s.started_at, s.id
				from ${ofKinds("sessions", query.kinds)} s
				${sessionLinkJoinSql("s", "l", site, asOf)}
				where p.type = 'visitor' and s.site_id = ${site}::uuid
					and s.visitor_id = ${visitor}
					and s.started_at >= ${from}::timestamptz
					and s.started_at < ${end}::timestamptz
					and l.user_id is null
				order by s.started_at, s.id limit 1)
				union all
				(select s.channel, s.source, s.started_at, s.id
				from ${ofKinds("sessions", query.kinds)} s
				where p.type = 'user' and s.site_id = ${site}::uuid
					and s.id in (${userSessionIdsSql(site, sql`p.actor`, asOf)})
					and s.started_at >= ${from}::timestamptz
					and s.started_at < ${end}::timestamptz
				order by s.started_at, s.id limit 1)
			) x
			order by x.started_at, x.id limit 1
		) fs on true
		order by p.ord`.execute(exec);
	return {
		from,
		to,
		rows: rows.map((row, i) => {
			const more = extra.rows[i];
			if (more === undefined)
				throw new Error("A row of the page came back without its source.");
			return {
				type: row.type,
				actor: row.actor,
				kind: row.kind,
				...(row.kind === "bot" && {
					botReasons: [
						...new Set(row.reasons?.split("\u001f").filter(Boolean) ?? []),
					],
				}),
				firstSeen: row.first_at,
				lastSeen: row.last_at,
				sessions: Number(row.sessions),
				firstSource:
					Number(row.sessions) > 0 && more.channel !== null
						? { channel: more.channel, source: more.source }
						: null,
				shared: more.shared,
				key: {
					sessions: Number(row.sessions),
					lastSeen: row.last_us,
					type: row.type,
					actor: row.actor,
				},
			};
		}),
		hasMore: page.rows.length > take,
		...latest,
	};
}

/** A time as whole microseconds since 1970, as decimal text, exact. */
const microseconds = (column: Fragment) =>
	sql`((extract(epoch from ${column}) * 1000000)::bigint)::text`;

/** The instant of a time written by `microseconds`, exact. */
const instant = (us: Fragment) =>
	sql`(timestamptz 'epoch' + ${us}::bigint * interval '1 microsecond')`;

interface HeaderRow {
	device: string;
	browser: string;
	browser_major: number | null;
	os: string;
	os_major: number | null;
	kind: ActorKind;
	bot_reasons: string[];
	bot_version: number | null;
	automation: number;
	id: string;
	started_at: Date;
	at_us: string;
	ended_at: Date;
	pageviews: number;
	events: number;
	channel: Channel | null;
	source: string | null;
	referrer_host: string | null;
	utm_source: string | null;
	utm_medium: string | null;
	utm_campaign: string | null;
	utm_term: string | null;
	utm_content: string | null;
	landing_page: string | null;
	link_user: string | null;
	linked_at: Date | null;
	proof: LinkProof | null;
}

interface StepRow {
	ord: string;
	id: string;
	received_at: Date;
	at_us: string;
	type: "pageview" | "event";
	name: string | null;
	path: string | null;
	hostname: string | null;
	properties: Record<string, unknown>;
}

interface ServerRow {
	kind: ActorKind;
	id: string;
	received_at: Date;
	at_us: string;
	name: string | null;
	path: string | null;
	hostname: string | null;
	properties: Record<string, unknown>;
}

/**
 * Which sessions are the journey's actor's (#74), as a condition on `sessions
 * s` with the link of each joined as `k` by `sessionLinkJoinSql`. With the
 * site's own condition beside it in `journeyHeaders`.
 *
 * - A user's sessions are the ones a link made before `asOf` names, found
 *   through the links by the site and the user (`userSessionIdsSql`). Never
 *   by a visitor id, so no anonymous session of any visitor id joins a
 *   user's journey, a shared one's or another's (rule 2 of "The account is
 *   the root").
 * - A visitor's sessions are the ones with its visitor id that no link made
 *   before `asOf` names.
 */
function actorSessions(query: JourneyQuery): Fragment {
	return query.actor.type === "user"
		? sql`s.id in (${userSessionIdsSql(query.siteId, sql`${query.actor.userId}::text`, query.asOf)})`
		: sql`s.visitor_id = ${query.actor.visitorId}::bytea and k.session_id is null`;
}

/**
 * Session headers of the journey, in the journey's order, after `after` or
 * from the start, at most `limit`. A session still going on at `asOf` has its
 * end and its counts read from its events before `asOf`.
 */
async function journeyHeaders(
	exec: QueryExecutorProvider,
	query: JourneyQuery,
	where: Fragment,
	limit: number,
): Promise<HeaderRow[]> {
	const site = query.siteId;
	const asOf = query.asOf;
	const result = await sql<HeaderRow & { open: boolean }>`-- journey sessions
		select s.id,s.device,s.browser,s.browser_major,s.os,s.os_major, s.automation, s.kind, case when s.underlying_kind is null then s.bot_reasons
			when s.kind='bot' then array['An operator marked this actor as a bot.'] else '{}'::text[] end as bot_reasons,
			case when s.underlying_kind is null then s.bot_version end as bot_version, s.started_at, ${microseconds(sql`s.started_at`)} as at_us,
			s.last_activity_at as ended_at, s.pageviews, s.events,
			s.last_activity_at >= ${asOf}::timestamptz as open,
			s.channel, s.source, s.referrer_host, s.utm_source, s.utm_medium,
			s.utm_campaign, s.utm_term, s.utm_content, s.landing_page,
			k.user_id as link_user, k.linked_at, k.proof
		from sessions s
		${sessionLinkJoinSql("s", "k", site, asOf)}
		where s.site_id = ${site}::uuid and ${actorSessions(query)}
			and s.started_at < ${asOf}::timestamptz${where}
		order by s.started_at, s.id
		limit ${limit}::int`.execute(exec);
	const open = result.rows.filter((row) => row.open).map((row) => row.id);
	if (open.length === 0) return result.rows;
	// A session still going on at `asOf` has its end and its counts read from
	// its events before `asOf`. Few pages hold one.
	const counted = await sql<{
		id: string;
		last_at: Date | null;
		events: number;
		views: number;
	}>`-- journey open sessions
		select s.id, max(e.received_at) as last_at, count(e.id)::int as events,
			(count(e.id) filter (where e.type = 'pageview'))::int as views
		from sessions s
		left join events e on e.site_id = ${site}::uuid
			and e.visitor_id = s.visitor_id and e.session_id = s.id
			and e.received_at >= s.started_at
			and e.received_at < ${asOf}::timestamptz
		where s.site_id = ${site}::uuid and s.id = any(${open}::uuid[])
		group by s.id`.execute(exec);
	const byId = new Map(counted.rows.map((row) => [row.id, row]));
	return result.rows.map((row) => {
		if (!row.open) return row;
		const now = byId.get(row.id);
		return {
			...row,
			ended_at: now?.last_at ?? row.started_at,
			pageviews: now?.views ?? 0,
			events: now?.events ?? 0,
		};
	});
}

/**
 * The steps of sessions of the journey, each after its own place and at most
 * its own limit, by time and then event id. A session's events carry its
 * visitor id and lie between its start and its last activity (#158, held by
 * `session-invariants.itest.ts`), so they are read through the index by site,
 * visitor id and time, and kept by the session's id.
 */
async function journeySteps(
	exec: QueryExecutorProvider,
	query: JourneyQuery,
	wanted: { id: string; after: JourneyPosition["step"]; limit: number }[],
): Promise<Map<number, TimedStep[]>> {
	const out = new Map<number, TimedStep[]>();
	const asked = wanted
		.map((want, index) => ({ ...want, index }))
		.filter((want) => want.limit > 0);
	if (asked.length === 0) return out;
	const site = query.siteId;
	const result = await sql<StepRow>`-- journey steps
		select p.ord::text as ord, x.*
		from unnest(
			${asked.map((w) => w.id)}::uuid[],
			${asked.map((w) => w.limit)}::int[],
			${asked.map((w) => w.after?.at ?? null)}::text[],
			${asked.map((w) => w.after?.id ?? null)}::text[]
		) with ordinality as p(sid, lim, after_at, after_id, ord)
		join sessions s on s.id = p.sid and s.site_id = ${site}::uuid
		cross join lateral (
			select e.id::text as id, e.received_at,
				${microseconds(sql`e.received_at`)} as at_us,
				e.type, e.name, e.path, e.hostname, e.properties
			from events e
			where e.site_id = ${site}::uuid and e.visitor_id = s.visitor_id
				and e.session_id = s.id
				and e.received_at >= coalesce(${instant(sql`p.after_at`)}, s.started_at)
				and e.received_at <= s.last_activity_at
				and e.received_at < ${query.asOf}::timestamptz
				and (p.after_at is null
					or e.received_at > ${instant(sql`p.after_at`)}
					or e.id > p.after_id::bigint)
			order by e.received_at, e.id
			limit p.lim
		) x
		order by p.ord, x.received_at, x.id`.execute(exec);
	for (const row of result.rows) {
		// `ord` counts the sessions asked for from one.
		const want = asked[Number(row.ord) - 1];
		if (want === undefined) throw new Error("A step came back for no session.");
		const list = out.get(want.index) ?? [];
		list.push({
			us: row.at_us,
			step: {
				id: row.id,
				at: row.received_at,
				type: row.type,
				name: row.name,
				path: row.path,
				hostname: row.hostname,
				properties: row.properties,
			},
		});
		out.set(want.index, list);
	}
	return out;
}

interface MoneyRow {
	id: string;
	type: JourneyRevenue["type"];
	occurred_at: Date;
	at_us: string;
	amount_minor: string;
	currency: string;
	attribution_state: JourneyRevenue["attributionState"];
}

/**
 * The money of the journey's actor (#210), in the journey's order, after
 * `after` or from the start, at most `limit` rows. Whose money it is follows
 * `actorRevenueSql` in `pg-identity.ts`, the rule the list of revenue rows
 * (#310) gives its actors by, written twice and held equal by test.
 */
async function journeyMoney(
	exec: QueryExecutorProvider,
	query: JourneyQuery,
	after: Fragment,
	limit: number,
): Promise<MoneyRow[]> {
	const result = await sql<MoneyRow>`-- journey money
		select m.id, m.type, m.occurred_at, ${microseconds(sql`m.occurred_at`)} as at_us,
			m.amount_minor::text as amount_minor, m.currency, m.attribution_state
		from (${actorRevenueSql(query.siteId, query.actor, query.livemode, query.asOf)}) m
		where true${after}
		order by m.occurred_at, m.id
		limit ${limit}::int`.execute(exec);
	return result.rows;
}

function revenueItem(row: MoneyRow): JourneyRevenue {
	return {
		kind: "revenue",
		id: row.id,
		type: row.type,
		at: row.occurred_at,
		amountMinor: Number(row.amount_minor),
		currency: row.currency,
		attributionState: row.attribution_state,
	};
}

/** A step with its time as exact microseconds, for the cursor. */
interface TimedStep {
	step: JourneyStep;
	us: string;
}

function header(row: HeaderRow, continued: boolean): JourneySession {
	return {
		actorKind: row.kind,
		agent: {
			device: row.device,
			browser: row.browser,
			browserMajor: row.browser_major,
			os: row.os,
			osMajor: row.os_major,
		},
		botVersion: row.bot_version,
		botReasons: row.bot_reasons,
		automation: AUTOMATION_FLAGS.filter(
			(flag) => row.automation & AUTOMATION_BITS[flag],
		),
		kind: "session",
		id: row.id,
		continued,
		startedAt: row.started_at,
		endedAt: row.ended_at,
		pageviews: Number(row.pageviews),
		events: Number(row.events),
		source:
			row.channel === null
				? null
				: {
						channel: row.channel,
						source: row.source,
						referrerHost: row.referrer_host,
						utmSource: row.utm_source,
						utmMedium: row.utm_medium,
						utmCampaign: row.utm_campaign,
						utmTerm: row.utm_term,
						utmContent: row.utm_content,
						landingPage: row.landing_page,
					},
		link:
			row.link_user === null || row.linked_at === null || row.proof === null
				? null
				: { userId: row.link_user, linkedAt: row.linked_at, proof: row.proof },
		steps: [],
	};
}

type Entry =
	| { kind: "session"; at: string; id: string; row: HeaderRow }
	| { kind: "server"; at: string; id: string; row: ServerRow }
	| { kind: "revenue"; at: string; id: string; row: MoneyRow };

/** At one instant, a session, then a server event, then money (#210). */
const KIND_ORDER: Record<Entry["kind"], number> = {
	session: 0,
	server: 1,
	revenue: 2,
};

/**
 * The order of the top of the stream: time, then the kind, then id. Sessions
 * and money by their uuid in byte order, which lower case hex text keeps, and
 * server events by their id as a number.
 */
function compareEntries(x: Entry, y: Entry): number {
	const tx = BigInt(x.at);
	const ty = BigInt(y.at);
	if (tx !== ty) return tx < ty ? -1 : 1;
	if (x.kind !== y.kind) return KIND_ORDER[x.kind] - KIND_ORDER[y.kind];
	if (x.kind !== "server") return x.id < y.id ? -1 : x.id > y.id ? 1 : 0;
	const ix = BigInt(x.id);
	const iy = BigInt(y.id);
	return ix < iy ? -1 : ix > iy ? 1 : 0;
}

/**
 * The stored traits of one user on one site (#178), by key in byte order.
 * Read by the site and the user, through the table's key, and never by a
 * visitor id. A table that holds traits is read here and written by the
 * store, and nothing else names it.
 */
export async function runUserTraits(
	exec: QueryExecutorProvider,
	siteId: string,
	userId: string,
): Promise<StoredTrait[]> {
	// Read through the site's settings as they are now, so a key the site no
	// longer names, and an email address once the site no longer allows one,
	// are hidden. They stay stored until #221 deletes them.
	const result = await sql<{
		key: string;
		value: string;
		source: StoredTrait["source"];
		updated_at: Date;
		allow_email: boolean;
	}>`-- user traits
		select t.key, t.value, t.source, t.updated_at,
			coalesce(s.settings->'traits_allow_email' = 'true'::jsonb, false) as allow_email
		from user_traits t
		join sites s on s.id = t.site_id
		where t.site_id = ${siteId}::uuid and t.user_id = ${userId}::text
			and t.key in (
				select jsonb_array_elements_text(
					case when jsonb_typeof(s.settings->'trait_keys') = 'array'
						then s.settings->'trait_keys' else '[]'::jsonb end
				)
			)
		order by t.key collate "C"`.execute(exec);
	return result.rows
		.filter((row) => row.allow_email || !holdsEmailAddress(row.value))
		.map((row) => ({
			key: row.key,
			value: row.value,
			source: row.source,
			updatedAt: row.updated_at,
		}));
}

/**
 * One page of one actor's journey (#74).
 *
 * The journey is one stream with a total order. At the top, a session is
 * placed by its start, a server event by its time and money (#210) by when
 * it moved. At the same instant a session comes first, then a server event,
 * then money. Sessions and money are ordered by their id in byte order and
 * server events by their id. Inside a session, its steps are ordered by time
 * and then by event id. A server event belongs to no session, so one sent
 * while a session went on comes after that session and all of its steps.
 *
 * A page holds at most `limit` things, each step, session header and server
 * event counted once. A session that a page cut comes again at the top of the
 * next page with its header, marked `continued` and not counted, and with the
 * steps the page before did not hold. The place a page ended is the last
 * thing on it, so the next page starts right after it: nothing is skipped
 * and nothing is repeated, as long as what is read is what was there at
 * `asOf`.
 *
 * Every statement is held to the site. A user's sessions are found through
 * the links by the site and the user and never by a visitor id, and the
 * link tables are read through `pg-identity.ts`.
 */
export async function runJourney(
	exec: QueryExecutorProvider,
	query: JourneyQuery,
): Promise<Omit<JourneyResult, "traits">> {
	const take = clamp(query.limit, 1, LIMITS.maxJourneyPageSize);
	const site = query.siteId;
	const asOf = query.asOf;
	const after = query.after;
	const latest = await latestOfSite(exec, site);
	const shared =
		query.actor.type === "visitor"
			? ((
					await sql<{ shared: boolean }>`-- journey shared mark
						select ${sharedVisitorSql(site, sql`${query.actor.visitorId}::bytea`, asOf)} as shared`.execute(
						exec,
					)
				).rows[0]?.shared ?? false)
			: false;
	const items: JourneyItem[] = [];
	let used = 0;
	let last: JourneyPosition | null = null;

	// The session the page before cut, with the steps it did not hold.
	if (after !== null && after.kind === "session") {
		const [row] = await journeyHeaders(
			exec,
			query,
			sql` and s.id = ${after.id}::uuid`,
			1,
		);
		if (row !== undefined) {
			const steps =
				(
					await journeySteps(exec, query, [
						{ id: row.id, after: after.step, limit: take + 1 },
					])
				).get(0) ?? [];
			if (steps.length > 0) {
				const session = header(row, true);
				const kept = steps.slice(0, take);
				session.steps = kept.map((timed) => timed.step);
				items.push(session);
				used = kept.length;
				const end = kept.at(-1) as TimedStep;
				last = {
					at: row.at_us,
					kind: "session",
					id: row.id,
					step: { at: end.us, id: end.step.id },
				};
				if (steps.length > take) {
					return { shared, items, next: last, ...latest };
				}
			}
		}
	}

	// The things at the top of the stream after the place the page before
	// ended, at most one more than there is room for, so the page knows
	// whether there is more.
	const room = take - used + 1;
	const sessionAfter =
		after === null
			? sql``
			: after.kind === "session"
				? sql` and (s.started_at > ${instant(sql`${after.at}`)}
					or (s.started_at = ${instant(sql`${after.at}`)} and s.id > ${after.id}::uuid))`
				: sql` and s.started_at > ${instant(sql`${after.at}`)}`;
	const headers = await journeyHeaders(exec, query, sessionAfter, room);
	let servers: ServerRow[] = [];
	if (query.actor.type === "user") {
		const serverAfter =
			after === null
				? sql``
				: after.kind === "session"
					? sql` and e.received_at >= ${instant(sql`${after.at}`)}`
					: after.kind === "server"
						? sql` and (e.received_at > ${instant(sql`${after.at}`)}
							or (e.received_at = ${instant(sql`${after.at}`)} and e.id > ${after.id}::bigint))`
						: sql` and e.received_at > ${instant(sql`${after.at}`)}`;
		servers = (
			await sql<ServerRow>`-- journey server events
				select e.kind, e.id::text as id, e.received_at,
					${microseconds(sql`e.received_at`)} as at_us,
					e.name, e.path, e.hostname, e.properties
				from events e
				where e.site_id = ${site}::uuid and e.origin = 'server'
					and e.user_id = ${query.actor.userId}::text
					and e.received_at < ${asOf}::timestamptz${serverAfter}
				order by e.received_at, e.id
				limit ${room}::int`.execute(exec)
		).rows;
	}
	// The actor's money (#210). A visitor id marked as shared is never the
	// actor of money (rule 5), which `actorRevenueSql` holds.
	const moneyAfter =
		after === null
			? sql``
			: after.kind === "revenue"
				? sql` and (m.occurred_at > ${instant(sql`${after.at}`)}
					or (m.occurred_at = ${instant(sql`${after.at}`)} and m.id > ${after.id}::uuid))`
				: sql` and m.occurred_at >= ${instant(sql`${after.at}`)}`;
	const money = await journeyMoney(exec, query, moneyAfter, room);
	const entries: Entry[] = [
		...headers.map(
			(row): Entry => ({ kind: "session", at: row.at_us, id: row.id, row }),
		),
		...servers.map(
			(row): Entry => ({ kind: "server", at: row.at_us, id: row.id, row }),
		),
		...money.map(
			(row): Entry => ({ kind: "revenue", at: row.at_us, id: row.id, row }),
		),
	]
		.sort(compareEntries)
		.slice(0, room);

	// The page is planned from the counts of the sessions, so the steps read
	// for one page are at most the room left on it. Each entry takes one
	// place, and a session as many more as it has steps, up to the room
	// left. One more step than planned is read for each session, to know
	// whether it goes on. The counts only plan the reads: the walk below
	// reads a session again when it held as many steps as were read and the
	// page has room for more, so a wrong count never drops a step.
	let budget = take - used;
	const wanted = entries.map((entry) => {
		if (budget <= 0) return { id: entry.id, after: null, limit: 0 };
		budget -= 1;
		if (entry.kind !== "session") {
			return { id: entry.id, after: null, limit: 0 };
		}
		const planned = Math.min(Math.max(0, Number(entry.row.events)), budget);
		budget -= planned;
		return { id: entry.id, after: null, limit: planned + 1 };
	});
	const steps = await journeySteps(exec, query, wanted);

	for (const [i, entry] of entries.entries()) {
		if (used === take) {
			return { shared, items, next: last, ...latest };
		}
		used++;
		if (entry.kind === "server") {
			items.push({
				kind: "server",
				actorKind: entry.row.kind,
				id: entry.row.id,
				at: entry.row.received_at,
				name: entry.row.name,
				path: entry.row.path,
				hostname: entry.row.hostname,
				properties: entry.row.properties,
			});
			last = { at: entry.at, kind: "server", id: entry.id, step: null };
			continue;
		}
		if (entry.kind === "revenue") {
			items.push(revenueItem(entry.row));
			last = { at: entry.at, kind: "revenue", id: entry.id, step: null };
			continue;
		}
		const session = header(entry.row, false);
		items.push(session);
		last = { at: entry.at, kind: "session", id: entry.id, step: null };
		let all = steps.get(i) ?? [];
		if (all.length === wanted[i]?.limit && all.length <= take - used) {
			// The session held every step that was read and the page has room
			// for more, so its count said too little. Read it to the page's end.
			all =
				(
					await journeySteps(exec, query, [
						{ id: entry.id, after: null, limit: take - used + 1 },
					])
				).get(0) ?? [];
		}
		const kept = all.slice(0, take - used);
		session.steps = kept.map((timed) => timed.step);
		used += kept.length;
		const end = kept.at(-1);
		if (end !== undefined) {
			last = { ...last, step: { at: end.us, id: end.step.id } };
		}
		if (all.length > kept.length) {
			return { shared, items, next: last, ...latest };
		}
	}
	return { shared, items, next: null, ...latest };
}

/** One provider of the Traffic report for CLI and dashboard. Count every
 * stored event on its local day. A reason counts sessions, never page views. */
export async function runTraffic(
	db: QueryExecutorProvider,
	query: TrafficQuery,
): Promise<TrafficResult> {
	const { siteId: site, timeZone, kinds } = query;
	const { from, to } = await resolveRange(db, timeZone, query.range);
	const days = await sql<TrafficResult["days"][number]>`
 select to_char(received_at at time zone ${timeZone},'YYYY-MM-DD') as day,kind,count(*)::float8 as events
 from ${ofKinds("events", kinds)} e
 where site_id=${site}::uuid and received_at>=${from} and received_at<${to}
 group by 1,2 order by 1,2`.execute(db);
	if (!kinds.includes("bot"))
		return { days: days.rows, reasons: [], sessions: [] };
	const scope = sql`s.site_id=${site}::uuid and s.kind<>'person' and s.kind='bot'
 and s.started_at>=${from} and s.started_at<${to}`;
	const reasons = sql`case when s.underlying_kind is not null then array['An operator marked this actor as a bot.'] else s.bot_reasons end`;
	const ranked = await sql<TrafficResult["reasons"][number]>`
 select reason,count(*)::float8 as sessions from sessions s cross join lateral unnest(${reasons}) as t(reason)
 where ${scope} group by reason order by sessions desc, reason limit 5`.execute(
		db,
	);
	if (!query.includeSessions)
		return { days: days.rows, reasons: ranked.rows, sessions: [] };
	const latest = await sql<TrafficResult["sessions"][number]>`
 with recent as materialized (
 select s.id,s.visitor_id,s.started_at,s.pageviews,${reasons} as reasons
 from sessions s where ${scope} order by s.started_at desc,s.id desc limit 10
 ), owners as materialized (
 select r.*,${sessionUserSql(site, sql`r.id`)} as user_id from recent r
 )
 select r.id,r.pageviews,r.reasons,to_char(r.started_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as started_at,
 case when user_id is null then 'visitor' else 'user' end as type,coalesce(user_id,encode(visitor_id,'hex')) as actor,
 case when o.kind is null then null else json_build_object('kind',o.kind,'by',case when key_id is null then 'owner' else 'key' end,'key_id',key_id,'at',to_char(decided_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) end as override
 from owners r left join actor_overrides o on o.site_id=${site}::uuid
 and o.actor_type=case when user_id is null then 'visitor' else 'user' end
 and o.actor=coalesce(user_id,encode(visitor_id,'hex'))
 order by r.started_at desc,r.id desc`.execute(db);
	return { days: days.rows, reasons: ranked.rows, sessions: latest.rows };
}

/**
 * #67 and #566. The account on the payment wins over a linked checkout.
 * Apply the start date only after finding each account's earliest payment.
 * The null group counts unlinked rows in the period, never distinct buyers.
 */
function firstPayments(
	{ siteId, asOf }: FirstPaymentQuery,
	from: Date,
	to: Date,
) {
	return sql`payment_groups as (
		select coalesce(r.user_id, k.user_id) as account, min(r.occurred_at) as paid,
			count(*) filter (where r.occurred_at >= ${from})::int as in_range
		from revenue_events r
		left join sessions s on r.user_id is null and s.id = r.session_id
			and s.site_id = ${siteId}::uuid
		${sessionLinkJoinSql("s", "k", siteId, asOf)}
		where r.site_id = ${siteId}::uuid and r.livemode
			and r.type = 'payment' and r.amount_minor > 0
			and r.received_at < ${asOf} and r.occurred_at < ${asOf} and r.occurred_at < ${to}
		group by 1
	), first_payment as (
		select account, paid from payment_groups where account is not null and paid >= ${from}
	)`;
}

/** One duration per eligible buyer. A missing session leaves a null for coverage. */
export async function runPurchaseTime(
	exec: QueryExecutorProvider,
	query: FirstPaymentQuery,
): Promise<PurchaseTimeResult> {
	const { siteId, asOf } = query;
	const { from, to } = await resolveRange(exec, query.timeZone, query.range);
	const result = await sql<Omit<PurchaseTimeResult, "from" | "to">>`
		with ${firstPayments(query, from, to)}, elapsed as materialized (
			select extract(epoch from p.paid - (
				select min(s.started_at)
				from (${userSessionIdsSql(siteId, sql`p.account`, asOf)}) owned
				join ${ofKinds("sessions", undefined)} s on s.id = owned.session_id and s.site_id = ${siteId}::uuid
				where s.started_at < p.paid
			)) as seconds
			from first_payment p
		)
		select count(*)::int as buyers, count(seconds)::int as eligible,
			count(*) filter (where seconds is null)::int as without_session,
			coalesce((select in_range from payment_groups where account is null), 0) as unlinked_payments,
			percentile_cont(0.5) within group (order by seconds) as median_seconds,
			json_build_object(
				'under_hour', count(*) filter (where seconds < 3600),
				'hour_to_day', count(*) filter (where seconds >= 3600 and seconds < 86400),
				'day_to_week', count(*) filter (where seconds >= 86400 and seconds < 604800),
				'week_or_more', count(*) filter (where seconds >= 604800)
			) as buckets
		from elapsed
	`.execute(exec);
	const row = result.rows[0];
	if (!row) throw new Error("Missing purchase time totals.");
	return { from, to, ...row };
}

/**
 * #67.
 * A probe per session returns at most one extra page to detect truncation.
 * As in #74 the event must match both site and session id. The visitor
 * condition narrows the indexed time lookup inside each owned session.
 * Only grouped counts and sequences leave the database.
 */
export async function runBuyerPaths(
	exec: QueryExecutorProvider,
	query: BuyerPathsQuery,
): Promise<BuyerPathsResult> {
	const { siteId, asOf } = query;
	const { from, to } = await resolveRange(exec, query.timeZone, query.range);
	const limit = clamp(query.limit, 1, LIMITS.maxPageSize);
	const n = LIMITS.buyerPathPages;
	const result = await sql<{
		total: number;
		without_pages: number;
		pages: string[] | null;
		buyers: number;
		truncated: number;
	}>`
		with ${firstPayments(query, from, to)}, sequences as materialized (
			select array(
				select step.path
				from (${userSessionIdsSql(siteId, sql`p.account`, asOf)}) owned
				join ${ofKinds("sessions", undefined)} s on s.id = owned.session_id and s.site_id = ${siteId}::uuid
				cross join lateral (
					select e.path, e.received_at, e.id
					from ${ofKinds("events", undefined)} e
					where e.site_id = s.site_id and e.session_id = s.id
						and e.visitor_id = s.visitor_id
						and e.received_at between s.started_at and s.last_activity_at
						and e.received_at < p.paid
						and e.type = 'pageview' and e.path is not null
					order by e.received_at desc, e.id desc limit ${n + 1}
				) step
				where s.started_at < p.paid
				order by step.received_at desc, step.id desc limit ${n + 1}
			) as recent
			from first_payment p
		), counts as (
			select array_reverse(recent[1:${n}]) collate "C" as pages, count(*)::int as buyers,
				count(*) filter (where cardinality(recent) > ${n})::int as truncated
			from sequences group by 1
		), totals as (
			select coalesce(sum(buyers), 0)::int as total,
				coalesce(sum(buyers) filter (where cardinality(pages) = 0), 0)::int as without_pages
			from counts
		)
		select totals.*, c.pages, c.buyers, c.truncated
		from totals left join counts c on cardinality(c.pages) > 0
		order by c.buyers desc, c.pages limit ${limit + 1}
	`.execute(exec);
	const first = result.rows[0];
	if (!first) throw new Error("Missing buyer totals.");
	return {
		from,
		to,
		buyers: first.total,
		withoutPages: first.without_pages,
		rows: result.rows
			.slice(0, limit)
			.flatMap(({ pages, buyers, truncated }) =>
				pages === null ? [] : [{ pages, buyers, truncated }],
			),
		hasMore: result.rows.length > limit,
	};
}

/** One saved step. Path prefixes match their base and descendants, never
 * neighbours such as /thanksgiving for /thanks/*. A path on a custom
 * event is not a page view. JSON containment preserves primitive types.
 */
function funnelMatch(step: FunnelQuery["funnel"]["steps"][number]): Fragment {
	let match: Fragment;
	if ("event" in step) {
		match = sql`e.type = 'event' and e.name = ${step.event}::text`;
	} else if (step.path.endsWith("/*")) {
		const base = step.path.slice(0, -2);
		match = sql`e.type = 'pageview' and (e.path = ${base}::text or starts_with(e.path, ${`${base}/`}::text))`;
	} else {
		match = sql`e.type = 'pageview' and e.path = ${step.path}::text`;
	}
	if (!step.filters?.length) return match;
	const properties = Object.fromEntries(
		step.filters.map(({ key, value }) => [key, value]),
	);
	return sql`${match} and e.properties @> ${JSON.stringify(properties)}::jsonb`;
}

/**
 * #87. Read matching events once. Privacy stays inside one session and
 * never looks up an account. Extended groups by account or, only for an unlinked
 * event, visitor bytes in a separate column. Build parallel arrays with the
 * same order for time, entry label and the matches for each step. An event
 * can match several steps but its array position can only be used once.
 * Advancing strictly by position keeps equal timestamps in event id order.
 * OFFSET 0 prevents the planner from inlining a previous search into every
 * expression that uses it. No arrays or actor ids leave Postgres.
 */
export async function runFunnel(
	exec: QueryExecutorProvider,
	query: FunnelQuery,
): Promise<FunnelResult> {
	checkLimits(["events"], query.range, null);
	const { siteId, dimension, filters, funnel } = query;
	if (dimension !== null && !isSessionDimension(dimension))
		throw new Error("A funnel groups by a session dimension.");
	const offset = clamp(query.offset, 0, LIMITS.maxBreakdownRows);
	const take = Math.min(
		clamp(query.limit, 1, LIMITS.maxPageSize),
		LIMITS.maxBreakdownRows - offset,
	);
	const { from, to } = await resolveRange(exec, query.timeZone, query.range);
	const src = source(
		"event",
		siteId,
		query.kinds,
		from,
		to,
		needsSession(dimension, filters),
		[],
	);
	const matches = funnel.steps.map((step, i) => {
		const match = funnelMatch(step);
		return i === 0 && filters.length
			? sql`(${match} and ${sql.join(filters.map(predicate), sql` and `)})`
			: sql`(${match})`;
	});
	const matchId = (i: number) => sql.id(`m${i}`);
	const position = (i: number) => sql.id(`p${i}`);
	const stage = (i: number) => sql.id(`stage${i}`);
	const collect = (expr: Fragment) =>
		sql`array_agg(${expr} order by e.received_at,e.id)`;
	const label =
		dimension === null
			? sql``
			: sql`, ${collect(column(dimension, null))} as labels`;
	const entry = dimension === null ? sql`null::text` : sql`labels[p0]`;
	const arrays = matches.map((m, i) => sql`${collect(m)} as ${matchId(i)}`);
	const stages = matches.map((_, i) => {
		const previous = position(i - 1);
		const next =
			i === 0
				? sql`array_position(m0,true)`
				: sql`case when ${previous} is not null then array_position(${matchId(i)}, true, ${previous}+1) end`;
		const input = i === 0 ? sql`candidates` : stage(i - 1);
		return sql`${stage(i)} as (select *, ${next} as ${position(i)} from ${input} ${i === 1 ? sql`where p0 is not null` : sql``} offset 0)`;
	});
	// Every later time is at least as late as the last. Once a step is
	// outside the entry window, all steps after it are outside too.
	const at = (i: number) => sql.id(`t${i}`);
	const times = matches.map((_, i) => {
		const stamp = sql`stamps[${position(i)}]`;
		return i === 0
			? sql`${stamp} as t0`
			: sql`case when ${stamp} <= stamps[p0] + ${funnel.window_days * 24}::int * interval '1 hour' then ${stamp} end as ${at(i)}`;
	});
	const counts = matches.map((_, i) => sql`count(${at(i)})::int`);
	const medians = matches
		.slice(1)
		.map(
			(_, i) =>
				sql`round(extract(epoch from percentile_cont(0.5) within group (order by ${at(i + 1)} - ${at(i)})),3)::float8`,
		);
	const group =
		dimension === null
			? sql`true as total, null::text as value`
			: sql`grouping(label)=1 as total, label as value`;
	const groups =
		dimension === null ? sql`` : sql`group by grouping sets ((), (label))`;
	const extended = query.countingUnit === "actor";
	const link = extended ? eventLinkJoinSql() : sql``;
	const eligible = extended
		? sql`(e.visitor_id is not null or e.user_id is not null or l.user_id is not null)`
		: sql`e.session_id is not null`;
	const entity = extended
		? sql`coalesce(e.user_id,l.user_id),
			case when coalesce(e.user_id,l.user_id) is null then e.visitor_id end`
		: sql`e.session_id`;
	const result = await sql<
		FunnelCounts & { value: string | null; total: boolean }
	>`
		with candidates as (
			select ${collect(sql`e.received_at`)} as stamps ${label}, ${sql.join(arrays)}
			from ${src.from} ${link}
			where ${src.where}
				and ${eligible}
				and (${sql.join(matches, sql` or `)})
			group by ${entity}
		), ${sql.join(stages)}, reached as (
			select ${entry} as label, ${sql.join(times)}
			from ${stage(matches.length - 1)} offset 0
		), summary as (
			select ${group}, array[${sql.join(counts)}] as actors,
				array[${sql.join(medians)}] as medians
			from reached ${groups}
		)
		select * from summary order by total desc, actors[1] desc, value collate "C" nulls last
		limit ${offset + take + 2}
	`.execute(exec);
	const [total, ...groupsFound] = result.rows;
	if (!total?.total) throw new Error("Missing funnel totals.");
	return {
		from,
		to,
		actors: total.actors,
		medians: total.medians,
		rows: groupsFound.slice(offset, offset + take),
		hasMore:
			groupsFound.length > offset + take &&
			offset + take < LIMITS.maxBreakdownRows,
		...(await latestOfSite(exec, siteId)),
	};
}
