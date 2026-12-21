import { ACTOR_KINDS, type ActorKind } from "@folkstats/core";

/**
 * The fixed lists of the query API (#13). A metric, a dimension, a filter
 * operator, a sort field and a direction are named here and nowhere else. A
 * name from a request is only ever checked against these lists. It is never
 * used as SQL, and the SQL for each name is written in the EventStore
 * implementation, keyed by these same types.
 *
 * What each metric counts is in "The query surface" in
 * `docs/architecture.md`.
 */

/**
 * Metrics, in the order the API documents them.
 *
 * Event metrics count rows of `events` by `received_at`: `visitors`,
 * `pageviews` and `events`. Session metrics count rows of `sessions` by
 * `started_at`: `sessions`, `bounce_rate`, `avg_session_duration` and
 * `views_per_session`.
 */
export const METRICS = [
	"visitors",
	"sessions",
	"pageviews",
	"events",
	"bounce_rate",
	"avg_session_duration",
	"views_per_session",
] as const;
export type Metric = (typeof METRICS)[number];

export type Grain = "event" | "session";

/** Which table a metric is counted from. */
export const METRIC_GRAIN: Record<Metric, Grain> = {
	visitors: "event",
	sessions: "session",
	pageviews: "event",
	events: "event",
	bounce_rate: "session",
	avg_session_duration: "session",
	views_per_session: "session",
};

/** Dimensions that exist today. They live on the session row. */
export const SESSION_DIMENSIONS = [
	"channel",
	"source",
	"referrer_host",
	"utm_source",
	"utm_medium",
	"utm_campaign",
	"utm_term",
	"utm_content",
	"landing_page",
	"exit_page",
	"device",
	"browser",
	"os",
	"country",
] as const;

/** Dimensions that exist today. They live on the event row. */
export const EVENT_DIMENSIONS = [
	"page_path",
	"event_name",
	"event_property",
] as const;

/**
 * The kinds of actor (#249), from the one list in `packages/core`.
 */
export { ACTOR_KINDS, type ActorKind };

/** The kinds a report counts when a request names none. */
export const DEFAULT_KINDS: readonly ActorKind[] = ["person"];

export function isActorKind(value: string): value is ActorKind {
	return (ACTOR_KINDS as readonly string[]).includes(value);
}

/**
 * The kind of actor is a dimension a filter may name (#249), and the filter
 * decides which kinds a report counts. The breakdown by kind (#113) reads
 * each grain directly rather than joining a server event to a session.
 */
export const KIND_DIMENSION = "kind";

export const DIMENSIONS = [
	"channel",
	"source",
	"referrer_host",
	"utm_source",
	"utm_medium",
	"utm_campaign",
	"utm_term",
	"utm_content",
	"landing_page",
	"page_path",
	"exit_page",
	"event_name",
	"event_property",
	"device",
	"browser",
	"os",
	"country",
	KIND_DIMENSION,
] as const;
export type Dimension = (typeof DIMENSIONS)[number];

export type AvailableDimension =
	| (typeof SESSION_DIMENSIONS)[number]
	| (typeof EVENT_DIMENSIONS)[number];

/** Kind is chosen separately at each grain. */
export function isAvailable(
	dimension: Dimension,
): dimension is AvailableDimension {
	return dimension !== KIND_DIMENSION;
}

/** True for a dimension that is read from the session row. */
export function isSessionDimension(dimension: AvailableDimension): boolean {
	return (SESSION_DIMENSIONS as readonly string[]).includes(dimension);
}

/**
 * Which metric may be asked with which dimension, for a breakdown and for a
 * filter alike. Written out by hand so a change to it is a visible change.
 *
 * - A session metric takes a session dimension. A session has no page path,
 *   no event name and no property, so those are refused.
 * - An event metric takes an event dimension, and a session dimension too,
 *   through the session the event belongs to. An event with no session has no
 *   value for it.
 * - `pageviews` has no event name, because a page view has none.
 */
export const ALLOWED_PAIRS: Record<Metric, readonly AvailableDimension[]> = {
	visitors: [
		...SESSION_DIMENSIONS,
		"page_path",
		"event_name",
		"event_property",
	],
	pageviews: [...SESSION_DIMENSIONS, "page_path", "event_property"],
	events: [...SESSION_DIMENSIONS, "page_path", "event_name", "event_property"],
	sessions: SESSION_DIMENSIONS,
	bounce_rate: SESSION_DIMENSIONS,
	avg_session_duration: SESSION_DIMENSIONS,
	views_per_session: SESSION_DIMENSIONS,
};

export function isAllowedPair(
	metric: Metric,
	dimension: AvailableDimension,
): boolean {
	return ALLOWED_PAIRS[metric].includes(dimension);
}

export const OPERATORS = ["eq", "neq", "contains", "in"] as const;
export type Operator = (typeof OPERATORS)[number];

export const DIRECTIONS = ["asc", "desc"] as const;
export type Direction = (typeof DIRECTIONS)[number];

/** A breakdown sorts by one of its metrics, or by the value of the dimension. */
export const SORT_VALUE = "value";
export const SORT_FIELDS = [...METRICS, SORT_VALUE] as const;
export type SortField = (typeof SORT_FIELDS)[number];

