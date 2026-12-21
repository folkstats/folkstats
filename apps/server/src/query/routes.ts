import {
	ATTRIBUTION_STATES,
	AUTOMATION_FLAGS,
	ERROR_STATUS,
	errorBody,
	errorBodySchema,
	funnelSlugSchema,
	MAX_EVENT_NAME_LENGTH,
	MAX_PROPERTY_KEY_LENGTH,
	MAX_USER_ID_LENGTH,
	markerRevision,
	REVENUE_TYPES,
	type TrackingPlan,
} from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { AppEnv } from "../app.js";
import { countryStatus } from "../country.js";
import { sendError, sendPrivacyRefusal } from "../errors.js";
import {
	computeFreshness,
	FRESHNESS_STATES,
	type KindFreshness,
} from "../freshness.js";
import { describeError } from "../log.js";
import { CHANNELS } from "../sources/channels.js";
import {
	type Actor,
	type ActorListQuery,
	type BreakdownQuery,
	type EventStore,
	type FunnelCounts,
	type JourneyItem,
	type JourneyStep,
	type LatestByKind,
	QueryBusyError,
	QueryTimeoutError,
	type RevenueFilter,
	type SeriesQuery,
	type SeriesResult,
	SumTooLargeError,
} from "../store/event-store.js";
import type { FunnelStore } from "../store/pg-funnel-store.js";
import type { Site, SiteStore } from "../store/site-store.js";
import type { TrackingPlanStore } from "../store/tracking-plan-store.js";
import { minorUnitDigits, minorUnitDigitsSchema } from "./currency.js";
import {
	type CursorState,
	decodeCursor,
	encodeCursor,
	fingerprint,
	MAX_CURSOR_LENGTH,
} from "./cursor.js";
import {
	ACTOR_KINDS,
	ACTOR_SORTS,
	type ActorKind,
	type AvailableDimension,
	DIMENSIONS,
	DIRECTIONS,
	type Direction,
	INTERVALS,
	type Interval,
	isActorFilterDimension,
	isActorKind,
	isAllowedPair,
	KIND_DIMENSION,
	kindsOf,
	LIMITS,
	METRIC_GRAIN,
	METRICS,
	type Metric,
	MONEY_MODES,
	OPERATORS,
	type QueryFilter,
	RANGE_PRESETS,
	REVENUE_DIMENSIONS,
	SESSION_DIMENSIONS,
	SORT_FIELDS,
	type SortField,
} from "./definitions.js";
import { historyMode, historySchema, metricValuesSchema } from "./history.js";
import {
	decodeJourneyCursor,
	encodeJourneyCursor,
	type JourneyCursorState,
} from "./journey-cursor.js";
import {
	comparisonMoney,
	markerComparisonSchema,
} from "./marker-comparison.js";
import { allowedLabels } from "./privacy.js";
import {
	addDays,
	isCalendarDate,
	previousRange,
	type RangeRequest,
	resolveRange,
} from "./range.js";

/**
 * The query routes of one site (#13), under `/v1/sites/{id}/query`.
 *
 * They sit behind the owner's session (#47). They are POST requests that
 * only read, and the gate still asks for the CSRF token on them, as on every
 * POST made with the session's cookie. Keys (#55) join the same gate.
 *
 * Three routes and not one, because the three answers have three shapes. A
 * total is one number for each metric. A series is a list of buckets with the
 * same numbers in each. A breakdown is a page of rows of one dimension. One
 * route would need an answer that is one of three shapes, which a generated
 * client types as a union a caller has to take apart, and it would carry
 * fields that mean nothing for two of the kinds (an interval, a sort, a
 * page). Each route has its own request and response schema, and they share
 * the range, the metrics and the filters.
 *
 * They are `POST` because a filter is a structured value, and a query string
 * cannot carry one without a made-up syntax. They only read. Nothing is
 * stored, and a repeat of a request is harmless.
 */

export const requestIdHeader = z.object({
	"x-request-id": z.string().describe("Made by the server for each request."),
});

export const ACCESS_NOTE =
	"Needs the owner's session, and the session's CSRF token in `x-csrf-token` for a POST, which these reads are. Or an API key with the `read` scope in `Authorization: Bearer`, which needs no CSRF token. A key restricted to another site gets 404. Privacy mode allows aggregate reads only. Individual visitors, journeys, buyer paths and revenue require Extended analytics.";

const METRICS_TEXT =
	"Metrics. `visitors` is the number of distinct visitor ids among the events received in the range. A visitor id lasts one day in the default mode, so a person who comes back on another day is counted once for each day. It is not a count of unique people. An event with no visitor id is not counted. `pageviews` is the number of page view events received in the range. `events` is the number of events of every type received in the range, page views included. `sessions` is the number of sessions that started in the range, counted by the time of their first event. A session that started before the range and runs into it is not counted. A session that started inside the range and runs past its end is counted whole, in the range where it started. `bounce_rate` is the share of those sessions that were a bounce, from 0 to 1. A bounce is a session with exactly one page view and no custom event. `avg_session_duration` is the mean duration of those sessions in whole seconds. `views_per_session` is the page views of those sessions divided by their number. A rate or a mean over no sessions is null and never zero. The `pageviews` metric counts events and `views_per_session` counts the page views kept on sessions, so an event that belongs to no session is in the first only.";

const DIMENSIONS_TEXT =
	"Native dimensions. With history, Plausible keeps its own labels byte for byte, including device labels such as Desktop and country (none). Privacy mode permits exact matches (`eq`, `in`) on public page paths, classified channels and sources, country, device, browser, OS, declared events and declared public `page_id`, `link_id` and `link_type` values. It refuses UTM and referrer groups or filters, partial matches and unsafe labels. A session dimension is one of `channel`, `source`, `referrer_host`, `utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content`, `landing_page`, `exit_page`, `device`, `browser`, `os` and `country`. Country is an uppercase two-letter code, unknown for no public match or null for a session with no lookup. They are set when the session starts, so every event of a session has the values of its session. An event dimension is one of `page_path`, `event_name` and `event_property`, which reads the property named by `property_key` of custom and page view events alike. Device is desktop, mobile, tablet or unknown. Browser and OS group by family only, with unknown for a missing family. A breakdown by `kind` shows all actor kinds with activity unless a kind filter narrows them. Server events count under their own kind. A session metric (`sessions`, `bounce_rate`, `avg_session_duration`, `views_per_session`) goes with session dimensions only. An event metric (`visitors`, `pageviews`, `events`) goes with every dimension, and with a session dimension it is read through the session the event belongs to, and an event with no session has no value there. `pageviews` does not go with `event_name`, because a page view has no name. The same rule decides which dimensions a filter may use with the metrics asked for.";

const FILTERS_TEXT =
	"Filters are joined with AND. `eq` and `neq` compare a whole value, and a row with no value is not equal to anything, so it passes `neq`. `contains` matches part of a value without regard to case, and `%`, `_` and the backslash in the value mean themselves. `in` takes a list. A filter that names `event_property` carries the key in `property_key`.";

const KINDS_TEXT =
	"A filter on `kind` chooses the kinds of actor counted (#249). A kind is `person`, `agent`, `bot` or `crawler`, and is compared with `eq`, `neq` or `in`. A request with no filter on `kind` counts people only, except a breakdown by `kind` itself. The kinds counted are the ones that pass every filter on `kind`, so such a filter replaces the default, and `neq` with `bot` counts people, agents and crawlers. A filter on `kind` goes with every metric. An event of a session has its session's kind. An ingest key can mark a linked session or a server event as `agent` (#250). A later session has its own kind.";

export const RANGE_TEXT = `The range is a preset or two dates, cut in the site's time zone. \`today\` and \`yesterday\` are one day. \`7d\`, \`30d\` and \`90d\` end today and run back that many days, today included. Two dates name the first and the last day, and both are included. A range is at most ${LIMITS.maxRangeDays} days. A day is cut at local midnight, so on the day the clocks change it has 23 or 25 hours. \`compare\` adds the period of the same number of days just before the range, cut the same way.`;

export const UNTRUSTED_TEXT =
	"A value in a row is text a stranger wrote, exactly as stored, and it can hold anything. A client must show it as text, never as HTML and never as a link built from it.";

export const FRESHNESS_TEXT =
	"`freshness` says how fresh the data is, whatever the range. Retained declared crawler events never count toward freshness, even when requested by kind. `state` is `fresh` when the site's latest event is no older than its `stale_after_minutes` setting, `stale` when it is older, and `never` when the site has not received an event. A site that never received an event is not stale. `kinds` holds one entry for each kind of source that exists, with its own time and state. It holds `browser`, `server` and `request`. A site with a live Stripe signing secret also has `stripe`, the last verified and handled live delivery even when it wrote no revenue. Test-mode deliveries never count. A kind that has never reported is `never`. The state of the site is `fresh` when any kind is fresh. `last_event_at` is the latest of the kinds, or null. `as_of` is the time of the server's clock that the states were worked out at. `last_test_event_at` is the time of the latest synthetic test event, which is kept out of every report and never counts as fresh data.";

const errorResponse = (description: string) => ({
	description,
	content: { "application/json": { schema: errorBodySchema } },
	headers: requestIdHeader,
});

export const unauthorizedResponse = errorResponse(
	"No live session of the owner and no live API key. Sign in first (#47), or send a key (#55).",
);
export const forbiddenResponse = errorResponse(
	"Signed in with the cookie, but the CSRF token is missing or wrong, an API key lacks the required scope, or the feature is unavailable in Privacy mode.",
);
export const validationResponse = errorResponse(
	"The request is readable and does not match the schema, or asks for something refused. `fields` names schema fields only, and the message is fixed text.",
);
export const notFoundResponse = errorResponse(
	"No site has this id, or an API key restricted to another site asked for it.",
);
export const timeoutResponse = errorResponse(
	`The query ran past its time limit of ${LIMITS.statementTimeoutMs / 1000} seconds and was stopped. Try a shorter range or fewer filters.`,
);
export const busyResponse = errorResponse(
	"Every connection the query routes may use is in use. The query was not run. Try again in a moment.",
);
export const internalResponse = errorResponse(
	"An unexpected error. Every route can answer this.",
);

export const idParamSchema = z.object({
	id: z.uuid().describe("The site's id, a UUID made by the database."),
});

const NO_NUL = (value: string) => !value.includes("\u0000");

const dateSchema = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}$/)
	.refine(isCalendarDate)
	.describe("A calendar date as `YYYY-MM-DD`, in the site's time zone.");

export const rangeSchema = z
	.union([
		z.object({ preset: z.enum(RANGE_PRESETS) }).strict(),
		z.object({ from: dateSchema, to: dateSchema }).strict(),
	])
	.describe(RANGE_TEXT);

const metricsSchema = z
	.array(z.enum(METRICS))
	.min(1)
	.max(METRICS.length)
	.refine((list) => new Set(list).size === list.length)
	.describe("The metrics to compute, each once. See the route text.");

const propertyKeySchema = z
	.string()
	.min(1)
	.max(MAX_PROPERTY_KEY_LENGTH)
	.refine(NO_NUL)
	.describe(
		`The key of an event property, at most ${MAX_PROPERTY_KEY_LENGTH} characters. It is data. It is bound as a parameter and never becomes part of a statement.`,
	);

export const valueSchema = z
	.string()
	.min(1)
	.max(LIMITS.maxFilterValueLength)
	.refine(NO_NUL);

const filterSchema = z
	.object({
		dimension: z.enum(DIMENSIONS),
		property_key: propertyKeySchema
			.optional()
			.describe("Required for `event_property` and refused for any other."),
		operator: z.enum(OPERATORS),
		value: valueSchema
			.optional()
			.describe(
				`For \`eq\`, \`neq\` and \`contains\`. At most ${LIMITS.maxFilterValueLength} characters.`,
			),
		values: z
			.array(valueSchema)
			.min(1)
			.max(LIMITS.maxInValues)
			.optional()
			.describe(
				`For \`in\`. One to ${LIMITS.maxInValues} values of at most ${LIMITS.maxFilterValueLength} characters each.`,
			),
	})
	.strict()
	.superRefine((filter, ctx) => {
		const takesList = filter.operator === "in";
		if (takesList ? filter.values === undefined : filter.value === undefined) {
			ctx.addIssue({
				code: "custom",
				path: [takesList ? "values" : "value"],
				message: "Missing.",
			});
		}
		if (takesList ? filter.value !== undefined : filter.values !== undefined) {
			ctx.addIssue({
				code: "custom",
				path: [takesList ? "value" : "values"],
				message: "Not for this operator.",
			});
		}
		checkPropertyKey(ctx, filter.dimension, filter.property_key);
	});

function checkPropertyKey(
	ctx: z.RefinementCtx,
	dimension: string,
	key: string | undefined,
) {
	const needs = dimension === "event_property";
	if (needs !== (key !== undefined)) {
		ctx.addIssue({
			code: "custom",
			path: ["property_key"],
			message: needs ? "Missing." : "Not for this dimension.",
		});
	}
}

