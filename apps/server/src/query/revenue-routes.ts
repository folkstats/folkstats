import { ERROR_STATUS, errorBody, errorBodySchema } from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { AppEnv } from "../app.js";
import { sendError, sendPrivacyRefusal } from "../errors.js";
import { CHANNELS } from "../sources/channels.js";
import {
	type CurrencyMoney,
	type EventStore,
	PAYMENT_ISSUES,
	type RevenueFigures,
	type RevenueFilter,
	type RevenueQuery,
	type RevenueRow,
	SumTooLargeError,
} from "../store/event-store.js";
import type { SiteStore } from "../store/site-store.js";
import { minorUnitDigits, minorUnitDigitsSchema } from "./currency.js";
import { fingerprint, MAX_CURSOR_LENGTH } from "./cursor.js";
import {
	INTERVALS,
	type Interval,
	LIMITS,
	MONEY_MODES,
	OPERATORS,
	REVENUE_DIMENSIONS,
	TOUCHES,
} from "./definitions.js";
import { type RangeRequest, resolveRange } from "./range.js";
import { mountReconcile } from "./reconcile.js";
import {
	decodeRevenueRowsCursor,
	encodeRevenueRowsCursor,
} from "./revenue-cursor.js";
import {
	ACCESS_NOTE,
	BAD_INTERVAL,
	BAD_RANGE,
	busyResponse,
	FRESHNESS_TEXT,
	forbiddenResponse,
	freshnessBody,
	freshnessSchema,
	guarded,
	idParamSchema,
	internalResponse,
	notFoundResponse,
	rangeBody,
	rangeBodySchema,
	rangeSchema,
	requestIdHeader,
	timeoutResponse,
	UNTRUSTED_TEXT,
	unauthorizedResponse,
	validationResponse,
	valueSchema,
} from "./routes.js";

/**
 * The revenue reports of one site (#65), under `/v1/sites/{id}/query/revenue`.
 * Totals, series and breakdown take the same range, mode, touch and filters.
 *
 * The money is read from the stored revenue rows. The visitors beside it are
 * the `visitors` metric of the query API for the same range, filters and
 * zone, read in the same transaction. What every figure means is in
 * "Reports and reconciliation" in `docs/architecture.md`.
 */

const MONEY_TEXT =
	"Money is read from the stored revenue rows and counted by `occurred_at`, each row in its own period, so a refund or a dispute lowers the period it happened in and not the period of its payment. Every figure is a sum over stored rows, in the currency's minor unit, and never what is left of another figure. `gross_revenue` is payments and renewals, `refunds` includes refunds later reversed, `refunds_reversed` counts their reversals, `disputes` is the money disputes took back, `disputes_won` is the amount returned in full or partial dispute reversals, and `net_revenue` is gross revenue less refunds, plus refunds reversed, less disputes, plus dispute reversals. A dispute and an equal reversal in the same range cancel out. A partial return reduces the loss by the amount returned, even when the dispute was lost. Each refund is its own row, so a second partial refund is counted once. Every amount is without tax. A Stripe refund carries its tax, so its amount is scaled by its payment's ratio of the amount without tax to the total with tax, which is exact for a full refund and for a payment with no tax and an estimate for a partial refund of a payment with tax, and the refunds of one payment sum to exactly its amount without tax when they refund all of it (#265). A Stripe refund that waits for its payment is not a row yet and is in no figure. `GET /v1/sites/{id}/revenue/states` counts it. A row counts in the site's base currency with its settled amount when its settled currency is the base currency, and in its own currency with its own amount otherwise. Nothing is converted. `currencies` holds the base currency first, always, with zeros when it has no money, then every other currency that has money, in code order.";

const COUNTS_TEXT =
	"`purchases` counts the payments and renewals with an amount above zero, so a zero invoice such as a trial is not one. `new_customers` counts the purchases that are the first purchase stored of their customer, on this site and in this mode. Money is the same customer's when it shares the provider's customer id or the site's account id (`user_id`), and money with neither is a customer of its own. So a customer who paid in two periods is new in the first only, and a customer whose earlier money was never stored is new at its first stored purchase. The visitor hash is never used. A row that names both ids links them from that row onward and never joins money stored before it, because each purchase asks for the first purchase of its own ids and no chain of links is followed. Money stored late with an earlier time, such as a backfill, can still change the new customers of a period that is over. So a purchase with only the customer id on Oct 2, a purchase with only the account id on Oct 3 and a purchase with both on Oct 4 are 3 purchases and 2 new customers, the first two.";