/**
 * The actors list (#68) sorts by when an actor was last seen or by how many
 * sessions it had. Ties are broken by the last seen time, newest first, and
 * then by the type and the actor in byte order, so the order is total and a
 * cursor never repeats or drops a row.
 */
export const ACTOR_SORTS = ["last_seen", "sessions"] as const;
export type ActorSort = (typeof ACTOR_SORTS)[number];

/**
 * The filters the actors list takes. An actor is kept when at least one of
 * its sessions in the range matches. They are the dimensions of where a
 * session came from, where it landed and the opening device and country. The exit page and the event
 * dimensions are not on the list, and `has_event` names an event instead.
 */
export const ACTOR_FILTER_DIMENSIONS = [
	"channel",
	"source",
	"referrer_host",
	"utm_source",
	"utm_medium",
	"utm_campaign",
	"utm_term",
	"utm_content",
	"landing_page",
	"device",
	"browser",
	"os",
	"country",
] as const satisfies readonly (typeof SESSION_DIMENSIONS)[number][];

export function isActorFilterDimension(dimension: AvailableDimension): boolean {
	return (ACTOR_FILTER_DIMENSIONS as readonly string[]).includes(dimension);
}

export const INTERVALS = ["hour", "day"] as const;
export type Interval = (typeof INTERVALS)[number];

export const RANGE_PRESETS = [
	"today",
	"yesterday",
	"7d",
	"30d",
	"90d",
] as const;
export type RangePreset = (typeof RANGE_PRESETS)[number];

/** One filter, after the route has checked it. */
export interface QueryFilter {
	dimension: AvailableDimension;
	/** The key of the property, for `event_property` only. Bound, never SQL. */
	propertyKey: string | null;
	operator: Operator;
	/** One value for `eq`, `neq` and `contains`. One or more for `in`. */
	values: string[];
}

/**
 * The kinds a request asks for, from its filters on `kind`. They are the
 * kinds that pass every one of those filters, in the order of `ACTOR_KINDS`.
 * With no filter on `kind` they are `DEFAULT_KINDS`, so a filter on `kind`
 * replaces the default and `neq bot` keeps crawlers. The list can be empty,
 * which counts nothing.
 */
export function kindsOf(
	filters: readonly { operator: Operator; values: readonly string[] }[],
): ActorKind[] {
	if (filters.length === 0) return [...DEFAULT_KINDS];
	return ACTOR_KINDS.filter((kind) =>
		filters.every((filter) => {
			switch (filter.operator) {
				case "eq":
				case "in":
					return filter.values.includes(kind);
				case "neq":
					return !filter.values.includes(kind);
				default:
					return false;
			}
		}),
	);
}

/** A value of a metric. A rate with nothing to divide is null. */
export type MetricValues = Partial<Record<Metric, number | null>>;

/**
 * A span of whole days in the site's zone. `startDate` is the first day and
 * `endDate` the day after the last one, both as `YYYY-MM-DD`. The database
 * turns them into instants with the site's zone, so a day that is 23 or 25
 * hours long is cut correctly.
 */
export interface LocalDateRange {
	startDate: string;
	endDate: string;
}

/**
 * The limits. The route checks each one and answers 400. The store holds the
 * range limits, the metric list and the page limits as well (see `checkLimits`
 * and `runBreakdown` in `store/pg-query.ts`), so a caller that is not a route
 * meets them too. The size, filter and value limits are the schema's alone.
 */
export const LIMITS = {
	/** The most filters in one request. */
	maxFilters: 10,
	/** The most values in the list of an `in` filter. */
	maxInValues: 50,
	/** The longest filter value, in characters. A path is at most 512. */
	maxFilterValueLength: 512,
	/** The longest range, in days. */
	maxRangeDays: 366,
	/** The longest range that hourly buckets may cover, in days. 744 buckets. */
	maxHourlyRangeDays: 31,
	/** The most rows on one page of a breakdown. */
	maxPageSize: 100,
	pageSize: 25,
	buyerPathPages: 5,
	/**
	 * The most things on one page of a journey (#74): steps, session headers
	 * and server events, each counted once.
	 */
	maxJourneyPageSize: 200,
	journeyPageSize: 50,
	/** The most rows of a breakdown that can be reached at all, over all pages. */
	maxBreakdownRows: 1000,
	/** The longest time one query may run, in milliseconds. */
	statementTimeoutMs: 10_000,
	/** A range of this many days or fewer is cut in hours unless asked for. */
	autoHourlyDays: 2,
} as const;

/**
 * The dimensions of the revenue reports (#65). They are the four labels the
 * attribution snapshot of #18 copies from a touch onto a revenue row, under
 * the names of the session dimensions they were copied from. The other
 * session dimensions are not in the snapshot, and reading them would need a
 * join to a session that may have been recomputed or removed since.
 */
export const REVENUE_DIMENSIONS = [
	"channel",
	"source",
	"utm_campaign",
	"landing_page",
] as const satisfies readonly (typeof SESSION_DIMENSIONS)[number][];
export type RevenueDimension = (typeof REVENUE_DIMENSIONS)[number];

/** Which touch of the snapshot the revenue reports read (#65). */
export const TOUCHES = ["first", "last"] as const;
export type Touch = (typeof TOUCHES)[number];

/** Live money or test money. Live unless asked. */
export const MONEY_MODES = ["live", "test"] as const;
export type MoneyMode = (typeof MONEY_MODES)[number];
