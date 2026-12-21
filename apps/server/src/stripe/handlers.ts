import type { StripeSettings } from "@folkstats/core";
import type { NewRevenueEvent, RevenueStore } from "../store/revenue-store.js";
import type { Site } from "../store/site-store.js";
import type { StripeLinkStore } from "../store/stripe-link-store.js";
import {
	mapCheckoutSession,
	mapFailedCheckoutPayment,
} from "./checkout-session.js";
import { mapDisputeFunds } from "./dispute.js";
import { mapPaidInvoice } from "./invoice.js";
import { mapInvoicePayment } from "./invoice-payment.js";
import { mapRefund } from "./refund.js";

/**
 * The handlers of verified Stripe events, by event type (#29, #36). The
 * webhook route verifies the signature, the timestamp, the mode and the API
 * version, and only then looks up the event's type here.
 *
 * A handler maps one event to what it means. That is either rows of money,
 * which may be none, or a reason for counting the event without a new money
 * object. It may note beside its rows something it left off them, such
 * as an account id it could not use. A handler may keep the subscription's
 * checkout (#264) or link a payment to an invoice, which can release or
 * rehold existing movements (#336). The route
 * checks every row against the schema of `POST /v1/revenue` and writes it
 * through the same function that route uses (`revenue-write.ts`), so money
 * from Stripe and money from a site's backend are attributed and linked by
 * the same rules.
 *
 * The route sets the site, the provider `stripe`, the event's `livemode`
 * and the time received. Rows are unique on the money object (#14), so a
 * replay, a retry and the second event object Stripe sometimes makes for
 * one change write nothing twice, and a handler needs no memory of the
 * events it has seen.
 *
 * Everything in `object` was written by Stripe's account holder and their
 * customers. It is untrusted text, even in a correctly signed event. A
 * handler checks every field it reads, keeps only what the neutral row has
 * a field for, and never puts one in a log line, a URL, a query built by
 * hand or the config. A handler must not throw for any shape of event, so
 * that no event can make the route answer 500. Only a failed write may.
 */

/** A verified snapshot event, as the route hands it on. */
export interface StripeEvent {
	id: string;
	type: string;
	livemode: boolean;
	/** Seconds since the epoch. Never used to order events, see the notes. */
	created: number;
	apiVersion: string;
	/** `data.object`, untrusted. */
	object: Record<string, unknown>;
}

/**
 * What a handler is given besides the event (#36). #264 and #265 add the
 * stores they read here, so a handler never reaches for a global.
 */
export interface StripeContext {
	/**
	 * The site whose webhook address and signing secret verified the event.
	 * Rows are only ever written for it.
	 */
	site: Site;
	/** The event's mode, already checked against the secret's. */
	livemode: boolean;
	/** The site's `stripe` setting, with its defaults. */
	settings: StripeSettings;
	/** The site's lookback window in days (#18). */
	lookbackDays: number;
	/** The server's clock when the event arrived. */
	now: Date;
	/** What subscriptions' checkouts said (#264). */
	links: StripeLinkStore;
	/**
	 * The stored first payment of a subscription (#264), read only, and the
	 * refunds held for a payment, which a handler may drop when the payment
	 * is another site's (#265).
	 */
	revenue: Pick<
		RevenueStore,
		| "findSubscriptionPayment"
		| "dropHeld"
		| "paymentStored"
		| "paymentTarget"
		| "linkPayment"
	>;
}

/** A revenue row a handler returns. The route fills in the rest. */
export type StripeRevenueRow = Omit<
	NewRevenueEvent,
	"siteId" | "provider" | "livemode" | "receivedAt"
>;

/** Why a handler wrote nothing for an event it takes (`packages/core/src/drops.ts`). */
export type StripeCountReason =
	| "stripe_unpaid"
	| "stripe_payment_failed"
	| "stripe_no_money"
	| "stripe_other_site"
	| "stripe_untagged"
	| "stripe_unmappable"
	| "stripe_currency_unclear"
	| "stripe_not_subscription_invoice"
	| "stripe_unmapped_invoice_reason"
	| "stripe_other_product"
	| "stripe_subscription_checkout"
	| "stripe_invoice_payment"
	| "stripe_refund_not_succeeded"
	| "stripe_refund_other_site"
	| "stripe_dispute_inquiry"
	| "stripe_dispute_reinstated_unclear"
	| "stripe_dispute_other_site";