const filtersSchema = z
	.array(filterSchema)
	.max(LIMITS.maxFilters)
	.default([])
	.describe(
		`${FILTERS_TEXT} ${KINDS_TEXT} At most ${LIMITS.maxFilters} filters.`,
	);

const compareSchema = z
	.boolean()
	.default(false)
	.describe(
		"True adds the same answer for the period just before, of the same length.",
	);

const goalRequest = z
	.boolean()
	.optional()
	.describe(
		"Add conversion counts for all marked goals when visitors are requested on native data. A goal and matching traffic must share a session, visitor and bucket.",
	);
const goalCounts = z
	.object({ visitors: z.number().int(), rate: z.number().nullable() })
	.optional()
	.describe(
		"Visitors with a marked goal and their share of visitors. Absent without marks. Null rate for no visitors.",
	);
const totalsBodySchema = z
	.object({
		history: historyMode.optional(),
		range: rangeSchema,
		metrics: metricsSchema,
		filters: filtersSchema,
		compare: compareSchema,
		conversions: goalRequest,
	})
	.strict()
	.meta({ id: "TotalsQuery" });

const seriesBodySchema = z
	.object({
		history: historyMode.optional(),
		range: rangeSchema,
		metrics: metricsSchema,
		filters: filtersSchema,
		compare: compareSchema,
		conversions: goalRequest,
		interval: z
			.enum(INTERVALS)
			.optional()
			.describe(
				`The size of a bucket. Left out, a range of ${LIMITS.autoHourlyDays} days or fewer is cut in hours and a longer one in days. Hours are allowed for ${LIMITS.maxHourlyRangeDays} days at most. A bucket is a local hour or a local day, so a day with 23 or 25 hours has that many hourly buckets.`,
			),
	})
	.strict()
	.meta({ id: "TimeSeriesQuery" });

const breakdownBodySchema = z
	.object({
		event_details: z
			.boolean()
			.optional()
			.describe(
				"Extended native event_name only. Include distinct actors and the ten most frequent property keys, with up to five values each. Labels are untrusted.",
			),
		conversions: z
			.boolean()
			.optional()
			.describe(
				"With visitors, add the marked-event rate for each label and its independent live first-touch net when supported. Without marks, eligible net appears in revenue alone.",
			),
		history: historyMode.optional(),
		range: rangeSchema,
		metrics: metricsSchema.describe(
			"The metrics to compute. All of them are event metrics or all are session metrics, because the two are counted over different rows.",
		),
		filters: filtersSchema,
		dimension: z.enum(DIMENSIONS),
		property_key: propertyKeySchema
			.optional()
			.describe("Required for `event_property` and refused for any other."),
		sort_by: z
			.enum(SORT_FIELDS)
			.optional()
			.describe(
				"One of the metrics asked for, or `value` for the value of the dimension. Left out, the first metric.",
			),
		direction: z
			.enum(DIRECTIONS)
			.optional()
			.describe(
				"Left out, `desc` for a metric and `asc` for `value`. Rows that tie are ordered by value in byte order, so a page never repeats or drops a row.",
			),
		limit: z
			.number()
			.int()
			.min(1)
			.max(LIMITS.maxPageSize)
			.default(LIMITS.pageSize)
			.describe(`The rows on one page, at most ${LIMITS.maxPageSize}.`),
		offset: z
			.number()
			.int()
			.min(0)
			.max(LIMITS.maxBreakdownRows - 1)
			.default(0)
			.describe(
				`The rows to skip. \`offset\` and \`limit\` together reach at most row ${LIMITS.maxBreakdownRows}. Rows past that are never returned, so narrow the query with a filter.`,
			),
	})
	.strict()
	.superRefine((body, ctx) => {
		checkPropertyKey(ctx, body.dimension, body.property_key);
		if (
			body.event_details &&
			(body.dimension !== "event_name" ||
				(body.history && body.history !== "native"))
		)
			ctx.addIssue({
				code: "custom",
				path: ["event_details"],
				message: "Event details require native event names.",
			});
		if (body.conversions && !body.metrics.includes("visitors"))
			ctx.addIssue({
				code: "custom",
				path: ["metrics"],
				message: "Conversions need visitors.",
			});
		if (body.offset + body.limit > LIMITS.maxBreakdownRows) {
			ctx.addIssue({
				code: "custom",
				path: ["offset"],
				message: "Too deep.",
			});
		}
	})
	.meta({ id: "BreakdownQuery" });

export const rangeBodySchema = z
	.object({
		from: z.iso.datetime().describe("The first instant of the range."),
		to: z.iso.datetime().describe("The end of the range, not included."),
		from_date: z.string().describe("The first local day."),
		to_date: z.string().describe("The last local day, included."),
		time_zone: z.string().describe("The site's IANA time zone."),
	})
	.meta({ id: "QueryRange" });

const freshnessStateSchema = z
	.enum(FRESHNESS_STATES)
	.describe(
		"`fresh` when the latest event is no older than the threshold, `stale` when it is older, `never` when no event was ever received.",
	);

const kindFreshnessSchema = z
	.object({
		state: freshnessStateSchema,
		last_event_at: z.iso
			.datetime()
			.nullable()
			.describe(
				"The time of the latest event of this kind, or null. Retained declared crawler events do not count.",
			),
	})
	.meta({ id: "KindFreshness" });

export const freshnessSchema = z
	.object({
		state: freshnessStateSchema.describe(
			"The state of the site as a whole. `fresh` when any kind is fresh, `stale` when a kind has reported and none is fresh, `never` when no kind has.",
		),
		as_of: z.iso
			.datetime()
			.describe("The server's clock when the states were worked out."),
		stale_after_minutes: z
			.number()
			.int()
			.describe("The site's setting, or the default of 2880."),
		last_event_at: z.iso
			.datetime()
			.nullable()
			.describe(
				"The time of the site's latest event of any kind, or null. Test events and retained declared crawler events do not count.",
			),
		last_test_event_at: z.iso
			.datetime()
			.nullable()
			.describe(
				"The time of the latest synthetic test event, or null. Never fresh data.",
			),
		kinds: z
			.object({
				browser: kindFreshnessSchema.describe(
					"Events from the tracker script and `POST /api/event`.",
				),
				server: kindFreshnessSchema.describe(
					"Events from the site's own backend through `POST /v1/events`. `never` until the first one arrives.",
				),
				request: kindFreshnessSchema.describe(
					"Page requests the site's own server reported through `POST /v1/page-requests`. `never` until the first one arrives.",
				),
				stripe: kindFreshnessSchema
					.optional()
					.describe(
						"Absent without a live Stripe signing secret. The time of the last verified and handled live delivery, recorded to the minute, even when it wrote no revenue. `never` until the first such delivery with the current secret. Test deliveries never count.",
					),
			})
			.describe(
				"One key for each kind of source that exists. A kind added later is an added key.",
			),
	})
	.meta({ id: "QueryFreshness" });

const pointSchema = z.object({
	start: z.iso.datetime().describe("The start of the bucket."),
	end: z.iso.datetime().describe("The end of the bucket, not included."),
	label: z
		.string()
		.describe(
			"The local day as `YYYY-MM-DD`, or the local hour as `YYYY-MM-DDTHH:MM`. On a day with 25 hours one hour label appears twice, and `start` tells the two apart.",
		),
	metrics: metricValuesSchema,
	conversions: goalCounts,
});

const countryLookupSchema = z
	.object({
		status: z.enum(["unconfigured", "current", "stale"]),
		month: z.string().nullable(),
		attribution_url: z.literal("https://db-ip.com"),
	})
	.describe(
		"Present for country breakdowns and filters. Current server file month, not historical coverage. Stale after the following UTC month. Web pages using results must link to https://db-ip.com with IP Geolocation by DB-IP (CC BY 4.0).",
	)
	.meta({ id: "CountryLookup" });
const totalsResponseSchema = z
	.object({
		country_lookup: countryLookupSchema.optional(),
		site_id: z.uuid(),
		history: historySchema.optional(),
		range: rangeBodySchema,
		metrics: metricValuesSchema,
		conversions: goalCounts,
		comparison: z
			.object({
				history: historySchema.optional(),
				range: rangeBodySchema,
				metrics: metricValuesSchema,
				conversions: goalCounts,
			})
			.nullable()
			.describe("The period just before, or null when not asked for."),
		freshness: freshnessSchema,
	})
	.meta({ id: "TotalsAnswer" });

const seriesResponseSchema = z
	.object({
		country_lookup: countryLookupSchema.optional(),
		site_id: z.uuid(),
		history: historySchema.optional(),
		range: rangeBodySchema,
		interval: z.enum(INTERVALS),
		points: z
			.array(pointSchema)
			.describe(
				"Every bucket of the range in time order. An empty native bucket has zero counts. Missing imported evidence yields null. A visitor who is in two buckets is counted in both, so the visitors of the buckets can add up to more than the total.",
			),
		comparison: z
			.object({
				history: historySchema.optional(),
				range: rangeBodySchema,
				interval: z.enum(INTERVALS),
				points: z.array(pointSchema),
			})
			.nullable(),
		freshness: freshnessSchema,
	})
	.meta({ id: "TimeSeriesAnswer" });

const conversionsSchema = z.object({
	visitors: z
		.number()
		.int()
		.describe(
			"Distinct daily visitor IDs with a marked event in the same site, session and period as qualifying traffic.",
		),
	rate: z
		.number()
		.nullable()
		.describe(
			"Converted visitors divided by the row's visitors. Null for no visitors.",
		),
	revenue: z
		.array(
			z.object({
				currency: z.string(),
				minor_unit_digits: minorUnitDigitsSchema,
				net_minor: z
					.number()
					.int()
					.nullable()
					.describe(
						"Net in minor units, null for a sum outside the safe integer range.",
					),
			}),
		)
		.nullable()
		.describe(
			"Independent live first-touch net for the label. Null in Privacy mode, without a live webhook or live money, or for unsupported dimensions, filters or kinds.",
		),
});
const breakdownResponseSchema = z
	.object({
		country_lookup: countryLookupSchema.optional(),
		site_id: z.uuid(),
		history: historySchema.optional(),
		range: rangeBodySchema,
		dimension: z.enum(DIMENSIONS),
		property_key: z.string().nullable(),
		metrics: z.array(z.enum(METRICS)),
		rows: z
			.array(
				z.object({
					value: z
						.string()
						.nullable()
						.describe(
							`The value of the dimension, or null for rows that have none. ${UNTRUSTED_TEXT}`,
						),
					declared: z
						.boolean()
						.optional()
						.describe(
							"Only for event_name. True when the site's current tracking plan declares this exact name. False for missing or undeclared names. A declared name says nothing about the safety of property values.",
						),
					metrics: metricValuesSchema,
					conversions: conversionsSchema.optional(),
					revenue: conversionsSchema.shape.revenue
						.optional()
						.describe(
							"Eligible live first-touch net when no goals are marked.",
						),
					details: z
						.object({
							actors: z
								.int()
								.describe(
									"Unique linked or explicit accounts and unlinked visitor IDs. Events with neither add no actor.",
								),
							properties: z.array(
								z.object({
									key: z.string().describe(UNTRUSTED_TEXT),
									count: z.int(),
									values: z.array(
										z.object({
											value: z.string().describe(UNTRUSTED_TEXT),
											count: z.int(),
										}),
									),
								}),
							),
						})
						.optional(),
				}),
			)
			.describe("The page of rows, sorted."),
		limit: z.number().int(),
		offset: z.number().int(),
		has_more: z
			.boolean()
			.describe(
				"True when there is a row after this page and it is within the row limit.",
			),
		freshness: freshnessSchema,
	})
	.meta({ id: "BreakdownAnswer" });

export const totalsQueryRoute = createRoute({
	method: "post",
	path: "/sites/{id}/query/totals",
	summary: "Totals of one site",
	description: `One number for each metric over a range, and for the period before it when asked. ${ACCESS_NOTE} ${RANGE_TEXT} ${METRICS_TEXT} ${DIMENSIONS_TEXT} ${FILTERS_TEXT} ${FRESHNESS_TEXT} Only this site is read, the one in the address. An archived site can be read.`,
	request: {
		params: idParamSchema,
		body: {
			required: true,
			content: { "application/json": { schema: totalsBodySchema } },
		},
	},
	responses: {
		200: {
			description: "The totals.",
			content: { "application/json": { schema: totalsResponseSchema } },
			headers: requestIdHeader,
		},
		400: validationResponse,
		404: notFoundResponse,
		401: unauthorizedResponse,
		403: forbiddenResponse,
		500: internalResponse,
		503: busyResponse,
		504: timeoutResponse,
	},
});

