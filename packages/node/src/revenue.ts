/**
 * Revenue events in the Node SDK (#14). `client.revenue` sends one movement
 * of money to `POST /v1/revenue` with a key that holds the `revenue` scope.
 *
 * The SDK has no runtime dependency, so it cannot import the schema in
 * `packages/core`. It maps the fields one to one and leaves most checks to
 * the server, which refuses a bad event with 400 and writes nothing. An
 * amount that is not a whole number is refused here, because it could not be
 * written or could only be refused.
 * `revenue.test.ts` holds the mapping against the schema, so every field of
 * the route has a field here and nothing more.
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

export interface RevenueEventInput {
	/** Who moved the money, such as `stripe`, or a word for your own billing system. */
	provider: string;
	/**
	 * The provider's id of the invoice, payment, refund or dispute. The server
	 * writes one row for it, so a retry is safe.
	 */
	providerObjectId: string;
	type: RevenueType;
	/** For a refund, a dispute or either reversal, the `providerObjectId` of the payment. */
	paymentObjectId?: string;
	/** When the money moved, a `Date` or an ISO time with `Z` or an offset. */
	occurredAt: Date | string;
	/** A whole number in the currency's minor unit, such as cents, excluding tax. Never negative. */
	amountMinor: number;
	/**
	 * The amount with tax, at least `amountMinor` (#265). For a payment, the
	 * total a provider's refunds of it are scaled by. For a refund, stored
	 * beside `amountMinor`, which the server never scales.
	 */
	amountWithTaxMinor?: number;
	/** An ISO 4217 code in capitals, such as `EUR`. */
	currency: string;
	/** What the provider settled it as. Give both or neither. */
	settledAmountMinor?: number;
	settledCurrency?: string;
	/** True for real money, false for test money. Required, so nothing is guessed. */
	livemode: boolean;
	customerRef?: string;
	subscriptionRef?: string;
	productRef?: string;
	/** Your own id for the account that paid. */
	userId?: string;
	/**
	 * The visitor id and the session id of the checkout's session, as the
	 * server made them for the page (#18). Give both or neither. They count
	 * only when they name a stored session of the site, and never when the
	 * visitor id is marked as shared.
	 */
	visitorId?: string;
	sessionId?: string;
	/** Another site's public key, in place of the client's `site`. */
	site?: string;
}

/** What the server answered for a revenue event. */
export const REVENUE_OUTCOMES = ["stored", "duplicate", "updated"] as const;
export type RevenueOutcome = (typeof REVENUE_OUTCOMES)[number];

/** Why a revenue event was not stored, or got no answer. */
export type RevenueFailure =
	/** The client's options are not usable. Nothing was sent. */
	| "invalid_options"
	/**
	 * The event was not an object, its time was not a time, an amount was not
	 * a whole number, or it could not be written as JSON. Nothing was sent, and
	 * sending it again cannot help.
	 */
	| "invalid_event"
	/**
	 * The server holds this money object and the event says something else
	 * about it, a different type, amount, currency or payment, or a settled
	 * pair, `userId`, `customerRef` or `subscriptionRef` other than the one
	 * stored. Nothing was written. `status` is 409.
	 */
	| "conflict"
	/** The request ran past `timeoutMs`. It may have been stored. Send it again. */
	| "timeout"
	/** No answer: the connection was refused or reset, or the answer was not HTTP. */
	| "network"
	/** The server answered 5xx, 408 or 429. Not retried. Send it again. */
	| "server_error"
	/** The server refused the event, such as with 400, 401, 403 or 404, or a redirect. */
	| "refused"
	/** A 2xx answer without an outcome the SDK knows. */
	| "bad_answer";

/**
 * Whether the stored money is attributed, and how (#18), as the server
 * answered it. Money with no touches is one of three kinds (#24). The
 * touches are never in the answer of a write.
 */
export interface RevenueAttribution {
	state: "attributed" | "before_install" | "no_web_session" | "unattributed";
	basis: "user" | "session" | "customer" | "payment" | null;
}

export interface RevenueResult {
	outcome: RevenueOutcome | RevenueFailure;
	/** For a refund, a dispute or a reversal: whether its payment is stored. */
	paymentKnown?: boolean;
	/**
	 * For a stored, updated or duplicate event: the row's attribution as the
	 * server answered it, or null for a row stored before attribution
	 * existed.
	 */
	attribution?: RevenueAttribution | null;
	/** The status of the answer, for `conflict`, `server_error` and `refused`. */
	status?: number;
}

/** The event as `POST /v1/revenue` takes it, or null for one that cannot be sent. Never throws. */
export function toRevenueWire(
	event: RevenueEventInput,
	site: string,
): Record<string, unknown> | null {
	try {
		if (typeof event !== "object" || event === null) return null;
		// A BigInt, a fraction or NaN is no amount the server takes, and a
		// BigInt would throw in JSON.stringify and read as a network failure.
		if (!Number.isInteger(event.amountMinor)) return null;
		for (const optional of [
			event.settledAmountMinor,
			event.amountWithTaxMinor,
		]) {
			if (optional !== undefined && !Number.isInteger(optional)) return null;
		}
		let occurredAt: unknown = event.occurredAt;
		if (occurredAt instanceof Date) {
			if (Number.isNaN(occurredAt.getTime())) return null;
			occurredAt = occurredAt.toISOString();
		}
		const wire: Record<string, unknown> = {
			site: event.site ?? site,
			provider: event.provider,
			provider_object_id: event.providerObjectId,
			type: event.type,
			occurred_at: occurredAt,
			amount_minor: event.amountMinor,
			currency: event.currency,
			livemode: event.livemode,
		};
		const optional: [string, unknown][] = [
			["payment_object_id", event.paymentObjectId],
			["amount_with_tax_minor", event.amountWithTaxMinor],
			["settled_amount_minor", event.settledAmountMinor],
			["settled_currency", event.settledCurrency],
			["customer_ref", event.customerRef],
			["subscription_ref", event.subscriptionRef],
			["product_ref", event.productRef],
			["user_id", event.userId],
			["visitor_id", event.visitorId],
			["session_id", event.sessionId],
		];
		for (const [key, value] of optional) {
			if (value !== undefined) wire[key] = value;
		}
		return wire;
	} catch {
		// A getter that throws, a proxy, anything odd: nothing is sent.
		return null;
	}
}

/** The outcome of a 2xx answer, or `bad_answer`. */
export function revenueAnswerOf(answer: unknown): RevenueResult {
	const {
		outcome,
		payment_known: known,
		attribution,
	} = (answer as {
		outcome?: unknown;
		payment_known?: unknown;
		attribution?: unknown;
	} | null) ?? {};
	if (!(REVENUE_OUTCOMES as readonly unknown[]).includes(outcome)) {
		return { outcome: "bad_answer" };
	}
	return {
		outcome: outcome as RevenueOutcome,
		...(typeof known === "boolean" ? { paymentKnown: known } : {}),
		// Passed on as the server sent it, an object or null.
		...(attribution === null ||
		(typeof attribution === "object" && attribution !== undefined)
			? { attribution: attribution as RevenueAttribution | null }
			: {}),
	};
}