/** What a handler left off a row it returns. Counted beside the row, never instead of it. */
export type StripeNoteReason =
	| "stripe_user_id_unusable"
	| "stripe_user_id_from_link"
	| "stripe_user_id_from_page"
	| "stripe_checkout_ids_unusable";

export type StripeMapping =
	| {
			kind: "rows";
			rows: readonly StripeRevenueRow[];
			notes?: readonly StripeNoteReason[];
			/**
			 * Rows worked out only after `rows` were written (#264). The first
			 * invoice of a subscription writes its row and then reads its
			 * checkout's link again, so an invoice and a checkout that arrive at
			 * once never both miss each other. Each row it gives is written by
			 * the same checks and the same write.
			 */
			afterWrite?: () => Promise<readonly StripeRevenueRow[]>;
			/**
			 * Run last, once every row was written with no conflict (review of
			 * #264). A subscription's link is deleted here once its first
			 * payment holds what it said, so it is never kept longer than needed.
			 */
			cleanup?: () => Promise<void>;
			/**
			 * Run when a row was held aside for its payment instead of written
			 * (#265, #337). A refund or dispute checks again for a foreign
			 * checkout. Only the handler that deleted the held row counts it.
			 * Return null while held, a drop reason if this handler deleted it,
			 * or already_counted if the checkout got there first.
			 */
			afterHold?: () => Promise<StripeCountReason | "already_counted" | null>;
	  }
	| {
			kind: "counted";
			reason: StripeCountReason;
			/** Notes beside a counted event that kept something, such as a link. */
			notes?: readonly StripeNoteReason[];
			/**
			 * More reasons counted beside it, one for each, such as the held
			 * refunds a checkout of another site's payment dropped (#265).
			 */
			alsoCounted?: readonly (
				| StripeCountReason
				| "revenue_held_refund_stored"
			)[];
	  };

export type StripeHandler = (
	event: StripeEvent,
	context: StripeContext,
) => StripeMapping | Promise<StripeMapping>;

export type StripeHandlers = Readonly<Record<string, StripeHandler>>;

/**
 * The production table. One-off checkout money (#36), subscription money
 * with the checkout that starts it (#264), and refunds (#265) and disputes (#337).
 * A subscription's refund or dispute waits for its invoice and the
 * `invoice_payment.paid` link (#336). Failed and canceled refunds
 * write a pair (#338). `invoice.payment_succeeded`
 * is not taken, because `invoice.paid` carries the same money and also fires
 * for an invoice marked paid. #42 subscribes an endpoint to exactly the
 * keys of this table.
 */
export const STRIPE_HANDLERS: StripeHandlers = Object.freeze({
	"checkout.session.completed": mapCheckoutSession,
	"checkout.session.async_payment_succeeded": mapCheckoutSession,
	"checkout.session.async_payment_failed": mapFailedCheckoutPayment,
	"invoice.paid": mapPaidInvoice,
	"invoice_payment.paid": mapInvoicePayment,
	"charge.dispute.funds_withdrawn": mapDisputeFunds,
	"charge.dispute.funds_reinstated": mapDisputeFunds,
	"refund.created": mapRefund,
	"refund.updated": mapRefund,
	"refund.failed": mapRefund,
});

/**
 * The event types a site's endpoint at Stripe subscribes to (#42), which are
 * the keys of the handler table and nothing else, in code point order. There
 * is no second list. A type cannot be subscribed with no handler, where its
 * events would be answered 200 `ignored` and never sent again, and a type
 * cannot be handled without being subscribed. When a slice of the mapping
 * adds a handler (#265), the set grows with it, `doctor` fails every endpoint
 * that still has the older set, and `folkstats stripe connect` run
 * again updates the endpoint and keeps its secret.
 */
export function stripeEventTypes(handlers: StripeHandlers): string[] {
	return Object.keys(handlers).sort();
}

/** True when two lists of event types hold the same types, each once. */
export function sameEventTypes(
	a: readonly string[],
	b: readonly string[],
): boolean {
	const left = new Set(a);
	const right = new Set(b);
	if (left.size !== a.length || right.size !== b.length) return false;
	if (left.size !== right.size) return false;
	for (const type of left) if (!right.has(type)) return false;
	return true;
}

/** The handler of a type, read from the table's own keys only, never from its prototype. */
export function handlerFor(
	handlers: StripeHandlers,
	type: string,
): StripeHandler | null {
	return Object.hasOwn(handlers, type) ? (handlers[type] ?? null) : null;
}