export const timeSeriesQueryRoute = createRoute({
	method: "post",
	path: "/sites/{id}/query/timeseries",
	summary: "Time series of one site",
	description: `The metrics in buckets of an hour or a day, cut in the site's time zone, with a bucket for every hour or day of the range, empty native counts as zeros and missing historical counts as null. A session metric is placed by the start of the session and an event metric by the time the server received the event. ${ACCESS_NOTE} ${RANGE_TEXT} ${METRICS_TEXT} ${DIMENSIONS_TEXT} ${FILTERS_TEXT} ${FRESHNESS_TEXT} Only this site is read, the one in the address. An archived site can be read.`,
	request: {
		params: idParamSchema,
		body: {
			required: true,
			content: { "application/json": { schema: seriesBodySchema } },
		},
	},
	responses: {
		200: {
			description: "The buckets.",
			content: { "application/json": { schema: seriesResponseSchema } },
			headers: requestIdHeader,
		},
		400: validationResponse,
		404: notFoundResponse,
		401: unauthorizedResponse,
		403: forbiddenResponse,
		500: internalResponse,
		503: busyResponse,
		504: timeoutResponse,
	},
});

export const breakdownQueryRoute = createRoute({
	method: "post",
	path: "/sites/{id}/query/breakdown",
	summary: "Breakdown of one site by a dimension",
	description: `Rows of one dimension with their metrics, sorted, limited and paged by an offset. At most ${LIMITS.maxPageSize} rows to a page and ${LIMITS.maxBreakdownRows} rows reachable in all. ${UNTRUSTED_TEXT} ${ACCESS_NOTE} ${RANGE_TEXT} ${METRICS_TEXT} ${DIMENSIONS_TEXT} ${FILTERS_TEXT} ${FRESHNESS_TEXT} Only this site is read, the one in the address. An archived site can be read. A breakdown does not take \`compare\`.`,
	request: {
		params: idParamSchema,
		body: {
			required: true,
			content: { "application/json": { schema: breakdownBodySchema } },
		},
	},
	responses: {
		200: {
			description: "The page of rows.",
			content: { "application/json": { schema: breakdownResponseSchema } },
			headers: requestIdHeader,
		},
		400: validationResponse,
		404: notFoundResponse,
		401: unauthorizedResponse,
		403: forbiddenResponse,
		500: internalResponse,
		503: busyResponse,
		504: timeoutResponse,
	},
});

/** The window of the live read, in seconds. Fixed, and sent back in the answer. */
export const LIVE_WINDOW_SECONDS = 300;

const liveResponseSchema = z
	.object({
		site_id: z.uuid(),
		country_lookup: countryLookupSchema.optional(),
		countries: z
			.array(
				z.object({
					country: z
						.string()
						.regex(/^[A-Z]{2}$/)
						.nullable()
						.describe(
							"Country of the session of the visitor ID's latest matching event. Null if unavailable.",
						),
					visitors: z.number().int().positive(),
					recent: z
						.number()
						.int()
						.nonnegative()
						.describe(
							"Visitor IDs in this group with activity in the last 15 seconds, including both ends. These can be returning visitors.",
						),
				}),
			)
			.optional()
			.describe(
				"Only with countries=true. Each visitor ID belongs to one group. The counts sum to visitors. Sorted by count descending, then country code.",
			),
		visitors: z
			.number()
			.int()
			.describe(
				"The number of distinct visitor ids with an event in the window. A visitor id lasts one day in the default mode, so this is not a count of unique people. An event with no visitor id is not counted.",
			),
		window_seconds: z
			.number()
			.int()
			.describe("The length of the window, always 300."),
		since: z.iso
			.datetime()
			.describe("The start of the window. An event at this instant counts."),
		until: z.iso
			.datetime()
			.describe(
				"The end of the window, the server's clock. An event at this instant counts.",
			),
		freshness: freshnessSchema,
	})
	.meta({ id: "LiveAnswer" });

export const liveQueryRoute = createRoute({
	method: "get",
	path: "/sites/{id}/query/live",
	summary: "Visitors right now on one site",
	description: `The number of distinct visitor ids with an event in the last ${LIVE_WINDOW_SECONDS / 60} minutes, counted up to the server's clock, and the window it used. It takes no date range. The optional comma-separated kinds parameter selects distinct actor kinds (person, agent, bot or crawler). It defaults to people only. ${ACCESS_NOTE} ${FRESHNESS_TEXT} Only this site is read, the one in the address. An archived site can be read.`,
	request: {
		params: idParamSchema,
		query: z.object({
			countries: z
				.enum(["true", "false"])
				.optional()
				.describe(
					"Include aggregate visitor and recent activity counts by country. Defaults to false.",
				),
			kinds: z
				.string()
				.refine((value) => {
					const kinds = value.split(",");
					return (
						kinds.length <= 4 &&
						new Set(kinds).size === kinds.length &&
						kinds.every(isActorKind)
					);
				})
				.optional()
				.describe("Comma-separated actor kinds, default person."),
		}),
	},
	responses: {
		200: {
			description: "The count.",
			content: { "application/json": { schema: liveResponseSchema } },
			headers: requestIdHeader,
		},
		400: validationResponse,
		404: notFoundResponse,
		401: unauthorizedResponse,
		403: errorResponse("An API key without the `read` scope."),
		500: internalResponse,
		503: busyResponse,
		504: timeoutResponse,
	},
});

const ACTORS_TEXT =
	"An actor is a user, the site's own id for an account, or a visitor id whose sessions nobody identified. A session that a proven identify linked to a user belongs to that user, and all of a user's linked sessions are one row. A session with no link belongs to its visitor id, and each visitor id is its own row. A server event belongs to the user it names. Nothing is joined on a visitor id alone, so two people behind one network who signed in are two users, and a visitor id that two users share stays a row of its own with `shared` true. A visitor id lasts one day in the default mode, because it is made with a salt that changes at 00:00 UTC. A visitor row is therefore at most one day of one browser on one network, and the session that crosses midnight. The same person on another day is another visitor row, and a visitor row is never a returning person.";

const ACTOR_COUNTS_TEXT =
	"A row counts the sessions that started in the range, as the `sessions` metric does, and the server events received in it. `first_seen` is the start of the first of them. `last_seen` is the latest activity of those sessions, which can run past the end of the range for a session that started inside it, or the latest server event. `first_source` is the channel and the source of the earliest of those sessions, and null for a user with server events only or a session from before sources were kept. A row is made of the actor's sessions and server events of the kinds asked for, people only unless a filter on `kind` says otherwise, and `kind` is the first of `person`, `agent`, `bot` and `crawler` among them, so evidence of a person wins. `paid` keeps the actors who paid, or those who did not (#18).";

const CURSOR_TEXT =
	"Pages are read with a cursor and never with an offset. The first page sets `as_of` five seconds before the server clock or earlier if the oldest pending event or link for this site predates that time (#202). Only sessions started, events received and links made strictly before `as_of` count. `next_cursor` holds that time and the place of the last row, so every page uses the first cutoff. The server sees only its local event buffer and identifies in progress. A late write from another process or a request still outside those paths can make a row disappear or repeat. A preset range is cut at `as_of` too, so a list paged across midnight stays one list. Send the same body with the cursor for the next page. Only `limit` may change. A cursor made for another site or another body, or before the site's time zone changed, is refused with a 400 that names `cursor`. A server event sent later with its own `time` before `as_of` can be missed or repeated in the same way. A session uses its current kind, so a backend agent mark can move a row between pages. Start again without the cursor after marking.";

const actorFiltersSchema = z
	.array(filterSchema)
	.max(LIMITS.maxFilters)
	.default([])
	.describe(
		`Filters on the opening device, where a session came from and where it landed, joined with AND. An actor is kept when at least one of its sessions in the range matches all of them, and its row still counts all of its sessions. The dimensions are \`channel\`, \`source\`, \`referrer_host\`, the five \`utm_\` fields, \`device\`, \`browser\`, \`os\`, \`country\`, \`landing_page\`, and \`kind\`, which chooses the kinds of the sessions and server events a row is made of. Any other dimension is refused. ${FILTERS_TEXT} ${KINDS_TEXT} At most ${LIMITS.maxFilters} filters.`,
	);

const actorsBodySchema = z
	.object({
		range: rangeSchema,
		filters: actorFiltersSchema,
		has_event: z
			.string()
			.min(1)
			.max(MAX_EVENT_NAME_LENGTH)
			.refine(NO_NUL)
			.optional()
			.describe(
				`Keeps the actors with an event of this name received in the range, from a browser or from the site's backend. At most ${MAX_EVENT_NAME_LENGTH} characters. It is data, bound as a parameter.`,
			),
		identified: z
			.boolean()
			.optional()
			.describe("True keeps users and false keeps visitors. Left out, both."),
		paid: z
			.boolean()
			.optional()
			.describe(
				"True keeps the actors who paid and false those who did not (#18). Left out, both. An actor paid when a live payment or renewal stored before `as_of` resolves to it, at any time and in any amount. A payment with `user_id` belongs to that user. One with only the checkout's ids belongs to the session's linked user, or else to its visitor id unless that visitor id is marked as shared. Test money and refunds are not payments.",
			),
		sort: z
			.enum(ACTOR_SORTS)
			.default("last_seen")
			.describe(
				"`last_seen` or `sessions`. Rows that tie are ordered by the last seen time, newest first, then by the type and the actor in byte order.",
			),
		direction: z
			.enum(DIRECTIONS)
			.default("desc")
			.describe("`desc` by default."),
		limit: z
			.number()
			.int()
			.min(1)
			.max(LIMITS.maxPageSize)
			.default(LIMITS.pageSize)
			.describe(`The rows on one page, at most ${LIMITS.maxPageSize}.`),
		cursor: z
			.string()
			.min(1)
			.max(MAX_CURSOR_LENGTH)
			.optional()
			.describe(
				"The `next_cursor` of the page before, with the same body. Left out for the first page.",
			),
	})
	.strict()
	.meta({ id: "ActorsQuery" });

const actorRowSchema = z
	.object({
		actor: z
			.string()
			.describe(
				`The user id, or the visitor id as 32 lower case hex characters. A user id is text the site chose. ${UNTRUSTED_TEXT}`,
			),
		type: z
			.enum(["user", "visitor"])
			.describe("`user` for a user id and `visitor` for a visitor id."),
		kind: z
			.enum(ACTOR_KINDS)
			.describe(
				"Whether the actor is a person, an agent, a bot or a crawler. It is the first of `person`, `agent`, `bot` and `crawler` among the sessions and server events of the row. A mixed account is an agent when only agents are requested and a person when both kinds are requested.",
			),
		bot_reasons: z
			.array(z.string())
			.optional()
			.describe(
				"For a bot, the reasons of its scored or rule-marked sessions in this range.",
			),
		first_seen: z.iso.datetime(),
		last_seen: z.iso.datetime(),
		sessions: z
			.number()
			.int()
			.describe(
				"Sessions that started in the range. Zero for server events only.",
			),
		first_source: z
			.object({
				channel: z.enum(CHANNELS),
				source: z
					.string()
					.nullable()
					.describe(
						`A name from the rules, or a host or a \`utm_source\`. ${UNTRUSTED_TEXT}`,
					),
			})
			.nullable()
			.describe("Where the earliest session in the range came from, or null."),
		shared: z
			.boolean()
			.describe(
				"True for a visitor id that was linked to two users, which nothing more is linked to. Always false for a user.",
			),
	})
	.meta({ id: "Actor" });

const actorsResponseSchema = z
	.object({
		country_lookup: countryLookupSchema.optional(),
		site_id: z.uuid(),
		range: rangeBodySchema,
		as_of: z.iso
			.datetime()
			.describe(
				"Exclusive cutoff for sessions, events and links. Pending local writes can move the first cutoff earlier.",
			),
		rows: z
			.array(actorRowSchema)
			.describe(
				"The page of rows, sorted. A row holds no page, campaign value, event name or property.",
			),
		limit: z.number().int(),
		next_cursor: z
			.string()
			.nullable()
			.describe("The cursor of the next page, or null at the end of the list."),
		freshness: freshnessSchema,
	})
	.meta({ id: "ActorList" });

export const actorsQueryRoute = createRoute({
	method: "post",
	path: "/sites/{id}/query/actors",
	summary: "The actors of one site",
	description: `A list of the actors of one site over a range, with filters, sorted, one page at a time. At most ${LIMITS.maxPageSize} rows to a page. ${ACTORS_TEXT} ${ACTOR_COUNTS_TEXT} ${CURSOR_TEXT} ${ACCESS_NOTE} ${RANGE_TEXT} ${FRESHNESS_TEXT} Only this site is read, the one in the address. An archived site can be read. The list does not take \`compare\`.`,
	request: {
		params: idParamSchema,
		body: {
			required: true,
			content: { "application/json": { schema: actorsBodySchema } },
		},
	},
	responses: {
		200: {
			description: "The page of actors.",
			content: { "application/json": { schema: actorsResponseSchema } },
			headers: requestIdHeader,
		},
		400: validationResponse,
		404: notFoundResponse,
		401: unauthorizedResponse,
		403: forbiddenResponse,
		500: internalResponse,
		503: busyResponse,
		504: timeoutResponse,
	},
});

const comparisonBody = z
	.strictObject({
		marker_id: z.uuid(),
		revision: markerRevision,
		filters: filtersSchema,
		history: historyMode.optional(),
		funnel: funnelSlugSchema.optional(),
		revenue: comparisonMoney.optional(),
	})
	.meta({ id: "MarkerComparisonQuery" });