const VISITORS_TEXT =
	"`visitors` is the `visitors` metric of `POST /v1/sites/{id}/query/totals` for the same range, filters and time zone, the distinct visitor ids among the events received in the range, with each filter applied to the session of the event. It counts people only, the default of every report (#249), and these routes take no filter on the kind of actor yet (#312). A visitor id lasts one day, so it is not a count of people, and visitors have no mode, so test money is set against the same visitors. `conversion_rate` is new customers over visitors and `revenue_per_visitor` is net revenue over visitors in each currency, as a number of minor units that may have a fraction. Both are null when there are no visitors. The conversion rate can be above 1, because a visitor id lasts one day, so one person can be fewer visitors than purchases over days, and because some money has no web visit at all, such as a sign-up through an API.";

/** The query API's range, without `compare`, which these routes do not take. */
const REVENUE_RANGE_TEXT = `The range is a preset or two dates, cut in the site's time zone. \`today\` and \`yesterday\` are one day. \`7d\`, \`30d\` and \`90d\` end today and run back that many days, today included. Two dates name the first and the last day, and both are included. A range is at most ${LIMITS.maxRangeDays} days. A day is cut at local midnight, so on the day the clocks change it has 23 or 25 hours. There is no \`compare\`, and a body that holds it is refused.`;

const TOUCH_TEXT =
	"`touch` chooses which touch of the attribution snapshot (#18) the dimension and the filters read, `first` by default or `last`. The snapshot holds the channel, the source, the campaign (`utm_campaign`) and the landing page of each touch, copied when the money was resolved, so a later change to the source rules or to the sessions does not move money already credited.";

const FILTERS_TEXT = `Filters are on \`channel\`, \`source\`, \`utm_campaign\` and \`landing_page\` of the touch, joined with AND, at most ${LIMITS.maxFilters}. \`eq\` and \`neq\` compare a whole value, and a row with no value is not equal to anything, so it passes \`neq\`. \`contains\` matches part of a value without regard to case. \`in\` takes a list. Money that is not attributed has no value for any of them.`;

const MODE_TEXT =
	"`mode` is `live`, the default, or `test`. Live and test money are never mixed.";

const filterSchema = z
	.object({
		dimension: z.enum(REVENUE_DIMENSIONS),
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
	})
	.meta({ id: "RevenueFilter" });

const common = {
	range: rangeSchema,
	mode: z.enum(MONEY_MODES).default("live").describe(MODE_TEXT),
	touch: z.enum(TOUCHES).default("first").describe(TOUCH_TEXT),
	filters: z
		.array(filterSchema)
		.max(LIMITS.maxFilters)
		.default([])
		.describe(FILTERS_TEXT),
};

const totalsBodySchema = z
	.object(common)
	.strict()
	.meta({ id: "RevenueTotalsQuery" });

const seriesBodySchema = z
	.object({
		...common,
		interval: z
			.enum(INTERVALS)
			.optional()
			.describe(
				`The size of a bucket, as in \`POST /v1/sites/{id}/query/timeseries\`. Left out, a range of ${LIMITS.autoHourlyDays} days or fewer is cut in hours and a longer one in days. Hours are allowed for ${LIMITS.maxHourlyRangeDays} days at most. A bucket is a local hour or a local day, so a day with 23 or 25 hours has that many hourly buckets.`,
			),
	})
	.strict()
	.meta({ id: "RevenueSeriesQuery" });

const breakdownBodySchema = z
	.object({
		...common,
		dimension: z
			.enum(REVENUE_DIMENSIONS)
			.describe("The label of the touch that the rows are made of."),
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
				`The rows to skip. \`offset\` and \`limit\` together reach at most row ${LIMITS.maxBreakdownRows}.`,
			),
	})
	.strict()
	.superRefine((body, ctx) => {
		if (body.offset + body.limit > LIMITS.maxBreakdownRows) {
			ctx.addIssue({ code: "custom", path: ["offset"], message: "Too deep." });
		}
	})
	.meta({ id: "RevenueBreakdownQuery" });

const amount = (text: string) => z.number().int().describe(text);

const moneySchema = z
	.object({
		currency: z.string().describe("An ISO 4217 code."),
		minor_unit_digits: minorUnitDigitsSchema,
		gross_revenue: amount("Payments and renewals."),
		refunds: amount(
			"Refunds, without tax. A Stripe refund's amount is scaled by its payment's figures and may be an estimate (#265).",
		),
		refunds_reversed: amount(
			"Refunds returned, without tax. A failed or canceled Stripe refund and its reversal both count on the refund's creation date.",
		),
		disputes: amount("The money disputes took back."),
		disputes_won: amount(
			"Funds returned in full or partial dispute reversals, including partial credits on lost disputes.",
		),
		revenue_per_visitor: z
			.number()
			.nullable()
			.describe(
				"Net revenue in this currency's minor units divided by visitors. May have a fraction. Null for unexplained money or when there are no visitors.",
			),
		net_revenue: amount(
			"Gross revenue less refunds, plus refunds reversed, less disputes, plus dispute reversals. Negative when more went out than came in.",
		),
	})
	.meta({ id: "RevenueMoney" });

