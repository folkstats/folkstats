import { z } from "zod";
import { isStorableText, MAX_SITE_KEY_LENGTH, userIdSchema } from "./event.js";
import { isCurrency } from "./site.js";

/**
 * The revenue event (#14): one movement of money, in a shape no provider
 * owns, so Stripe (#36) or a site's own billing system can report it to
 * `POST /v1/revenue` with a key that holds the `revenue` scope. One
 * definition, read by the server, the OpenAPI document, the CLI and the Node
 * SDK. See "The revenue event" in `docs/architecture.md`.
 *
 * A row is unique on the provider's money object and the kind of movement,
 * so a replay, or a second event about the same invoice, never counts twice.
 * A payment and a renewal are one kind. Refunds, disputes and their reversals are each their own.
 *
 * Amounts are whole numbers in the currency's minor unit, excluding tax, and
 * never negative. The type says which way the money went.
 *
 * Everything in it is written by the site's backend or a provider. The refs
 * are held to a pattern of letters, digits and four marks, so they cannot
 * carry markup. The user id is untrusted text like the user id of an event.
 */

export const REVENUE_TYPES = [
	"payment",
	"renewal",
	"refund",
	"refund_reversed",
	"dispute",
	"dispute_reversed",
] as const;
export type RevenueType = (typeof REVENUE_TYPES)[number];

/** The types that are about a payment and must name it. */
export const REVENUE_TYPES_WITH_PAYMENT: readonly RevenueType[] = [
	"refund",
	"refund_reversed",
	"dispute",
	"dispute_reversed",
];

export const PROVIDER_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;
/**
 * The longest ref, 255 characters. An assumption, not checked against a
 * provider. Stripe's ids are far shorter, and a site's own system may use a
 * longer composite id.
 */
export const MAX_REF_LENGTH = 255;
/** Letters, digits and `-_.:`, so `in_1Abc`, a UUID or `order:123` fit. */
export const REF_PATTERN = /^[A-Za-z0-9._:-]{1,255}$/;
/** The largest amount, the largest whole number JSON carries exactly. */
export const MAX_AMOUNT_MINOR = Number.MAX_SAFE_INTEGER;

/**
 * The earliest `occurred_at` taken, 2000-01-01T00:00:00Z (review of #14). A
 * time before it is a mistake, and with a customer ref it would pull the
 * customer's first time down for good. The table holds the same floor.
 */
export const MIN_REVENUE_TIME = "2000-01-01T00:00:00Z";
export const MIN_REVENUE_TIME_MS = Date.parse(MIN_REVENUE_TIME);
/**
 * How far ahead of the server's clock an `occurred_at` may be, five minutes,
 * for clocks that drift. The same allowance as the time of an identify proof
 * (`IDENTIFY_PROOF_AHEAD_MS`). A server event's time is replaced by the
 * server's when it is ahead (#73), but the time of money is not guessed, so a
 * revenue event past it is refused. The route checks it, because a schema
 * has no clock.
 */
export const REVENUE_TIME_AHEAD_MS = 5 * 60 * 1000;

/**
 * What the route answers. `stored` wrote the row. `duplicate` found the money
 * object holding everything the event says. `updated` found it and filled a
 * field it lacked, such as a settled amount a provider knows only later.
 */
export const REVENUE_OUTCOMES = ["stored", "duplicate", "updated"] as const;
export type RevenueOutcome = (typeof REVENUE_OUTCOMES)[number];