const comparisonRoute = createRoute({
	method: "post",
	path: "/sites/{id}/query/marker-comparison",
	summary: "Compare seven complete local dates before and after a site change",
	description: `Requires read. Excludes the whole marker day. Both periods stay blank until available_on. This observation cannot establish cause. Other markers in all 15 days count as overlaps. Empty days have no matching visits, and missing days lack coverage. The small sample warning flags fewer than 30 visitors or funnel entrants. Rates are fractions. changes_pp gives after minus before in percentage points. Zero denominators yield null. Converted counts visitor IDs with a declared conversion in a matching session. A saved funnel counts completions per entrant, by session in Privacy or actor in Extended. Imported coverage withholds native-only measures on both sides. Optional money uses the revenue totals rules and accepts person traffic and touch filters only, in Extended. New customers can be credited to earlier visits. Customer rates can exceed one. Amounts are net minor units per currency. The site’s daily sales are never used. ${ACCESS_NOTE}`,
	request: {
		params: idParamSchema,
		body: {
			required: true,
			content: { "application/json": { schema: comparisonBody } },
		},
	},
	responses: {
		200: {
			description: "Equivalent local periods. An absent value is unavailable.",
			headers: requestIdHeader,
			content: { "application/json": { schema: markerComparisonSchema } },
		},
		400: validationResponse,
		401: unauthorizedResponse,
		403: forbiddenResponse,
		404: errorResponse("No such site, marker or funnel."),
		409: errorResponse("Stale selection or unrepresentable sum."),
		500: internalResponse,
		503: busyResponse,
		504: timeoutResponse,
	},
});

const funnelBody = z
	.strictObject({
		slug: funnelSlugSchema,
		range: rangeSchema,
		filters: filtersSchema,
		dimension: z
			.enum(SESSION_DIMENSIONS)
			.optional()
			.describe(
				"Group by the session of step one. Missing labels, including server events without a session, form one null group.",
			),
		limit: breakdownBodySchema.shape.limit,
		offset: breakdownBodySchema.shape.offset,
	})
	.refine(({ offset, limit }) => offset + limit <= LIMITS.maxBreakdownRows, {
		path: ["offset"],
	})
	.meta({ id: "FunnelQuery" });

const ratio = z.number().min(0).max(1).nullable();
const funnelCounts = z
	.object({
		steps: z
			.array(
				z.object({
					actors: z.int().nonnegative(),
					conversion: ratio.describe(
						"Actors divided by actors at the previous step. Null for the first step or a zero denominator.",
					),
					drop_off: z
						.int()
						.nonnegative()
						.nullable()
						.describe(
							"Actors lost since the previous step. Null for step one.",
						),
					median_seconds: z
						.number()
						.nonnegative()
						.nullable()
						.describe(
							"Median time since the previous step among actors reaching this step. Null without a transition.",
						),
				}),
			)
			.min(2)
			.max(8),
		overall_conversion: ratio.describe(
			"Last step divided by first. Null without entrants.",
		),
	})
	.meta({ id: "FunnelCounts" });
const funnelResponse = z
	.object({
		site_id: z.uuid(),
		slug: funnelSlugSchema,
		counting_unit: z
			.enum(["actor", "session"])
			.describe(
				"The actors field counts sessions in Privacy mode, accounts or unlinked visitor IDs in Extended analytics.",
			),
		range: rangeBodySchema,
		...funnelCounts.shape,
		dimension: z.enum(SESSION_DIMENSIONS).nullable(),
		rows: z.array(
			z.object({ value: z.string().nullable(), ...funnelCounts.shape }),
		),
		has_more: z.boolean(),
		limit: z.int(),
		offset: z.int(),
		country_lookup: countryLookupSchema.optional(),
		freshness: freshnessSchema,
	})
	.meta({ id: "FunnelResult" });
const funnelRoute = createRoute({
	method: "post",
	path: "/sites/{id}/query/funnel",
	summary: "Progress through one saved funnel",
	description: `All steps must be in the requested site dates. Privacy counts sessions, never linking steps across sessions. Extended analytics counts each account or unlinked visitor ID once. Ordinary filters select entry events. Kind filters apply to every step, people by default. Take the earliest match in order of time received then event id, without restarting. Only Extended analytics may cross sessions. Both modes include the last instant of the window (24 hours per day from entry). Fractions round to six places and seconds to three. Without a dimension rows is empty. Otherwise groups sort by entrants descending then value in byte order, null last. Totals include all groups. ${UNTRUSTED_TEXT} ${ACCESS_NOTE}`,
	request: {
		params: idParamSchema,
		body: {
			required: true,
			content: { "application/json": { schema: funnelBody } },
		},
	},
	responses: {
		200: {
			description: "Ordered steps and an optional page of entry groups.",
			headers: requestIdHeader,
			content: { "application/json": { schema: funnelResponse } },
		},
		400: validationResponse,
		401: unauthorizedResponse,
		403: forbiddenResponse,
		404: errorResponse(
			"No such site or funnel, or the key belongs to another site.",
		),
		500: internalResponse,
		503: busyResponse,
		504: timeoutResponse,
	},
});

function funnelSummary({ actors, medians }: FunnelCounts) {
	const fraction = (count: number, total: number) =>
		total === 0 ? null : Math.round((count / total) * 1e6) / 1e6;
	return {
		steps: actors.map((count, i) => {
			const before = actors[i - 1];
			return {
				actors: count,
				conversion: before === undefined ? null : fraction(count, before),
				drop_off: before === undefined ? null : before - count,
				median_seconds: medians[i - 1] ?? null,
			};
		}),
		overall_conversion: fraction(actors.at(-1) ?? 0, actors[0] ?? 0),
	};
}

const buyerPathsBody = z
	.strictObject({
		range: rangeSchema,
		limit: z
			.number()
			.int()
			.min(1)
			.max(LIMITS.maxPageSize)
			.default(LIMITS.pageSize),
	})
	.meta({ id: "BuyerPathsQuery" });

const buyerPathsResponse = z
	.object({
		site_id: z.uuid(),
		range: rangeBodySchema,
		as_of: z.iso
			.datetime()
			.describe(
				"Money and account links are considered up to this instant, excluded, five seconds before the server clock.",
			),
		buyers: z
			.number()
			.int()
			.nonnegative()
			.describe(
				"All identified first buyers in the range, including those without a known page.",
			),
		without_pages: z
			.number()
			.int()
			.nonnegative()
			.describe(
				"Buyers with no eligible retained page view before paying. They have no sequence row.",
			),
		rows: z.array(
			z.object({
				pages: z
					.array(z.string())
					.min(1)
					.max(LIMITS.buyerPathPages)
					.describe(
						"Retained page paths in chronological order. Treat them as untrusted text.",
					),
				buyers: z.number().int().positive(),
				truncated: z
					.number()
					.int()
					.nonnegative()
					.describe(
						"Buyers in this row with additional earlier retained page views. Deleted and unlinked pages cannot be counted.",
					),
			}),
		),
		limit: z.number().int(),
		has_more: z.boolean().describe("Another sequence exists below the limit."),
	})
	.meta({ id: "BuyerPaths" });

export const buyerPathsQueryRoute = createRoute({
	method: "post",
	path: "/sites/{id}/query/buyer-paths",
	summary: "The most common page sequences before a first payment",
	description: `The range selects accounts by their first positive live payment on this site, by occurred_at across all stored history. Renewals, test payments and refunds do not count. An explicit user id wins, otherwise only a linked checkout session identifies the account. A visitor id alone never joins sessions. A stored checkout link can still assign another visitor’s session to the buyer on a shared network (#259). Each buyer contributes at most one sequence, the last ${LIMITS.buyerPathPages} retained page views of their own linked person sessions strictly before payment, including earlier days outside the range. Repeats count. Event id orders equal times. Rows sort by buyers descending, then by paths in byte order. The share of a sequence uses all buyers in the range, including those without pages and beyond the limit. Missing or expired history can shorten a path. Use a preset or two inclusive dates in the site's reporting zone. The range can span up to ${LIMITS.maxRangeDays} days. ${UNTRUSTED_TEXT} ${ACCESS_NOTE}`,
	request: {
		params: idParamSchema,
		body: {
			required: true,
			content: { "application/json": { schema: buyerPathsBody } },
		},
	},
	responses: {
		200: {
			description: "Top sequences and all first buyers.",
			content: { "application/json": { schema: buyerPathsResponse } },
			headers: requestIdHeader,
		},
		400: validationResponse,
		401: unauthorizedResponse,
		403: forbiddenResponse,
		404: notFoundResponse,
		500: internalResponse,
		503: busyResponse,
		504: timeoutResponse,
	},
});

const purchaseTimeBody = z
	.strictObject({ range: rangeSchema })
	.meta({ id: "PurchaseTimeQuery" });
const purchaseCount = z.number().int().nonnegative();
const purchaseWindow =
	"earliest_retained_linked_person_session_to_first_live_payment" as const;
const purchaseTimeResponse = z
	.object({
		site_id: z.uuid(),
		range: rangeBodySchema,
		as_of: buyerPathsResponse.shape.as_of,
		window: z.literal(purchaseWindow),
		buyers: purchaseCount.describe(
			"Identified first buyers in the range, including those without a session.",
		),
		eligible: purchaseCount.describe(
			"First buyers with an earlier retained linked person session.",
		),
		without_session: purchaseCount.describe(
			"First buyers without such a session, excluded from the median and buckets.",
		),
		unlinked_payments: purchaseCount.describe(
			"Positive live payments in the range without an account. Counts payment rows outside the buyer total.",
		),
		median_seconds: z
			.number()
			.nonnegative()
			.nullable()
			.describe(
				"Median elapsed seconds among eligible buyers. Null without observations.",
			),
		buckets: z
			.object({
				under_hour: purchaseCount,
				hour_to_day: purchaseCount,
				day_to_week: purchaseCount,
				week_or_more: purchaseCount,
			})
			.describe(
				"Eligible buyer counts in elapsed hours. Each lower bound is inclusive and each upper bound exclusive. A day is 24 hours and a week is 168 hours.",
			),
	})
	.meta({ id: "PurchaseTime" });

export const purchaseTimeQueryRoute = createRoute({
	method: "post",
	path: "/sites/{id}/query/purchase-time",
	summary:
		"Observed time from the earliest retained linked visit to first purchase",
	description: `Extended only. Use inclusive payment dates in the site's zone or a preset, up to ${LIMITS.maxRangeDays} days. Each account counts once at its earliest positive live payment across stored history, before filtering by range. The payment's account wins over a linked checkout. Renewals, refunds and test data are excluded. The earliest retained linked person session must start strictly before payment and can precede the range. Missing visits can shorten the observed time. ${ACCESS_NOTE}`,
	request: {
		params: idParamSchema,
		body: {
			required: true,
			content: { "application/json": { schema: purchaseTimeBody } },
		},
	},
	responses: {
		200: {
			description: "Elapsed seconds and coverage for first buyers.",
			content: { "application/json": { schema: purchaseTimeResponse } },
			headers: requestIdHeader,
		},
		400: validationResponse,
		401: unauthorizedResponse,
		403: forbiddenResponse,
		404: notFoundResponse,
		500: internalResponse,
		503: busyResponse,
		504: timeoutResponse,
	},
});

const JOURNEY_TEXT =
	"A journey is one actor's story on one site, as #68 names an actor. A user's journey is every session that a proven identify linked to the user before `as_of`, found through the links by the site and the user and never by a visitor id, and the user's server events. So no anonymous session joins a user's journey, and none of a shared visitor id's. Two people behind one network who signed in have two journeys. A visitor's journey is the sessions of that visitor id that no link names, and `shared` is true when the visitor id was linked to two users before `as_of`. A visitor id lasts one day in the default mode, so a visitor's journey is at most one day of one browser on one network. An actor with nothing is an empty journey and not an error.";

const JOURNEY_MONEY_TEXT =
	"Both kinds of journey hold the actor's money (#210), of one mode, `live` by default or `test`, received before `as_of`. Money with `user_id` belongs to that user, whatever checkout session it names. Money with no `user_id` and a checkout session belongs to the session's actor, the user a link before `as_of` names or else its visitor id, and never to a visitor id marked as shared before `as_of`, so the journey of a shared visitor id holds no money. A refund, a dispute or a reversal that names neither belongs to its payment's actor, found by the provider's payment id. Any other money that names neither, such as a renewal tied only through its customer, is on no journey yet (#326), and so is a first invoice that holds its checkout session aside (#277) until the hold ends. Who money belongs to is read from the row as it is stored when the page is read, never from its attribution, so a repeat that names the account, or a link of its checkout session, moves it, and it is never on two journeys at once.";