const counts = {
	purchases: z
		.number()
		.int()
		.describe("Payments and renewals with an amount above zero."),
	new_customers: z
		.number()
		.int()
		.describe("Purchases that are their customer's first purchase stored."),
};

const paymentIssueSchema = z
	.enum(PAYMENT_ISSUES)
	.describe(
		"A payment check at read time. Missing means the named payment or renewal is absent in this site, provider and mode. Currencies are compared as charged. Excess checks compare refunds and disputes separately, net of matching reversals across all dates, with the amount paid. A reversal must match an original of the same kind, id, payment and currency and cannot exceed its amount. Attribution compares the stored state and first and last labels. Checks never change amounts or credit.",
	)
	.meta({ id: "PaymentIssue" });
const paymentWarningsSchema = z
	.array(
		z.object({ issue: paymentIssueSchema, rows: z.number().int().positive() }),
	)
	.describe(
		"Number of matching movements for each payment issue in the whole filtered report, including rows beyond this page. One row can have multiple issues. Inspect payment_issues in the revenue rows for details.",
	);

const totalsResponseSchema = z
	.object({
		site_id: z.uuid(),
		range: rangeBodySchema,
		livemode: z.boolean().describe("True for live money, false for test."),
		touch: z.enum(TOUCHES),
		base_currency: z.string().describe("The site's base currency."),
		payment_warnings: paymentWarningsSchema,
		visitors: z
			.number()
			.int()
			.describe("The Overview's visitors for the same range and filters."),
		...counts,
		conversion_rate: z
			.number()
			.nullable()
			.describe("New customers over visitors, or null with no visitors."),
		currencies: z
			.array(moneySchema)
			.describe("The base currency first, then the others in code order."),
		freshness: freshnessSchema,
	})
	.meta({ id: "RevenueTotals" });

const pointSchema = z
	.object({
		start: z.iso.datetime().describe("The start of the bucket."),
		end: z.iso.datetime().describe("The end of the bucket, not included."),
		label: z
			.string()
			.describe(
				"The local day as `YYYY-MM-DD`, or the local hour as `YYYY-MM-DDTHH:MM`. On a day with 25 hours one hour label appears twice, and `start` tells the two apart.",
			),
		visitors: z
			.number()
			.int()
			.describe(
				"The visitors of the Overview's series in this bucket. A visitor id in two buckets is counted in both, so the buckets can add up to more than the totals' visitors.",
			),
		...counts,
		conversion_rate: z
			.number()
			.nullable()
			.describe(
				"New customers of the bucket over its visitors, or null with no visitors.",
			),
		currencies: z
			.array(moneySchema)
			.describe(
				"Every currency with money anywhere in the range, in every bucket, the base currency first, then the others in code order, with zeros.",
			),
	})
	.meta({ id: "RevenuePoint" });

const seriesResponseSchema = z
	.object({
		site_id: z.uuid(),
		range: rangeBodySchema,
		interval: z.enum(INTERVALS),
		livemode: z.boolean().describe("True for live money, false for test."),
		touch: z.enum(TOUCHES),
		base_currency: z.string().describe("The site's base currency."),
		payment_warnings: paymentWarningsSchema,
		points: z
			.array(pointSchema)
			.describe(
				"Every bucket of the range in time order, the buckets of the Overview's series. A bucket with nothing in it is there, with zeros. The buckets of the money, of purchases and of new customers add up to the totals of the same range.",
			),
		freshness: freshnessSchema,
	})
	.meta({ id: "RevenueSeries" });

const rowSchema = z.object({
	...counts,
	currencies: z
		.array(moneySchema)
		.describe("The base currency first, then the others in code order."),
});