/** A visitor id as the server shows it, 16 bytes in lower case hex. */
export const VISITOR_ID_PATTERN = /^[0-9a-f]{32}$/;
/** A session id as the server makes it, a UUID in lower case. */
export const SESSION_ID_PATTERN =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Whether money was resolved to a first touch (#18), and when it was not,
 * which of the three kinds of unexplained money it is (#24). Every row is in
 * exactly one. Unexplained money is stored and counted all the same, as a
 * visible row.
 *
 * - `attributed`: a first touch was found, or copied from the payment or the
 *   customer.
 * - `before_install`: the payer's first money moved before the site started
 *   collecting.
 * - `no_web_session`: the money resolved to an account, and no session of
 *   that account started at or before the money.
 * - `unattributed`: everything else.
 */
export const ATTRIBUTION_STATES = [
	"attributed",
	"before_install",
	"no_web_session",
	"unattributed",
] as const;
export type AttributionState = (typeof ATTRIBUTION_STATES)[number];

/** The three kinds of unexplained money (#24), in the order they are decided. */
export const UNEXPLAINED_STATES = [
	"before_install",
	"no_web_session",
	"unattributed",
] as const satisfies readonly AttributionState[];

/**
 * How money was resolved (#18). `user` through the account's linked sessions,
 * `session` through the checkout session alone, `customer` copied from the
 * customer's snapshot, `payment` copied from the payment a refund or a
 * dispute is about.
 */
export const ATTRIBUTION_BASES = [
	"user",
	"session",
	"customer",
	"payment",
] as const;
export type AttributionBasis = (typeof ATTRIBUTION_BASES)[number];

/** True for an `occurred_at` the route takes at `now`. */
export function isRevenueTime(occurredAt: string, now: Date): boolean {
	const at = Date.parse(occurredAt);
	return (
		Number.isFinite(at) &&
		at >= MIN_REVENUE_TIME_MS &&
		at <= now.getTime() + REVENUE_TIME_AHEAD_MS
	);
}

const ref = (what: string) =>
	z
		.string()
		.regex(REF_PATTERN)
		.describe(
			`${what} 1 to 255 letters, digits and \`-_.:\`. Stored as text and shown as text.`,
		);

const amount = (what: string) =>
	z
		.int()
		.min(0)
		.max(MAX_AMOUNT_MINOR)
		.describe(
			`${what} A whole number in the currency's minor unit, such as cents, from 0 up. Never negative, because the type says which way the money went.`,
		);

const currency = (what: string) =>
	z
		.string()
		.refine(isCurrency)
		.describe(
			`${what} An ISO 4217 code in capitals that the server's runtime knows, such as EUR.`,
		);

export const revenueEventSchema = z
	.strictObject({
		site: z
			.string()
			.min(1)
			.max(MAX_SITE_KEY_LENGTH)
			.refine((value) => isStorableText(value))
			.describe("The site's public key, the one the tracker script uses."),
		provider: z
			.string()
			.regex(PROVIDER_PATTERN)
			.describe(
				"Who moved the money, such as `stripe`, or a word of your own for your own billing system. 1 to 32 lower case letters, digits and `_`, starting with a letter.",
			),
		provider_object_id: ref(
			"The provider's id of the money object, such as the invoice, the payment, the refund or the dispute. A second event about the same object and the same kind of movement may fill what the stored row lacks and never changes what it holds.",
		),
		type: z
			.enum(REVENUE_TYPES)
			.describe(
				"What the money did. `payment` is a first or one-off payment, `renewal` a later payment of a subscription, `refund` money given back, `refund_reversed` a refund returned, `dispute` money taken back by a dispute, and `dispute_reversed` a full or partial return of disputed funds. A payment and a renewal of one object are one movement.",
			),
		payment_object_id: ref(
			"The `provider_object_id` of the payment or renewal that a refund, a dispute or either reversal is about. Needed for those four types and refused for a payment or a renewal. A payment that is not stored yet is accepted, and the answer says so.",
		).optional(),
		occurred_at: z.iso
			.datetime({ offset: true })
			.refine((value) => Date.parse(value) >= MIN_REVENUE_TIME_MS)
			.describe(
				"When the money moved at the provider, as an ISO 8601 time with `Z` or an offset. From 2000-01-01T00:00:00Z up to five minutes ahead of the server's clock. Any other time is refused. A repeat about a stored money object never changes the stored time.",
			),
		amount_minor: amount("The amount, excluding tax."),
		amount_with_tax_minor: amount(
			"Optional. The amount with its tax, in `currency`, at least `amount_minor`. For a payment or a renewal it is the total the customer paid, which a provider's refund of that payment is scaled by (#265). For a refund, a dispute or a reversal it is stored beside `amount_minor`, which stays the amount without tax as sent. A repeat may give it where the stored row has none, and another value is a conflict.",
		).optional(),
		currency: currency("The currency of `amount_minor`."),
		settled_amount_minor: amount(
			"Optional. What the provider settled the amount as, in `settled_currency`. Give both or neither.",
		).optional(),
		settled_currency: currency(
			"Optional. The currency of `settled_amount_minor`. Give both or neither.",
		).optional(),
		livemode: z
			.boolean()
			.describe(
				"True for real money and false for test money. Required, so nothing is guessed. Live and test money are stored apart, and a read shows live money unless it asks for test money.",
			),
		customer_ref: ref(
			"Optional. The provider's id of the customer, which later payments and refunds of that customer share.",
		).optional(),
		subscription_ref: ref(
			"Optional. The provider's id of the subscription.",
		).optional(),
		product_ref: ref(
			"Optional. The provider's id of the product or price.",
		).optional(),
		user_id: userIdSchema.optional(),
		visitor_id: z
			.string()
			.regex(VISITOR_ID_PATTERN)
			.optional()
			.describe(
				"Optional. The visitor id of the checkout's session, 32 lower case hex characters, as the server made it for the page. Give it with `session_id` or not at all. Checked against the stored session and never stored itself.",
			),
		session_id: z
			.string()
			.regex(SESSION_ID_PATTERN)
			.optional()
			.describe(
				"Optional. The id of the checkout's session, a UUID in lower case, as the server made it for the page. Give it with `visitor_id` or not at all. The ids count only when they name a stored session of this site under that visitor id, and never when the visitor id is marked as shared. Ids that do not count are ignored, and the money is stored all the same.",
			),
	})
	.superRefine((value, context) => {
		if ((value.visitor_id === undefined) !== (value.session_id === undefined)) {
			context.addIssue({
				code: "custom",
				path: ["session_id"],
				message: "Give the visitor id and the session id together.",
			});
		}
		const needsPayment = REVENUE_TYPES_WITH_PAYMENT.includes(value.type);
		if (needsPayment !== (value.payment_object_id !== undefined)) {
			context.addIssue({
				code: "custom",
				path: ["payment_object_id"],
				message: "Needed for a refund, dispute or reversal, refused otherwise.",
			});
		}
		if (
			value.amount_with_tax_minor !== undefined &&
			value.amount_with_tax_minor < value.amount_minor
		) {
			context.addIssue({
				code: "custom",
				path: ["amount_with_tax_minor"],
				message: "The amount with tax is never below the amount without.",
			});
		}
		if (
			(value.settled_amount_minor === undefined) !==
			(value.settled_currency === undefined)
		) {
			context.addIssue({
				code: "custom",
				path: ["settled_currency"],
				message: "Give the settled amount and its currency together.",
			});
		}
	})
	.meta({
		id: "RevenueEvent",
		description:
			"One movement of money, in a shape no provider owns. Unknown keys are refused, so a misspelt money field is never dropped in silence.",
	});

export type RevenueEvent = z.infer<typeof revenueEventSchema>;

/**
 * The kind of movement a type is. A row is unique on it with the money
 * object, so a payment and a renewal of one invoice are one row, and a
 * dispute and its reversal are two.
 */
export function revenueMovement(type: RevenueType): string {
	return type === "renewal" ? "payment" : type;
}