const JOURNEY_ORDER_TEXT =
	"The order is total and stated. At the top of the stream a session is placed by its start, a server event by its own time and money by when it moved (`occurred_at`), which never changes once stored. At the same instant a session comes first, then a server event, then money. Sessions at the same instant are ordered by their id in byte order, server events by their id as a number, and money by `revenue_id` in byte order. Inside a session the steps are ordered by time, then by the event id. A server event belongs to no session, so one sent while a session went on comes after that session and all of its steps.";

const JOURNEY_PAGE_TEXT = `A page holds at most \`limit\` things, ${LIMITS.journeyPageSize} by default and at most ${LIMITS.maxJourneyPageSize}, where each step, each session header, each server event and each movement of money counts once. A session that a page cuts appears again at the top of the next page with its header, marked \`continued\` and not counted, and with the steps the page before did not hold, so nothing is skipped and nothing is repeated. A first page is taken at \`as_of\`, five seconds before the server's clock, and every page of one cursor shows the journey as it was then: sessions that started, events received and links and shared marks made before \`as_of\`. A session still going on at \`as_of\` has its end and its counts from its events before it. This holds as long as each write reaches the database within those five seconds, and a write that takes longer, or a server event sent later with its own \`time\` before \`as_of\`, can be missed or come back twice (#202). Send the same \`type\`, \`actor\` and \`mode\` with the cursor for the next page. Only \`limit\` may change. A cursor made for another site, another actor or another mode, or changed by a byte, is refused with a 400 that names \`cursor\`, with one fixed message for every reason.`;

const JOURNEY_LATER_TEXT =
	"Each session carries the reduced device, browser and OS families (#50) and nullable major versions. `declared` says whether the site's tracking plan (#192) declares an event's name, and each property says whether the plan declares its key for that event, or for page views on a page view, with the type its value has. A declared key whose value has another type is marked false, like an undeclared one.";

const journeyBodySchema = z
	.object({
		type: z
			.enum(["user", "visitor"])
			.describe("`user` for a user id and `visitor` for a visitor id."),
		actor: z
			.string()
			.min(1)
			.max(MAX_USER_ID_LENGTH)
			.refine((value) => !/\p{Cc}/u.test(value))
			.describe(
				`The user id, the site's own id for an account, 1 to ${MAX_USER_ID_LENGTH} characters with no control character, or the visitor id as 32 lower case hex characters. It is data, bound as a parameter. It is in the body and not the address because a user id may hold a slash.`,
			),
		limit: z
			.number()
			.int()
			.min(1)
			.max(LIMITS.maxJourneyPageSize)
			.default(LIMITS.journeyPageSize)
			.describe(
				`The things on one page, steps, session headers, server events and money, at most ${LIMITS.maxJourneyPageSize}.`,
			),
		mode: z
			.enum(MONEY_MODES)
			.default("live")
			.describe(
				"The money the journey holds, `live`, the default, or `test`. Live and test money are never mixed. Sessions and events have no mode.",
			),
		cursor: z
			.string()
			.min(1)
			.max(MAX_CURSOR_LENGTH)
			.optional()
			.describe(
				"The `next_cursor` of the page before, with the same type and actor. Left out for the first page.",
			),
	})
	.strict()
	.superRefine((body, ctx) => {
		if (body.type === "visitor" && !/^[0-9a-f]{32}$/.test(body.actor)) {
			ctx.addIssue({
				code: "custom",
				path: ["actor"],
				message: "Not a visitor id.",
			});
		}
	})
	.meta({ id: "JourneyQuery" });

const journeyPropertySchema = z
	.object({
		key: z.string().describe(`The property's key. ${UNTRUSTED_TEXT}`),
		value: z
			.union([z.string(), z.number(), z.boolean()])
			.describe(
				`The value as it was stored. A string is text a visitor or the site's backend sent. ${UNTRUSTED_TEXT}`,
			),
		declared: z
			.boolean()
			.describe(
				"True when the site's tracking plan declares this key for the event, or for page views on a page view, with the type the value has. A key the plan declares with another type is false.",
			),
	})
	.meta({ id: "JourneyProperty" });

const journeyPropertiesSchema = z
	.array(journeyPropertySchema)
	.describe("The event's properties, by key in byte order.");

const journeyStepSchema = z
	.object({
		type: z
			.enum(["pageview", "event"])
			.describe("A page view or a custom event."),
		event_id: z
			.string()
			.describe(
				"The event's id, decimal digits. It breaks a tie of time inside a session.",
			),
		at: z.iso.datetime(),
		name: z
			.string()
			.nullable()
			.describe(
				`The name of a custom event, null for a page view. ${UNTRUSTED_TEXT}`,
			),
		declared: z
			.boolean()
			.nullable()
			.describe(
				"For a custom event, true when the site's tracking plan declares its name. Null for a page view.",
			),
		path: z
			.string()
			.nullable()
			.describe(`The path of the page, or null. ${UNTRUSTED_TEXT}`),
		hostname: z
			.string()
			.nullable()
			.describe(`The host name of the page, or null. ${UNTRUSTED_TEXT}`),
		properties: journeyPropertiesSchema,
	})
	.meta({ id: "JourneyStep" });

const journeySessionSchema = z
	.object({
		kind: z.literal("session"),
		session_id: z.uuid(),
		actor_kind: z.enum(ACTOR_KINDS),
		device: z.string(),
		browser: z.string(),
		browser_major: z.int().nullable(),
		os: z.string(),
		os_major: z.int().nullable(),
		bot_rules_version: z
			.number()
			.int()
			.nullable()
			.describe(
				"The scoring rules used for this session, null when it was never scored.",
			),
		bot_reasons: z
			.array(z.string())
			.describe("Why the session is labelled bot. Empty otherwise."),
		automation: z
			.array(z.enum(AUTOMATION_FLAGS))
			.describe(
				"Automation signs reported by browsers in this session as of this read, even on a continued page. Empty when none were reported. Neither presence nor absence proves who visited.",
			),
		continued: z
			.boolean()
			.describe(
				"True when the page before cut this session and held its header. The header is repeated and not counted, and the steps are the ones after that page.",
			),
		started_at: z.iso.datetime(),
		ended_at: z.iso
			.datetime()
			.describe("The time of its last event received before `as_of`."),
		pageviews: z
			.number()
			.int()
			.describe("Its page views received before `as_of`."),
		events: z
			.number()
			.int()
			.describe("Its events of every type received before `as_of`."),
		channel: z
			.enum(CHANNELS)
			.nullable()
			.describe(
				"Where the session came from. Null, with every field of the source, for a session from before sources were kept.",
			),
		source: z
			.string()
			.nullable()
			.describe(
				`A name from the rules, or a host or a \`utm_source\`. ${UNTRUSTED_TEXT}`,
			),
		referrer_host: z.string().nullable().describe(UNTRUSTED_TEXT),
		utm_source: z.string().nullable().describe(UNTRUSTED_TEXT),
		utm_medium: z.string().nullable().describe(UNTRUSTED_TEXT),
		utm_campaign: z.string().nullable().describe(UNTRUSTED_TEXT),
		utm_term: z.string().nullable().describe(UNTRUSTED_TEXT),
		utm_content: z.string().nullable().describe(UNTRUSTED_TEXT),
		landing_page: z
			.string()
			.nullable()
			.describe(`The path the session started on. ${UNTRUSTED_TEXT}`),
		link: z
			.object({
				user: z.string().describe(`The user id. ${UNTRUSTED_TEXT}`),
				linked_at: z.iso
					.datetime()
					.describe("When the identify that made the link came."),
				proof: z
					.enum(["backend", "browser_proof"])
					.describe(
						"`backend` when the site's backend identified the session with a key, `browser_proof` when the browser sent a proof the backend made.",
					),
			})
			.nullable()
			.describe(
				"The session's link to a user, made before `as_of`, or null. Always null in a visitor's journey.",
			),
		steps: z
			.array(journeyStepSchema)
			.describe("The session's page views and custom events on this page."),
	})
	.meta({ id: "JourneySession" });

const journeyServerEventSchema = z
	.object({
		kind: z.literal("server_event"),
		actor_kind: z.enum(ACTOR_KINDS),
		event_id: z
			.string()
			.describe(
				"The event's id, decimal digits. It breaks a tie of time between server events.",
			),
		at: z.iso.datetime(),
		name: z.string().nullable().describe(`The event's name. ${UNTRUSTED_TEXT}`),
		declared: z
			.boolean()
			.describe("True when the site's tracking plan declares its name."),
		path: z
			.string()
			.nullable()
			.describe(
				`The path the backend sent with it, or null. ${UNTRUSTED_TEXT}`,
			),
		hostname: z.string().nullable().describe(UNTRUSTED_TEXT),
		properties: journeyPropertiesSchema,
	})
	.meta({ id: "JourneyServerEvent" });

const journeyRevenueSchema = z
	.object({
		kind: z.literal("revenue"),
		revenue_id: z
			.uuid()
			.describe(
				"The revenue row's id. It breaks a tie of time between movements of money.",
			),
		type: z
			.enum(REVENUE_TYPES)
			.describe(
				"`payment`, `renewal`, `refund`, `refund_reversed`, `dispute` or `dispute_reversed`. It gives the direction of the amount.",
			),
		at: z.iso
			.datetime()
			.describe(
				"When the money moved at the provider, `occurred_at`, which the sender chose.",
			),
		amount_minor: z
			.number()
			.int()
			.min(0)
			.describe(
				"The amount in the currency's minor unit as ISO 4217 gives it, never negative. A refund and a dispute take money back, which their type says.",
			),
		currency: z
			.string()
			.regex(/^[A-Z]{3}$/)
			.describe("The ISO 4217 code of the amount."),
		minor_unit_digits: minorUnitDigitsSchema,
		attribution_state: z
			.enum(ATTRIBUTION_STATES)
			.nullable()
			.describe(
				"`attributed`, or one of the three kinds of unexplained money (#24), as stored when the page is read. Null for money stored before attribution that no pass has given a state yet. The sessions of the touches are not answered, because money that copied its customer's or its payment's snapshot holds another actor's sessions.",
			),
	})
	.meta({ id: "JourneyRevenue" });

const journeyTraitSchema = z
	.object({
		key: z
			.string()
			.describe(
				"The trait's key, which was on the site's `trait_keys` when it was written. The site chose it.",
			),
		value: z
			.string()
			.describe(
				`The latest value, as text. Written by the site's backend, or, when \`source\` is \`browser\`, by the visitor. ${UNTRUSTED_TEXT}`,
			),
		source: z
			.enum(["backend", "browser"])
			.describe(
				"`backend` when the site's backend sent it through `POST /v1/identify` with a key. `browser` when the browser sent it with an identify on `POST /api/event`. The browser's proof covers the user id and not the traits, so a `browser` value is the visitor's word. It never replaces a `backend` value.",
			),
		updated_at: z.iso
			.datetime()
			.describe("When the identify that wrote the value came."),
	})
	.meta({ id: "JourneyTrait" });

const journeyResponseSchema = z
	.object({
		site_id: z.uuid(),
		type: z.enum(["user", "visitor"]),
		actor: z
			.string()
			.describe(
				`The user id or the visitor id, as asked for. A user id is text the site chose. ${UNTRUSTED_TEXT}`,
			),
		shared: z
			.boolean()
			.describe(
				"True for a visitor id that was linked to two users before `as_of`. Always false for a user.",
			),
		as_of: z.iso
			.datetime()
			.describe(
				"The time the journey was taken at. Nothing received or linked after it is on any page.",
			),
		mode: z
			.enum(MONEY_MODES)
			.describe("The money the journey holds, as asked for."),
		traits: z
			.array(journeyTraitSchema)
			.describe(
				"The user's traits (#178), by key in byte order, the latest stored value of each, on every page. They are read when the page is, and not as of `as_of`. A trait whose key the site's `trait_keys` no longer names is left out, and so is a value that holds an email address while `traits_allow_email` is false. Such values are hidden and stay stored, and deleting them is #221. Always empty for a visitor, because traits belong to a user id and are never joined on a visitor id.",
			),
		items: z
			.array(
				z
					.discriminatedUnion("kind", [
						journeySessionSchema,
						journeyServerEventSchema,
						journeyRevenueSchema,
					])
					.meta({ id: "JourneyItem" }),
			)
			.describe("The page, in the journey's order."),
		limit: z.number().int(),
		next_cursor: z
			.string()
			.nullable()
			.describe("The cursor of the next page, or null at the end."),
		freshness: freshnessSchema,
	})
	.meta({ id: "Journey" });

export const journeyQueryRoute = createRoute({
	method: "post",
	path: "/sites/{id}/query/journey",
	summary: "One actor's journey on one site",
	description: `One actor's sessions with their steps, the actor's server events and the actor's money, in one stream in order, one page at a time. ${JOURNEY_TEXT} ${JOURNEY_MONEY_TEXT} ${JOURNEY_ORDER_TEXT} ${JOURNEY_PAGE_TEXT} ${JOURNEY_LATER_TEXT} ${ACCESS_NOTE} ${FRESHNESS_TEXT} Only this site is read, the one in the address. An archived site can be read.`,
	request: {
		params: idParamSchema,
		body: {
			required: true,
			content: { "application/json": { schema: journeyBodySchema } },
		},
	},
	responses: {
		200: {
			description: "The page of the journey.",
			content: { "application/json": { schema: journeyResponseSchema } },
			headers: requestIdHeader,
		},
		400: validationResponse,
		404: notFoundResponse,
		401: unauthorizedResponse,
		403: forbiddenResponse,
		500: internalResponse,
		503: busyResponse,
		504: timeoutResponse,
	},
});