const breakdownResponseSchema = z
	.object({
		site_id: z.uuid(),
		range: rangeBodySchema,
		livemode: z.boolean().describe("True for live money, false for test."),
		touch: z.enum(TOUCHES),
		base_currency: z.string().describe("The site's base currency."),
		payment_warnings: paymentWarningsSchema,
		dimension: z.enum(REVENUE_DIMENSIONS),
		rows: z
			.array(
				rowSchema.extend({
					visitors: z
						.number()
						.int()
						.nonnegative()
						.describe(
							"Visitors in the traffic breakdown for this value in the requested period. Zero if that value has no traffic.",
						),
					conversion_rate: z
						.number()
						.nullable()
						.describe(
							"New customers credited to this value divided by visitors. May exceed one. Null with no visitors.",
						),
					value: z
						.string()
						.nullable()
						.describe(
							`The value of the label on the touch, or null for money whose touch has none. ${UNTRUSTED_TEXT}`,
						),
				}),
			)
			.describe(
				"A page of the attributed money, ordered by net revenue in the base currency, highest first, then purchases, then the value in byte order with no value last. A row with no money in the base currency sorts as zero there, so a large sum in another currency sorts below one cent in the base currency, and a site whose money is all in a currency that is not its base currency gets its rows ordered by purchases. Set the site's `base_currency` to the currency it takes.",
			),
		unexplained: z
			.array(
				rowSchema.extend({
					visitors: z
						.null()
						.describe("Unexplained money has no visitor count."),
					conversion_rate: z
						.null()
						.describe("Unexplained money has no conversion rate."),
					state: z
						.enum(["before_install", "no_web_session", "unattributed"])
						.describe(
							"The kind of unexplained money (#24). A row stored before states existed counts as `unattributed` until the hourly pass gives it a state.",
						),
				}),
			)
			.describe(
				"Always the three kinds of unexplained money, in this order, on every page, with zeros when they hold nothing. Each is a sum over the rows of its state, so the rows of all pages, and these three counted once, add up to the totals.",
			),
		limit: z.number().int(),
		offset: z.number().int(),
		has_more: z
			.boolean()
			.describe("True when there is a row after this page within the limit."),
		freshness: freshnessSchema,
	})
	.meta({ id: "RevenueBreakdown" });

const ACCESS = `${ACCESS_NOTE} Only this site is read, the one in the address. An archived site can be read.`;

/** The fixed text of a sum too large to answer (review of #65). */
export const SUM_TOO_LARGE =
	"A sum of money in this range is too large to report as an exact number. Ask for a shorter range.";

const responses = {
	400: validationResponse,
	401: unauthorizedResponse,
	403: forbiddenResponse,
	404: notFoundResponse,
	409: {
		description: `A sum of money in the range is past 2^53 - 1, the largest whole number JSON carries exactly, so no answer can hold it. The code is \`conflict\`, because the request is valid and the stored money is what it conflicts with, and a shorter range may answer. The message is fixed text, "${SUM_TOO_LARGE}"`,
		content: { "application/json": { schema: errorBodySchema } },
		headers: requestIdHeader,
	},
	500: internalResponse,
	503: busyResponse,
	504: timeoutResponse,
};

export const revenueTotalsRoute = createRoute({
	method: "post",
	path: "/sites/{id}/query/revenue/totals",
	summary: "Revenue totals of one site",
	description: `One site's money over a range, with its purchases, new customers, visitors, conversion rate and revenue per visitor. ${MONEY_TEXT} ${COUNTS_TEXT} ${VISITORS_TEXT} ${TOUCH_TEXT} ${FILTERS_TEXT} ${MODE_TEXT} ${REVENUE_RANGE_TEXT} ${FRESHNESS_TEXT} ${ACCESS}`,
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
		...responses,
	},
});

export const revenueSeriesRoute = createRoute({
	method: "post",
	path: "/sites/{id}/query/revenue/timeseries",
	summary: "Revenue of one site over time",
	description: `The totals of \`POST /v1/sites/{id}/query/revenue/totals\` in buckets of an hour or a day, cut in the site's time zone exactly as \`POST /v1/sites/{id}/query/timeseries\` cuts them, read in the same transaction (#285). Money is placed by \`occurred_at\`. Each bucket is a sum over its own rows, and a customer is new in one bucket at most, so the buckets of the money, of purchases and of new customers add up to the totals. It is one series of all money. The three kinds of unexplained money apart are the breakdown's. ${MONEY_TEXT} ${COUNTS_TEXT} ${VISITORS_TEXT} ${TOUCH_TEXT} ${FILTERS_TEXT} ${MODE_TEXT} ${REVENUE_RANGE_TEXT} ${FRESHNESS_TEXT} ${ACCESS}`,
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
		...responses,
	},
});

export const revenueBreakdownRoute = createRoute({
	method: "post",
	path: "/sites/{id}/query/revenue/breakdown",
	summary: "Revenue of one site by a label of a touch",
	description: `One site's attributed money by the channel, the source, the campaign or the landing page of a touch, a page at a time, and the three kinds of unexplained money (#24) always, on every page. ${MONEY_TEXT} ${COUNTS_TEXT} ${TOUCH_TEXT} ${FILTERS_TEXT} ${MODE_TEXT} ${REVENUE_RANGE_TEXT} ${UNTRUSTED_TEXT} ${FRESHNESS_TEXT} ${ACCESS} For each attributed row, \`visitors\` matches \`POST /v1/sites/{id}/query/breakdown\` for the same value, range, time zone and filters on sessions, regardless of money mode or touch. Payments can be credited to older visits. Daily visitor ids can count one person more than once. New customers divided by visitors can exceed 100%. Rates are null with zero visitors. Unexplained rows have null visitors and rates. A missing label on an attributed row still matches traffic with that missing label.`,
	request: {
		params: idParamSchema,
		body: {
			required: true,
			content: { "application/json": { schema: breakdownBodySchema } },
		},
	},
	responses: {
		200: {
			description: "The page of rows and the unexplained money.",
			content: { "application/json": { schema: breakdownResponseSchema } },
			headers: requestIdHeader,
		},
		...responses,
	},
});

const ROWS_TEXT =
	"One site's revenue rows, one movement of money each, newest first by `occurred_at` and then by the row's id, a page at a time. A row is a payment, a renewal, a refund, a refund reversal, a dispute or a full or partial dispute reversal (`dispute_reversed`), with its amount as stored, never negative, so the type gives the direction. A row answers its id, its time, its type, its amount and currency, its attribution state and basis, the channel and source of the touch asked for, and its actor. The amount is the amount as charged, in the currency charged. The reports count a row by its settled amount instead when the provider reported one in the site's base currency, and `settled_in_base_currency` says when, so such a row counts in the totals with an amount this list does not show. It never answers a provider's id of the money, the customer, the subscription or the product, which the site's backend wrote and which can carry text from a checkout, nor the settled amount or the time it was received. A refund nets against its payment in the reports, and here it is a row of its own. A Stripe refund's amount is scaled by its payment's figures, and `amount_estimated` says when it is an estimate (#265).";

const ROWS_ACTOR_TEXT =
	"`actor` is who the money belongs to, the user or the visitor whose timeline it links to, or null. A row with `user_id` belongs to that user. A row with only the checkout session the sender named belongs to the session's linked user, or else to its visitor id, unless that visitor id is marked as shared, and then to no one. A refund, a dispute or a reversal with neither belongs to the actor its payment has by those two rules, one step, found by the provider's payment id. Any other row with neither, such as a renewal tied only through its customer, has no actor (#326). The visitor hash is never joined to anything. Links and shared marks are read as they were at `as_of`. It is the rule `POST /v1/sites/{id}/query/journey` shows money by, so a row with an actor is on that actor's journey in the same mode. A journey read later reads the links as they are then, so money that a new link moved between the two reads is on the new actor's journey. A journey is also taken five seconds before the server's clock and this list is not, so money received in the last five seconds is listed with its actor and is not on that actor's journey until five seconds have passed.";

const ROWS_CURSOR_TEXT =
	"Pages are read with a cursor and never with an offset. `next_cursor` holds the time and the id of the last row of the page, and neither changes once a row is stored, so every row that was there at the first page comes back exactly once, also while money arrives or is resolved again between pages. A row stored later with a time before the cursor's place is on a later page, and one with a later time on none. `as_of` is the time of the first page, which cuts a preset range and reads the links of the actors, so a list paged across midnight stays one list. Send the same body with the cursor for the next page. Only `limit` may change. A cursor made for another site, another range, mode, touch or filters, or before the site's time zone changed, or changed by a byte, is refused with a 400 that names `cursor`, with one fixed message for every reason.";