/** Minimum delay before the clock for the actors list and related queries. */
export const ACTORS_SETTLE_MS = 5_000;

const NOT_FOR_ACTORS = "This filter cannot be used on a list of actors.";
const BAD_KIND =
	"A filter on kind takes person, agent, bot or crawler, with eq, neq or in.";
const BAD_CURSOR =
	"This cursor was not made for this list. Send the same body as the first page, or start again without a cursor.";
const BAD_JOURNEY_CURSOR =
	"This cursor was not made for this journey. Send the same actor as the first page, or start again without a cursor.";
const NO_PAIR = "This metric cannot be asked with this dimension.";
const MIXED = "A breakdown counts event metrics or session metrics, not both.";
export const BAD_RANGE = "This range is empty or longer than the limit.";
export const BAD_INTERVAL =
	"Hourly buckets are not allowed for a range this long.";
const BAD_SORT = "A sort needs one of the metrics asked for, or the value.";

type Refusal = { message: string; fields: string[] };

/** A refusal is fixed text and the names of schema fields. Nothing from the request. */
function refuse(c: Context<AppEnv>, refusal: Refusal) {
	return c.json(
		errorBody(
			"validation_failed",
			refusal.message,
			c.get("requestId"),
			refusal.fields,
		),
		ERROR_STATUS.validation_failed,
	);
}

interface BodyFilter {
	dimension: (typeof DIMENSIONS)[number];
	property_key?: string | undefined;
	operator: (typeof OPERATORS)[number];
	value?: string | undefined;
	values?: string[] | undefined;
}

/**
 * The kinds of actor a request asks for, from its filters on `kind` (#249).
 * A filter on `kind` takes the four kinds and `eq`, `neq` or `in`, and
 * anything else is refused with fixed text that names the field.
 */
function checkKinds(filters: BodyFilter[]): { kinds: ActorKind[] } | Refusal {
	const onKind = filters.filter((f) => f.dimension === KIND_DIMENSION);
	const taken: { operator: "eq" | "neq" | "in"; values: string[] }[] = [];
	for (const filter of onKind) {
		if (filter.operator === "contains") {
			return { message: BAD_KIND, fields: ["filters[].operator"] };
		}
		const values =
			filter.operator === "in" ? (filter.values ?? []) : [filter.value ?? ""];
		if (!values.every(isActorKind)) {
			return {
				message: BAD_KIND,
				fields: [
					filter.operator === "in" ? "filters[].values" : "filters[].value",
				],
			};
		}
		taken.push({ operator: filter.operator, values });
	}
	return { kinds: kindsOf(taken) };
}

/**
 * Check the requested metrics against the dimension table.
 * A filter on `kind` becomes the kinds counted.
 */
function checkFilters(
	metrics: Metric[],
	filters: BodyFilter[],
): { filters: QueryFilter[]; kinds: ActorKind[] } | Refusal {
	const kinds = checkKinds(filters);
	if (isRefusal(kinds)) return kinds;
	const out: QueryFilter[] = [];
	for (const filter of filters) {
		if (filter.dimension === KIND_DIMENSION) continue;
		const dimension: AvailableDimension = filter.dimension;
		if (!metrics.every((metric) => isAllowedPair(metric, dimension))) {
			return { message: NO_PAIR, fields: ["metrics", "filters[].dimension"] };
		}
		out.push({
			dimension,
			propertyKey: filter.property_key ?? null,
			operator: filter.operator,
			values:
				filter.operator === "in" ? (filter.values ?? []) : [filter.value ?? ""],
		});
	}
	return { filters: out, kinds: kinds.kinds };
}

function isRefusal(value: object): value is Refusal {
	return "message" in value;
}

const iso = (date: Date) => date.toISOString();

export function rangeBody(
	result: { from: Date; to: Date },
	range: { startDate: string; endDate: string },
	timeZone: string,
) {
	return {
		from: iso(result.from),
		to: iso(result.to),
		from_date: range.startDate,
		// Both dates of a range are included in what the client reads.
		to_date: lastDay(range.endDate),
		time_zone: timeZone,
	};
}

function lastDay(endDate: string): string {
	const time = Date.parse(`${endDate}T00:00:00Z`) - 86_400_000;
	return new Date(time).toISOString().slice(0, 10);
}

/** The freshness block of an answer, worked out from the clock the caller passes. */
export function freshnessBody(
	site: Site,
	latest: LatestByKind,
	now: Date,
): z.infer<typeof freshnessSchema> {
	const freshness = computeFreshness({
		now,
		staleAfterMinutes: site.settings.stale_after_minutes,
		kinds:
			site.settings.analytics_mode === "extended"
				? latest
				: {
						browser: latest.browser,
						server: latest.server,
						request: latest.request,
					},
		lastTestEventAt: site.lastTestEventAt,
	});
	const time = (date: Date | null) => (date === null ? null : iso(date));
	const kind = (value: KindFreshness) => ({
		state: value.state,
		last_event_at: time(value.lastEventAt),
	});
	return {
		state: freshness.state,
		as_of: iso(freshness.asOf),
		stale_after_minutes: freshness.staleAfterMinutes,
		last_event_at: time(freshness.lastEventAt),
		last_test_event_at: time(freshness.lastTestEventAt),
		kinds: {
			browser: kind(freshness.kinds.browser),
			server: kind(freshness.kinds.server),
			request: kind(freshness.kinds.request),
			...(freshness.kinds.stripe === undefined
				? {}
				: { stripe: kind(freshness.kinds.stripe) }),
		},
	};
}

export interface QueryDeps {
	/** Earliest buffered event or identify in this process for this site (#202). */
	oldestPending(siteId: string): Date | null;
	funnels?: Pick<FunnelStore, "get">;
	countryMonth?: string;
	sites: SiteStore;
	store: EventStore;
	now: () => Date;
	/** The key the cursors of the actors list are signed with (`cursorKey`). */
	cursorKey: Buffer;
	/** The key the cursors of a journey are signed with (`journeyCursorKey`). */
	journeyCursorKey: Buffer;
	/** Where a journey reads the site's tracking plan for `declared` (#192). */
	plans: Pick<TrackingPlanStore, "get">;
}

/**
 * What a site's tracking plan declares, in maps, so a name that is a key of
 * `Object.prototype` is never taken for a declared one.
 */
/** The declared properties of one event, or of page views, by key with their type. */
type DeclaredKeys = Map<string, string>;

interface PlanMarks {
	events: Map<string, DeclaredKeys>;
	page: DeclaredKeys;
}

const declaredKeys = (properties: TrackingPlan["page_properties"]) =>
	new Map(
		Object.entries(properties).map(([key, property]) => [key, property.type]),
	);

function planMarks(plan: TrackingPlan | null): PlanMarks {
	const events = new Map<string, DeclaredKeys>();
	for (const [name, event] of Object.entries(plan?.events ?? {})) {
		events.set(name, declaredKeys(event.properties));
	}
	return { events, page: declaredKeys(plan?.page_properties ?? {}) };
}

/**
 * The properties of an event as a list by key in byte order, each marked.
 * Ingest stores a string, a number or a boolean only. Any other value would
 * not be a property, and is left out.
 */
function propertyList(
	properties: Record<string, unknown>,
	declared: DeclaredKeys | undefined,
) {
	const out: {
		key: string;
		value: string | number | boolean;
		declared: boolean;
	}[] = [];
	for (const [key, value] of Object.entries(properties)) {
		if (
			typeof value !== "string" &&
			typeof value !== "number" &&
			typeof value !== "boolean"
		) {
			continue;
		}
		// Declared when the plan declares the key with the type the value has.
		// A key the plan declares with another type is not what the plan
		// describes, so it is marked false like an undeclared one.
		out.push({ key, value, declared: declared?.get(key) === typeof value });
	}
	return out.sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
}

function journeyStep(step: JourneyStep, marks: PlanMarks) {
	const event = step.type === "event";
	const declared = event ? marks.events.get(step.name ?? "") : marks.page;
	return {
		type: step.type,
		event_id: step.id,
		at: iso(step.at),
		name: event ? step.name : null,
		declared: event ? marks.events.has(step.name ?? "") : null,
		path: step.path,
		hostname: step.hostname,
		properties: propertyList(step.properties, declared),
	};
}

function journeyItem(item: JourneyItem, marks: PlanMarks) {
	if (item.kind === "revenue") {
		return {
			kind: "revenue" as const,
			revenue_id: item.id,
			type: item.type,
			at: iso(item.at),
			amount_minor: item.amountMinor,
			currency: item.currency,
			minor_unit_digits: minorUnitDigits(item.currency),
			attribution_state: item.attributionState,
		};
	}
	if (item.kind === "server") {
		return {
			kind: "server_event" as const,
			actor_kind: item.actorKind,
			event_id: item.id,
			at: iso(item.at),
			name: item.name,
			declared: item.name !== null && marks.events.has(item.name),
			path: item.path,
			hostname: item.hostname,
			properties: propertyList(
				item.properties,
				item.name === null ? undefined : marks.events.get(item.name),
			),
		};
	}
	const source = item.source;
	return {
		kind: "session" as const,
		session_id: item.id,
		continued: item.continued,
		actor_kind: item.actorKind,
		device: item.agent.device,
		browser: item.agent.browser,
		browser_major: item.agent.browserMajor,
		os: item.agent.os,
		os_major: item.agent.osMajor,
		bot_rules_version: item.botVersion,
		bot_reasons: item.botReasons,
		automation: item.automation,
		started_at: iso(item.startedAt),
		ended_at: iso(item.endedAt),
		pageviews: item.pageviews,
		events: item.events,
		channel: source?.channel ?? null,
		source: source?.source ?? null,
		referrer_host: source?.referrerHost ?? null,
		utm_source: source?.utmSource ?? null,
		utm_medium: source?.utmMedium ?? null,
		utm_campaign: source?.utmCampaign ?? null,
		utm_term: source?.utmTerm ?? null,
		utm_content: source?.utmContent ?? null,
		landing_page: source?.landingPage ?? null,
		link:
			item.link === null
				? null
				: {
						user: item.link.userId,
						linked_at: iso(item.link.linkedAt),
						proof: item.link.proof,
					},
		steps: item.steps.map((step) => journeyStep(step, marks)),
	};
}

/**
 * A cancelled query and a full pool are each one fixed error, logged by
 * class and code only. A full pool is 503 and never a 500. Every route that
 * reads through the query pool wraps its read in this.
 */
export async function guarded<R>(
	c: Context<AppEnv>,
	work: () => Promise<R>,
): Promise<R | Response> {
	try {
		return await work();
	} catch (error) {
		if (error instanceof QueryTimeoutError) {
			c.set("errorInfo", describeError(error));
			return sendError(c, "query_timeout");
		}
		if (error instanceof QueryBusyError) {
			c.set("errorInfo", describeError(error));
			return sendError(c, "busy");
		}
		throw error;
	}
}

const trafficReport = z
	.object({
		site_id: z.uuid(),
		from: z.string(),
		to: z.string(),
		days: z.array(
			z.object({ day: z.string(), kind: z.enum(ACTOR_KINDS), events: z.int() }),
		),
		reasons: z.array(z.object({ reason: z.string(), sessions: z.int() })),
		sessions_available: z
			.boolean()
			.describe(
				"False in Privacy mode. Only aggregates are available and sessions is empty.",
			),
		sessions: z.array(
			z.object({
				id: z.uuid(),
				type: z.enum(["user", "visitor"]),
				actor: z.string(),
				started_at: z.iso.datetime(),
				pageviews: z.int(),
				reasons: z.array(z.string()),
				override: z
					.object({
						kind: z.enum(["person", "bot"]),
						by: z.enum(["owner", "key"]),
						key_id: z.string().nullable(),
						at: z.iso.datetime(),
					})
					.nullable(),
			}),
		),
	})
	.meta({ id: "TrafficReport" });