const rowsBodySchema = z
	.object({
		...common,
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
	.meta({ id: "RevenueRowsQuery" });

const revenueRowSchema = z
	.object({
		id: z.uuid().describe("The row's id, made by the server."),
		occurred_at: z.iso
			.datetime()
			.describe("When the money moved at the provider."),
		type: z.enum([
			"payment",
			"renewal",
			"refund",
			"refund_reversed",
			"dispute",
			"dispute_reversed",
		]),
		amount_minor: z
			.number()
			.int()
			.describe(
				"The amount in the currency's minor unit, as stored, never negative. A refund and a dispute take money back, a reversal gives it back.",
			),
		currency: z.string().describe("An ISO 4217 code."),
		minor_unit_digits: minorUnitDigitsSchema,
		attribution_state: z
			.enum(["attributed", "before_install", "no_web_session", "unattributed"])
			.describe(
				"`attributed`, or one of the three kinds of unexplained money (#24). A row stored before states existed is `unattributed` until the hourly pass gives it a state.",
			),
		attribution_basis: z
			.enum(["user", "session", "customer", "payment"])
			.nullable()
			.describe(
				"How the row was resolved, by the account's sessions (`user`), the checkout session alone (`session`), its customer (`customer`) or its payment (`payment`). Null when nothing resolved it.",
			),
		credited_to: z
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
			.describe(
				"The channel and source of the touch asked for, or null for money that is not attributed.",
			),
		actor: z
			.object({
				type: z.enum(["user", "visitor"]),
				id: z
					.string()
					.describe(
						`A user id, text the site chose, or a visitor id as 32 lower case hex characters. ${UNTRUSTED_TEXT}`,
					),
			})
			.nullable()
			.describe(
				"Who the money belongs to, the `type` and `actor` of `POST /v1/sites/{id}/query/journey`, or null.",
			),
		payment_issues: z
			.array(paymentIssueSchema)
			.describe(
				"Checks of this movement against its payment. Empty for payments, renewals and movements with no observed issue.",
			),
		settled_in_base_currency: z
			.boolean()
			.describe(
				"True when the provider reported a settled amount in the site's base currency. The reports count that settled amount in place of `amount_minor`, so this row's share of the totals differs from the amount shown here. The settled amount itself is not answered.",
			),
		amount_with_tax_minor: z
			.number()
			.int()
			.nullable()
			.describe(
				"The amount with its tax, as the provider or the sender gave it (#265), or null when none was given. For a payment or a renewal it is the total the customer paid. For a Stripe refund it is the refund as Stripe sent it, which `amount_minor` was scaled from.",
			),
		amount_estimated: z
			.boolean()
			.describe(
				"True for a refund whose `amount_minor` is an estimate (#265). A Stripe refund carries its tax, so its `amount_minor` is the amount without tax worked out from its payment's ratio of the amount without tax to the total with tax. That is exact for a full refund and for a payment with no tax, and an estimate for a partial refund of a payment with tax. The refunds of one payment are worked out together in their own order, so `amount_minor` of a scaled refund can move by one minor unit when an earlier refund of the same payment arrives later, and the refunds of a payment sum to exactly its amount without tax when they refund all of it.",
			),
	})
	.meta({ id: "RevenueRow" });

const rowsResponseSchema = z
	.object({
		site_id: z.uuid(),
		range: rangeBodySchema,
		as_of: z.iso.datetime().describe("The time of the first page of the list."),
		livemode: z.boolean().describe("True for live money, false for test."),
		touch: z.enum(TOUCHES),
		rows: z.array(revenueRowSchema).describe("The page of rows, newest first."),
		limit: z.number().int(),
		next_cursor: z
			.string()
			.nullable()
			.describe("The cursor of the next page, or null at the end of the list."),
		freshness: freshnessSchema,
	})
	.meta({ id: "RevenueRows" });

export const revenueRowsRoute = createRoute({
	method: "post",
	path: "/sites/{id}/query/revenue/rows",
	summary: "The revenue rows of one site",
	description: `${ROWS_TEXT} ${ROWS_ACTOR_TEXT} ${ROWS_CURSOR_TEXT} At most ${LIMITS.maxPageSize} rows to a page. ${TOUCH_TEXT} ${FILTERS_TEXT} ${MODE_TEXT} ${REVENUE_RANGE_TEXT} ${UNTRUSTED_TEXT} ${FRESHNESS_TEXT} ${ACCESS}`,
	request: {
		params: idParamSchema,
		body: {
			required: true,
			content: { "application/json": { schema: rowsBodySchema } },
		},
	},
	responses: {
		200: {
			description: "The page of rows.",
			content: { "application/json": { schema: rowsResponseSchema } },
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

/** One fixed refusal for every cursor that is not this list's. */
export const BAD_ROWS_CURSOR =
	"This cursor was not made for this list. Send the same body as the first page, or start again without a cursor.";

const rowBodyOf = (row: RevenueRow) => ({
	id: row.id,
	occurred_at: row.occurredAt.toISOString(),
	type: row.type,
	amount_minor: row.amountMinor,
	currency: row.currency,
	minor_unit_digits: minorUnitDigits(row.currency),
	attribution_state: row.state,
	attribution_basis: row.basis,
	credited_to: row.creditedTo,
	actor: row.actor,
	settled_in_base_currency: row.settledInBase,
	payment_issues: row.paymentIssues,
	amount_with_tax_minor: row.amountWithTaxMinor,
	amount_estimated: row.amountEstimated,
});

interface BodyFilter {
	dimension: (typeof REVENUE_DIMENSIONS)[number];
	operator: (typeof OPERATORS)[number];
	value?: string | undefined;
	values?: string[] | undefined;
}

const filtersOf = (filters: BodyFilter[]): RevenueFilter[] =>
	filters.map((filter) => ({
		dimension: filter.dimension,
		operator: filter.operator,
		values:
			filter.operator === "in" ? (filter.values ?? []) : [filter.value ?? ""],
	}));

const moneyBody = (entry: CurrencyMoney, visitors: number | null) => ({
	revenue_per_visitor:
		visitors === null || visitors === 0 ? null : entry.net / visitors,
	currency: entry.currency,
	minor_unit_digits: minorUnitDigits(entry.currency),
	gross_revenue: entry.gross,
	refunds: entry.refunds,
	refunds_reversed: entry.refundsReversed,
	disputes: entry.disputes,
	disputes_won: entry.disputesWon,
	net_revenue: entry.net,
});

const figuresBody = (figures: RevenueFigures, visitors: number | null) => ({
	purchases: figures.purchases,
	new_customers: figures.newCustomers,
	currencies: figures.money.map((entry) => moneyBody(entry, visitors)),
});

const rowBody = (figures: RevenueFigures, visitors: number) => ({
	...figuresBody(figures, visitors),
	visitors,
	conversion_rate: visitors === 0 ? null : figures.newCustomers / visitors,
});

/** The fixed refusal of a range that is empty or too long, as the query API's. */
const badRange = (c: Context<AppEnv>) =>
	c.json(
		errorBody("validation_failed", BAD_RANGE, c.get("requestId"), ["range"]),
		ERROR_STATUS.validation_failed,
	);

/**
 * The query API's guard, and a sum past what JSON carries exactly answered as
 * a fixed 409 instead of a 500.
 */
async function guardedMoney<R>(
	c: Context<AppEnv>,
	work: () => Promise<R>,
): Promise<R | Response> {
	try {
		return await guarded(c, work);
	} catch (error) {
		if (error instanceof SumTooLargeError) {
			return c.json(
				errorBody("conflict", SUM_TOO_LARGE, c.get("requestId")),
				ERROR_STATUS.conflict,
			);
		}
		throw error;
	}
}

export interface RevenueQueryDeps {
	sites: SiteStore;
	store: EventStore;
	now: () => Date;
	/** The key the cursors of the revenue rows are signed with (`revenueRowsCursorKey`). */
	rowsCursorKey: Buffer;
}

export function mountRevenueQueryRoutes(
	v1: OpenAPIHono<AppEnv>,
	deps: RevenueQueryDeps,
) {
	mountReconcile(v1, deps);
	v1.openapi(revenueTotalsRoute, async (c) => {
		const body = c.req.valid("json");
		const site = await deps.sites.get(c.req.valid("param").id);
		if (site === null) return sendError(c, "not_found");
		if (site.settings.analytics_mode !== "extended")
			return sendPrivacyRefusal(c);
		const now = deps.now();
		const resolved = resolveRange(
			body.range as RangeRequest,
			site.timeZone,
			now,
		);
		if (!resolved.ok) return badRange(c);
		const query: RevenueQuery = {
			siteId: site.id,
			timeZone: site.timeZone,
			range: resolved.range,
			livemode: body.mode === "live",
			touch: body.touch,
			filters: filtersOf(body.filters),
			baseCurrency: site.baseCurrency,
		};
		const answer = await guardedMoney(c, async () => {
			const result = await deps.store.revenueTotals(query);
			const visitors = result.visitors;
			return {
				site_id: site.id,
				range: rangeBody(result, resolved.range, site.timeZone),
				livemode: query.livemode,
				touch: query.touch,
				base_currency: site.baseCurrency,
				payment_warnings: result.paymentWarnings,
				...rowBody(result.figures, visitors),
				freshness: freshnessBody(site, result.lastEventAtByKind, now),
			};
		});
		if (answer instanceof Response) return answer as never;
		return c.json(answer, 200);
	});

	v1.openapi(revenueSeriesRoute, async (c) => {
		const body = c.req.valid("json");
		const site = await deps.sites.get(c.req.valid("param").id);
		if (site === null) return sendError(c, "not_found");
		if (site.settings.analytics_mode !== "extended")
			return sendPrivacyRefusal(c);
		const now = deps.now();
		const resolved = resolveRange(
			body.range as RangeRequest,
			site.timeZone,
			now,
		);
		if (!resolved.ok) return badRange(c);
		// The query API's rule, so a request cuts the same buckets on both.
		const interval: Interval =
			body.interval ??
			(resolved.days <= LIMITS.autoHourlyDays ? "hour" : "day");
		if (interval === "hour" && resolved.days > LIMITS.maxHourlyRangeDays) {
			return c.json(
				errorBody("validation_failed", BAD_INTERVAL, c.get("requestId"), [
					"interval",
				]),
				ERROR_STATUS.validation_failed,
			);
		}
		const answer = await guardedMoney(c, async () => {
			const result = await deps.store.revenueSeries({
				siteId: site.id,
				timeZone: site.timeZone,
				range: resolved.range,
				livemode: body.mode === "live",
				touch: body.touch,
				filters: filtersOf(body.filters),
				baseCurrency: site.baseCurrency,
				interval,
			});
			return {
				site_id: site.id,
				range: rangeBody(result, resolved.range, site.timeZone),
				interval,
				livemode: body.mode === "live",
				touch: body.touch,
				base_currency: site.baseCurrency,
				payment_warnings: result.paymentWarnings,
				points: result.points.map((point) => ({
					start: point.start.toISOString(),
					end: point.end.toISOString(),
					label: point.label,
					...rowBody(point.figures, point.visitors),
				})),
				freshness: freshnessBody(site, result.lastEventAtByKind, now),
			};
		});
		if (answer instanceof Response) return answer as never;
		return c.json(answer, 200);
	});

	v1.openapi(revenueBreakdownRoute, async (c) => {
		const body = c.req.valid("json");
		const site = await deps.sites.get(c.req.valid("param").id);
		if (site === null) return sendError(c, "not_found");
		if (site.settings.analytics_mode !== "extended")
			return sendPrivacyRefusal(c);
		const now = deps.now();
		const resolved = resolveRange(
			body.range as RangeRequest,
			site.timeZone,
			now,
		);
		if (!resolved.ok) return badRange(c);
		const answer = await guardedMoney(c, async () => {
			const result = await deps.store.revenueBreakdown({
				siteId: site.id,
				timeZone: site.timeZone,
				range: resolved.range,
				livemode: body.mode === "live",
				touch: body.touch,
				filters: filtersOf(body.filters),
				baseCurrency: site.baseCurrency,
				dimension: body.dimension,
				limit: body.limit,
				offset: body.offset,
			});
			return {
				site_id: site.id,
				range: rangeBody(result, resolved.range, site.timeZone),
				livemode: body.mode === "live",
				touch: body.touch,
				base_currency: site.baseCurrency,
				payment_warnings: result.paymentWarnings,
				dimension: body.dimension,
				rows: result.rows.map((row) => ({
					value: row.value,
					...rowBody(row.figures, row.visitors),
				})),
				unexplained: result.unexplained.map((row) => ({
					state: row.state,
					...figuresBody(row.figures, null),
					visitors: null,
					conversion_rate: null,
				})),
				limit: body.limit,
				offset: body.offset,
				has_more: result.hasMore,
				freshness: freshnessBody(site, result.lastEventAtByKind, now),
			};
		});
		if (answer instanceof Response) return answer as never;
		return c.json(answer, 200);
	});
	v1.openapi(revenueRowsRoute, async (c) => {
		const body = c.req.valid("json");
		const site = await deps.sites.get(c.req.valid("param").id);
		if (site === null) return sendError(c, "not_found");
		if (site.settings.analytics_mode !== "extended")
			return sendPrivacyRefusal(c);
		const filters = filtersOf(body.filters);
		// Everything a later page may not change, in a fixed order. The limit
		// may change. The site's time zone cuts the range, so a cursor taken
		// before the owner changes it is refused rather than moving the range.
		const print = fingerprint([
			site.timeZone,
			"preset" in body.range
				? ["preset", body.range.preset]
				: ["dates", body.range.from, body.range.to],
			body.mode,
			body.touch,
			filters.map((f) => [f.dimension, f.operator, f.values]),
		]);
		const cursor =
			body.cursor === undefined
				? null
				: decodeRevenueRowsCursor(deps.rowsCursorKey, body.cursor);
		if (
			body.cursor !== undefined &&
			(cursor === null ||
				cursor.site !== site.id ||
				cursor.fingerprint !== print)
		) {
			return c.json(
				errorBody("validation_failed", BAD_ROWS_CURSOR, c.get("requestId"), [
					"cursor",
				]),
				ERROR_STATUS.validation_failed,
			);
		}
		const asOf = cursor?.asOf ?? deps.now();
		const resolved = resolveRange(
			body.range as RangeRequest,
			site.timeZone,
			asOf,
		);
		if (!resolved.ok) return badRange(c);
		const answer = await guarded(c, async () => {
			const result = await deps.store.listRevenueRows({
				siteId: site.id,
				timeZone: site.timeZone,
				range: resolved.range,
				livemode: body.mode === "live",
				touch: body.touch,
				filters,
				baseCurrency: site.baseCurrency,
				asOf,
				limit: body.limit,
				after: cursor?.key ?? null,
			});
			const last = result.rows.at(-1);
			return {
				site_id: site.id,
				range: rangeBody(result, resolved.range, site.timeZone),
				as_of: asOf.toISOString(),
				livemode: body.mode === "live",
				touch: body.touch,
				rows: result.rows.map(rowBodyOf),
				limit: body.limit,
				next_cursor:
					result.hasMore && last !== undefined
						? encodeRevenueRowsCursor(deps.rowsCursorKey, {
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
}