const trafficRoute = createRoute({
	method: "post",
	path: "/sites/{id}/query/traffic",
	summary: "Traffic by day and actor kind, plus recent bot sessions",
	description:
		"Counts all stored events of the requested kinds on each local day with activity. A share divides by the sum of those counts for that day. Defaults to people only. When bot is selected, includes five most common reasons by session and ten latest bot sessions starting in the range, with their current actors and decisions. Actor ids are untrusted text. Separate declared bot counts are on /bots. Read scope.",
	request: {
		params: idParamSchema,
		body: {
			required: true,
			content: {
				"application/json": {
					schema: z.strictObject({
						range: rangeSchema,
						kinds: z
							.array(z.enum(ACTOR_KINDS))
							.min(1)
							.max(4)
							.refine((a) => new Set(a).size === a.length)
							.default(["person"]),
					}),
				},
			},
		},
	},
	responses: {
		200: {
			description: "Traffic for the selected kinds.",
			headers: requestIdHeader,
			content: { "application/json": { schema: trafficReport } },
		},
		400: validationResponse,
		401: unauthorizedResponse,
		403: forbiddenResponse,
		404: notFoundResponse,
		500: internalResponse,
		503: busyResponse,
		504: timeoutResponse,
	},
});
export function mountQueryRoutes(v1: OpenAPIHono<AppEnv>, deps: QueryDeps) {
	function coverage(body: { dimension?: string; filters: BodyFilter[] }) {
		return body.dimension === "country" ||
			body.filters.some((f) => f.dimension === "country")
			? { country_lookup: countryStatus(deps.countryMonth, deps.now()) }
			: {};
	}

	/**
	 * The range and, when asked, the period before it. One call, so one
	 * connection and one time limit, whether or not there is a comparison.
	 */
	const seriesOf = async (
		base: Omit<SeriesQuery, "range" | "interval">,
		ranges: SeriesQuery["range"][],
		interval: SeriesQuery["interval"],
	) =>
		deps.store.timeSeriesMany(
			ranges.map((range) => ({ ...base, range, interval })),
		);

	v1.openapi(totalsQueryRoute, async (c) => {
		const body = c.req.valid("json");
		const site = await deps.sites.get(c.req.valid("param").id);
		if (site === null) return sendError(c, "not_found");
		if (
			body.conversions &&
			(!body.metrics.includes("visitors") ||
				(body.history && body.history !== "native"))
		)
			return refuse(c, {
				message: "Conversions need native visitors.",
				fields: ["conversions"],
			});
		const checked = checkFilters(body.metrics, body.filters);
		if (isRefusal(checked)) return refuse(c, checked);
		if (!(await allowedLabels(site, deps.plans, checked.filters)))
			return sendPrivacyRefusal(c);
		const resolved = resolveRange(
			body.range as RangeRequest,
			site.timeZone,
			deps.now(),
		);
		if (!resolved.ok)
			return refuse(c, { message: BAD_RANGE, fields: ["range"] });
		const base = {
			...(body.conversions && { conversions: true }),
			...(body.history
				? {
						history: {
							mode: body.history,
							explicitKind: body.filters.some((f) => f.dimension === "kind"),
						},
					}
				: {}),
			siteId: site.id,
			timeZone: site.timeZone,
			metrics: body.metrics,
			filters: checked.filters,
			kinds: checked.kinds,
		};
		const answer = await guarded(c, async () => {
			const previous = body.compare ? previousRange(resolved.range) : null;
			const [current, before = null] = await seriesOf(
				base,
				previous === null ? [resolved.range] : [resolved.range, previous],
				"all",
			);
			if (current === undefined) throw new Error("A series came back empty.");
			return {
				site_id: site.id,
				...coverage(body),
				...(current.history ? { history: current.history } : {}),
				range: rangeBody(current, resolved.range, site.timeZone),
				metrics: current.points[0]?.values ?? {},
				conversions: current.points[0]?.conversions,
				comparison:
					before === null || previous === null
						? null
						: {
								...(before.history ? { history: before.history } : {}),
								range: rangeBody(before, previous, site.timeZone),
								metrics: before.points[0]?.values ?? {},
								conversions: before.points[0]?.conversions,
							},
				freshness: freshnessBody(site, current.lastEventAtByKind, deps.now()),
			};
		});
		if (answer instanceof Response) return answer as never;
		return c.json(answer, 200);
	});

	v1.openapi(timeSeriesQueryRoute, async (c) => {
		const body = c.req.valid("json");
		const site = await deps.sites.get(c.req.valid("param").id);
		if (site === null) return sendError(c, "not_found");
		if (
			body.conversions &&
			(!body.metrics.includes("visitors") ||
				(body.history && body.history !== "native"))
		)
			return refuse(c, {
				message: "Conversions need native visitors.",
				fields: ["conversions"],
			});
		const checked = checkFilters(body.metrics, body.filters);
		if (isRefusal(checked)) return refuse(c, checked);
		if (!(await allowedLabels(site, deps.plans, checked.filters)))
			return sendPrivacyRefusal(c);
		const resolved = resolveRange(
			body.range as RangeRequest,
			site.timeZone,
			deps.now(),
		);
		if (!resolved.ok)
			return refuse(c, { message: BAD_RANGE, fields: ["range"] });
		const interval: Interval =
			body.interval ??
			(body.history && body.history !== "native"
				? "day"
				: resolved.days <= LIMITS.autoHourlyDays
					? "hour"
					: "day");
		if (interval === "hour" && resolved.days > LIMITS.maxHourlyRangeDays) {
			return refuse(c, { message: BAD_INTERVAL, fields: ["interval"] });
		}
		const base = {
			...(body.conversions && { conversions: true }),
			...(body.history
				? {
						history: {
							mode: body.history,
							explicitKind: body.filters.some((f) => f.dimension === "kind"),
						},
					}
				: {}),
			siteId: site.id,
			timeZone: site.timeZone,
			metrics: body.metrics,
			filters: checked.filters,
			kinds: checked.kinds,
		};
		const toPoints = (points: SeriesResult["points"]) =>
			points.map((point) => ({
				start: iso(point.start),
				end: iso(point.end),
				label: point.label,
				metrics: point.values,
				conversions: point.conversions,
			}));
		const answer = await guarded(c, async () => {
			const previous = body.compare ? previousRange(resolved.range) : null;
			const [current, before = null] = await seriesOf(
				base,
				previous === null ? [resolved.range] : [resolved.range, previous],
				interval,
			);
			if (current === undefined) throw new Error("A series came back empty.");
			return {
				site_id: site.id,
				...coverage(body),
				...(current.history ? { history: current.history } : {}),
				range: rangeBody(current, resolved.range, site.timeZone),
				interval,
				points: toPoints(current.points),
				comparison:
					before === null || previous === null
						? null
						: {
								...(before.history ? { history: before.history } : {}),
								range: rangeBody(before, previous, site.timeZone),
								interval,
								points: toPoints(before.points),
							},
				freshness: freshnessBody(site, current.lastEventAtByKind, deps.now()),
			};
		});
		if (answer instanceof Response) return answer as never;
		return c.json(answer, 200);
	});

	v1.openapi(breakdownQueryRoute, async (c) => {
		const body = c.req.valid("json");
		const site = await deps.sites.get(c.req.valid("param").id);
		if (site === null) return sendError(c, "not_found");
		const dimension = body.dimension;
		if (
			dimension !== "kind" &&
			!body.metrics.every((metric) => isAllowedPair(metric, dimension))
		) {
			return refuse(c, { message: NO_PAIR, fields: ["metrics", "dimension"] });
		}
		const grains = new Set(body.metrics.map((metric) => METRIC_GRAIN[metric]));
		if (grains.size > 1) {
			return refuse(c, { message: MIXED, fields: ["metrics"] });
		}
		const checked = checkFilters(body.metrics, body.filters);
		if (isRefusal(checked)) return refuse(c, checked);
		const safe = await allowedLabels(
			site,
			deps.plans,
			checked.filters,
			dimension,
			body.property_key,
		);
		if (!safe) return sendPrivacyRefusal(c);
		const sortBy: SortField = body.sort_by ?? (body.metrics[0] as Metric);
		if (sortBy !== "value" && !body.metrics.includes(sortBy)) {
			return refuse(c, { message: BAD_SORT, fields: ["sort_by"] });
		}
		const direction: Direction =
			body.direction ?? (sortBy === "value" ? "asc" : "desc");
		const resolved = resolveRange(
			body.range as RangeRequest,
			site.timeZone,
			deps.now(),
		);
		if (!resolved.ok)
			return refuse(c, { message: BAD_RANGE, fields: ["range"] });
		if (body.event_details && site.settings.analytics_mode !== "extended")
			return sendPrivacyRefusal(c);
		const query: BreakdownQuery = {
			...(body.event_details && { eventDetails: true }),
			...(body.conversions
				? {
						conversionBase:
							site.settings.analytics_mode === "extended"
								? site.baseCurrency
								: null,
					}
				: {}),
			...(body.history
				? {
						history: {
							mode: body.history,
							explicitKind: body.filters.some((f) => f.dimension === "kind"),
						},
					}
				: {}),
			siteId: site.id,
			timeZone: site.timeZone,
			range: resolved.range,
			dimension,
			propertyKey: body.property_key ?? null,
			metrics: body.metrics,
			filters: checked.filters,
			kinds:
				dimension === "kind" &&
				!body.filters.some((f) => f.dimension === "kind")
					? ACTOR_KINDS
					: checked.kinds,
			sortBy,
			direction,
			limit: body.limit,
			offset: body.offset,
		};
		const answer = await guarded(c, async () => {
			const result = await deps.store.breakdown(query);
			// Privacy already checked the plan in allowedLabels. Use its predicate
			// for the same snapshot. Extended reports can include undeclared names.
			const events =
				dimension === "event_name" &&
				result.rows.length &&
				site.settings.analytics_mode === "extended"
					? (await deps.plans.get(site.id)).events
					: null;
			if (result.rows.some((row) => row.value !== null && !safe(row.value)))
				return sendPrivacyRefusal(c);
			return {
				site_id: site.id,
				...coverage(body),
				...(result.history ? { history: result.history } : {}),
				range: rangeBody(result, resolved.range, site.timeZone),
				dimension: body.dimension,
				property_key: query.propertyKey,
				metrics: body.metrics,
				rows: result.rows.map((row) => ({
					value: row.value,
					...(dimension === "event_name" && {
						declared:
							row.value !== null &&
							(site.settings.analytics_mode === "privacy"
								? safe(row.value)
								: !!events && Object.hasOwn(events, row.value)),
					}),
					metrics: row.values,
					...(site.settings.analytics_mode === "extended" &&
						row.revenue && {
							revenue: row.revenue.map(({ currency, netMinor }) => ({
								currency,
								minor_unit_digits: minorUnitDigits(currency),
								net_minor: netMinor,
							})),
						}),
					...(row.details && { details: row.details }),
					...(row.conversions
						? {
								conversions: {
									visitors: row.conversions.visitors,
									rate: row.values.visitors
										? row.conversions.visitors / row.values.visitors
										: null,
									revenue:
										site.settings.analytics_mode !== "extended"
											? null
											: (row.conversions.revenue?.map(
													({ currency, netMinor }) => ({
														currency,
														minor_unit_digits: minorUnitDigits(currency),
														net_minor: netMinor,
													}),
												) ?? null),
								},
							}
						: {}),
				})),
				limit: body.limit,
				offset: body.offset,
				has_more: result.hasMore,
				freshness: freshnessBody(site, result.lastEventAtByKind, deps.now()),
			};
		});
		if (answer instanceof Response) return answer as never;
		return c.json(answer, 200);
	});

	v1.openapi(trafficRoute, async (c) => {
		const site = await deps.sites.get(c.req.valid("param").id);
		if (!site) return sendError(c, "not_found");
		const body = c.req.valid("json");
		const cut = resolveRange(
			body.range as RangeRequest,
			site.timeZone,
			deps.now(),
		);
		if (!cut.ok) return refuse(c, { message: BAD_RANGE, fields: ["range"] });
		const result = await guarded(c, () =>
			deps.store.traffic({
				includeSessions: site.settings.analytics_mode === "extended",
				siteId: site.id,
				timeZone: site.timeZone,
				range: cut.range,
				kinds: body.kinds,
			}),
		);
		if (result instanceof Response) return result as never;
		return c.json(
			{
				site_id: site.id,
				from: cut.range.startDate,
				to: addDays(cut.range.endDate, -1),
				...result,
				sessions_available: site.settings.analytics_mode === "extended",
				sessions:
					site.settings.analytics_mode === "extended" ? result.sessions : [],
			},
			200,
		);
	});
	v1.openapi(actorsQueryRoute, async (c) => {
		const body = c.req.valid("json");
		const site = await deps.sites.get(c.req.valid("param").id);
		if (site === null) return sendError(c, "not_found");
		if (site.settings.analytics_mode !== "extended")
			return sendPrivacyRefusal(c);
		const kinds = checkKinds(body.filters);
		if (isRefusal(kinds)) return refuse(c, kinds);
		const filters: QueryFilter[] = [];
		for (const filter of body.filters) {
			if (filter.dimension === KIND_DIMENSION) continue;
			if (!isActorFilterDimension(filter.dimension)) {
				return refuse(c, {
					message: NOT_FOR_ACTORS,
					fields: ["filters[].dimension"],
				});
			}
			filters.push({
				dimension: filter.dimension,
				propertyKey: null,
				operator: filter.operator,
				values:
					filter.operator === "in"
						? (filter.values ?? [])
						: [filter.value ?? ""],
			});
		}
		// Everything a later page may not change, in a fixed order. The limit
		// may change. The site's time zone cuts the range, so a cursor taken
		// before the owner changes it is refused rather than moving the range.
		const print = fingerprint([
			site.timeZone,
			"preset" in body.range
				? ["preset", body.range.preset]
				: ["dates", body.range.from, body.range.to],
			filters.map((f) => [f.dimension, f.operator, f.values]),
			kinds.kinds,
			body.has_event ?? null,
			body.identified ?? null,
			body.sort,
			body.direction,
			body.paid ?? null,
		]);
		let cursor: CursorState | null = null;
		if (body.cursor !== undefined) {
			cursor = decodeCursor(deps.cursorKey, body.cursor);
			if (
				cursor === null ||
				cursor.site !== site.id ||
				cursor.fingerprint !== print
			) {
				return refuse(c, { message: BAD_CURSOR, fields: ["cursor"] });
			}
		}
		// All three SQL predicates (start, receipt and link) exclude equality.
		// Keep the signed time even if a pending write settles between pages.
		const asOf =
			cursor?.asOf ??
			new Date(
				Math.min(
					deps.now().getTime() - ACTORS_SETTLE_MS,
					deps.oldestPending(site.id)?.getTime() ?? Number.POSITIVE_INFINITY,
				),
			);
		// A preset is cut at `as_of`, the time of the first page, so a list
		// paged across midnight stays one list.
		const resolved = resolveRange(
			body.range as RangeRequest,
			site.timeZone,
			asOf,
		);
		if (!resolved.ok)
			return refuse(c, { message: BAD_RANGE, fields: ["range"] });
		const query: ActorListQuery = {
			siteId: site.id,
			timeZone: site.timeZone,
			range: resolved.range,
			asOf,
			filters,
			kinds: kinds.kinds,
			hasEvent: body.has_event ?? null,
			identified: body.identified ?? null,
			paid: body.paid ?? null,
			sort: body.sort,
			direction: body.direction,
			limit: body.limit,
			after: cursor?.key ?? null,
		};
		const answer = await guarded(c, async () => {
			const result = await deps.store.listActors(query);
			const last = result.rows.at(-1);
			return {
				site_id: site.id,
				...coverage(body),
				range: rangeBody(result, resolved.range, site.timeZone),
				as_of: iso(asOf),
				rows: result.rows.map((row) => ({
					actor: row.actor,
					type: row.type,
					kind: row.kind,
					...(row.botReasons && { bot_reasons: row.botReasons }),
					first_seen: iso(row.firstSeen),
					last_seen: iso(row.lastSeen),
					sessions: row.sessions,
					first_source: row.firstSource,
					shared: row.shared,
				})),
				limit: body.limit,
				next_cursor:
					result.hasMore && last !== undefined
						? encodeCursor(deps.cursorKey, {
								site: site.id,
								fingerprint: print,
								asOf,
								key: last.key,
							})
						: null,
				freshness: freshnessBody(site, result.lastEventAtByKind, deps.now()),
			};
		});
		if (answer instanceof Response) return answer as never;
		return c.json(answer, 200);
	});

	v1.openapi(comparisonRoute, async (c) => {
		const body = c.req.valid("json");
		const site = await deps.sites.get(c.req.valid("param").id);
		if (!site) return sendError(c, "not_found");
		const extended = site.settings.analytics_mode === "extended";
		if (body.revenue && !extended) return sendPrivacyRefusal(c);
		const checked = checkFilters(["visitors"], body.filters);
		if (isRefusal(checked)) return refuse(c, checked);
		const moneyFilters: RevenueFilter[] = [];
		if (body.revenue) {
			const bad = () =>
				refuse(c, {
					message: "Use people and supported touch filters for revenue.",
					fields: ["filters"],
				});
			if (checked.kinds.length !== 1 || checked.kinds[0] !== "person")
				return bad();
			for (const filter of checked.filters) {
				const dimension = REVENUE_DIMENSIONS.find(
					(d) => d === filter.dimension,
				);
				if (!dimension) return bad();
				moneyFilters.push({
					dimension,
					values: filter.values,
					operator: filter.operator,
				});
			}
		}
		const funnel = body.funnel
			? await deps.funnels?.get(site.id, body.funnel, true)
			: null;
		if (body.funnel && !funnel) return sendError(c, "not_found");
		if (
			!(await allowedLabels(
				site,
				deps.plans,
				checked.filters,
				undefined,
				null,
				funnel ?? undefined,
			))
		)
			return sendPrivacyRefusal(c);
		const answer = await guarded(c, async () => {
			try {
				return await deps.store.markerComparison({
					siteId: site.id,
					timeZone: site.timeZone,
					now: deps.now(),
					marker: body.marker_id,
					revision: body.revision,
					...checked,
					history: {
						mode: body.history ?? "native",
						explicitKind: body.filters.some((f) => f.dimension === "kind"),
					},
					funnel: funnel ?? null,
					countingUnit: extended ? "actor" : "session",
					revenue: body.revenue
						? {
								...body.revenue,
								baseCurrency: site.baseCurrency,
								filters: moneyFilters,
							}
						: null,
				});
			} catch (error) {
				if (error instanceof SumTooLargeError) return "conflict" as const;
				throw error;
			}
		});
		if (answer instanceof Response) return answer as never;
		if (typeof answer === "string") return sendError(c, answer);
		return c.json(answer, 200);
	});

	v1.openapi(funnelRoute, async (c) => {
		const body = c.req.valid("json");
		const site = await deps.sites.get(c.req.valid("param").id);
		if (!site) return sendError(c, "not_found");
		const checked = checkFilters(["events"], body.filters);
		if (isRefusal(checked)) return refuse(c, checked);
		const resolved = resolveRange(body.range, site.timeZone, deps.now());
		if (!resolved.ok)
			return refuse(c, { message: BAD_RANGE, fields: ["range"] });
		const funnel = await deps.funnels?.get(site.id, body.slug);
		if (!funnel) return sendError(c, "not_found");
		const extended = site.settings.analytics_mode === "extended";
		const safe = await allowedLabels(
			site,
			deps.plans,
			checked.filters,
			body.dimension,
			null,
			funnel,
		);
		if (!safe) return sendPrivacyRefusal(c);
		const countingUnit: "actor" | "session" = extended ? "actor" : "session";
		const dimension = body.dimension ?? null;
		const answer = await guarded(c, async () => {
			const result = await deps.store.funnel({
				countingUnit,
				siteId: site.id,
				timeZone: site.timeZone,
				range: resolved.range,
				funnel,
				...checked,
				dimension,
				limit: body.limit,
				offset: body.offset,
			});
			if (result.rows.some((row) => row.value !== null && !safe(row.value)))
				return sendPrivacyRefusal(c);
			return {
				site_id: site.id,
				counting_unit: countingUnit,
				slug: funnel.slug,
				range: rangeBody(result, resolved.range, site.timeZone),
				...coverage(body),
				...funnelSummary(result),
				dimension,
				rows: result.rows.map((row) => ({
					value: row.value,
					...funnelSummary(row),
				})),
				limit: body.limit,
				offset: body.offset,
				has_more: result.hasMore,
				freshness: freshnessBody(site, result.lastEventAtByKind, deps.now()),
			};
		});
		if (answer instanceof Response) return answer as never;
		return c.json(answer, 200);
	});
	v1.openapi(buyerPathsQueryRoute, async (c) => {
		const body = c.req.valid("json");
		const site = await deps.sites.get(c.req.valid("param").id);
		if (site === null) return sendError(c, "not_found");
		if (site.settings.analytics_mode !== "extended")
			return sendPrivacyRefusal(c);
		const asOf = new Date(deps.now().getTime() - ACTORS_SETTLE_MS);
		const resolved = resolveRange(
			body.range as RangeRequest,
			site.timeZone,
			asOf,
		);
		if (!resolved.ok)
			return refuse(c, { message: BAD_RANGE, fields: ["range"] });
		const answer = await guarded(c, async () => {
			const result = await deps.store.buyerPaths({
				siteId: site.id,
				range: resolved.range,
				timeZone: site.timeZone,
				asOf,
				limit: body.limit,
			});
			return {
				site_id: site.id,
				range: rangeBody(result, resolved.range, site.timeZone),
				as_of: iso(asOf),
				buyers: result.buyers,
				without_pages: result.withoutPages,
				rows: result.rows,
				limit: body.limit,
				has_more: result.hasMore,
			};
		});
		if (answer instanceof Response) return answer as never;
		return c.json(answer, 200);
	});

	v1.openapi(purchaseTimeQueryRoute, async (c) => {
		const body = c.req.valid("json");
		const site = await deps.sites.get(c.req.valid("param").id);
		if (site === null) return sendError(c, "not_found");
		if (site.settings.analytics_mode !== "extended")
			return sendPrivacyRefusal(c);
		const asOf = new Date(deps.now().getTime() - ACTORS_SETTLE_MS);
		const resolved = resolveRange(
			body.range as RangeRequest,
			site.timeZone,
			asOf,
		);
		if (!resolved.ok)
			return refuse(c, { message: BAD_RANGE, fields: ["range"] });
		const answer = await guarded(c, async () => {
			const { from, to, ...timing } = await deps.store.purchaseTime({
				siteId: site.id,
				range: resolved.range,
				timeZone: site.timeZone,
				asOf,
			});
			return {
				site_id: site.id,
				range: rangeBody({ from, to }, resolved.range, site.timeZone),
				as_of: iso(asOf),
				window: purchaseWindow,
				...timing,
			};
		});
		if (answer instanceof Response) return answer as never;
		return c.json(answer, 200);
	});

	v1.openapi(journeyQueryRoute, async (c) => {
		const body = c.req.valid("json");
		const site = await deps.sites.get(c.req.valid("param").id);
		if (site === null) return sendError(c, "not_found");
		if (site.settings.analytics_mode !== "extended")
			return sendPrivacyRefusal(c);
		// The actor a cursor is bound to. The same text as a user id and as a
		// visitor id is two actors. Test money is a journey of its own (#210),
		// and live money keeps the print it had before money was in a journey.
		const print = fingerprint(
			body.mode === "test"
				? [body.type, body.actor, "test"]
				: [body.type, body.actor],
		);
		let cursor: JourneyCursorState | null = null;
		if (body.cursor !== undefined) {
			cursor = decodeJourneyCursor(deps.journeyCursorKey, body.cursor);
			// One fixed answer for every reason, so the answer tells nothing of
			// which part did not match.
			if (
				cursor === null ||
				cursor.site !== site.id ||
				cursor.actor !== print
			) {
				return refuse(c, { message: BAD_JOURNEY_CURSOR, fields: ["cursor"] });
			}
		}
		const asOf =
			cursor?.asOf ?? new Date(deps.now().getTime() - ACTORS_SETTLE_MS);
		const actor: Actor =
			body.type === "user"
				? { type: "user", userId: body.actor }
				: { type: "visitor", visitorId: Buffer.from(body.actor, "hex") };
		const answer = await guarded(c, async () => {
			const result = await deps.store.journey({
				siteId: site.id,
				actor,
				asOf,
				livemode: body.mode === "live",
				limit: body.limit,
				after: cursor?.position ?? null,
			});
			// The plan is read only for a page that has something to mark.
			const marks = planMarks(
				result.items.length === 0 ? null : await deps.plans.get(site.id),
			);
			return {
				site_id: site.id,
				type: body.type,
				actor: body.actor,
				shared: result.shared,
				as_of: iso(asOf),
				mode: body.mode,
				traits: result.traits.map((trait) => ({
					key: trait.key,
					value: trait.value,
					source: trait.source,
					updated_at: iso(trait.updatedAt),
				})),
				items: result.items.map((item) => journeyItem(item, marks)),
				limit: body.limit,
				next_cursor:
					result.next === null
						? null
						: encodeJourneyCursor(deps.journeyCursorKey, {
								site: site.id,
								actor: print,
								asOf,
								position: result.next,
							}),
				freshness: freshnessBody(site, result.lastEventAtByKind, deps.now()),
			};
		});
		if (answer instanceof Response) return answer as never;
		return c.json(answer, 200);
	});

	v1.openapi(liveQueryRoute, async (c) => {
		const site = await deps.sites.get(c.req.valid("param").id);
		if (site === null) return sendError(c, "not_found");
		const until = deps.now();
		const since = new Date(until.getTime() - LIVE_WINDOW_SECONDS * 1000);
		const answer = await guarded(c, async () => {
			const { kinds: selected, countries } = c.req.valid("query");
			const result = await deps.store.liveVisitors({
				...(countries === "true" && { countries: true }),
				...(selected && { kinds: selected.split(",").filter(isActorKind) }),
				siteId: site.id,
				since,
				until,
			});
			return {
				site_id: site.id,
				visitors: result.visitors,
				...(countries === "true" && {
					countries: result.countries,
					country_lookup: countryStatus(deps.countryMonth, until),
				}),
				window_seconds: LIVE_WINDOW_SECONDS,
				since: iso(since),
				until: iso(until),
				freshness: freshnessBody(site, result.lastEventAtByKind, until),
			};
		});
		if (answer instanceof Response) return answer as never;
		return c.json(answer, 200);
	});
}
