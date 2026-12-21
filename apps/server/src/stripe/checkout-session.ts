import {
	CHECKOUT_METADATA_KEYS,
	CHECKOUT_REF_PREFIX,
	CHECKOUT_SITE_METADATA_KEY,
	decodeCheckoutRef,
	REF_PATTERN,
	SESSION_ID_PATTERN,
	userIdSchema,
	VISITOR_ID_PATTERN,
} from "@folkstats/core";
import type { ExplicitIds } from "../store/revenue-store.js";
import type {
	StripeContext,
	StripeEvent,
	StripeMapping,
	StripeNoteReason,
} from "./handlers.js";
import { isStripeAmount, stripeMoney } from "./money.js";

/**
 * One-off checkout money (#36, the first slice). See "Checkout Sessions" in
 * `docs/stripe-notes.md`, every field read at
 * https://docs.stripe.com/api/checkout/sessions/object on 2026-12-10.
 *
 * - `checkout.session.completed` and
 *   `checkout.session.async_payment_succeeded` carry the session. A session
 *   in `payment` mode whose `payment_status` is `paid` is one payment,
 *   keyed on its `payment_intent`, which a refund names too (#265). A
 *   delayed payment method completes the session `unpaid` and reports the
 *   money later in `async_payment_succeeded`, so the row is written only
 *   when the money is paid, and once, whichever event carries it.
 * - A session in `subscription` mode is never money. Its money comes from
 *   its invoices (#264), so counting the session as well would count the
 *   first payment twice. A session in `setup` mode moves no money.
 * - The amount is `amount_total` less `total_details.amount_tax`, in the
 *   integration currency, which Adaptive Pricing leaves the session in.
 *   `amount_total` itself is kept as the amount with tax, which the
 *   payment's refunds are scaled by (#265).
 * - The session carries no line items, so no product is stored.
 * - `occurred_at` is the event's `created`, when the payment completed. It
 *   is never used to order anything. A second event about the same payment
 *   never changes the stored time.
 *
 * Names, emails, addresses, custom fields and every other free text of the
 * session are never read.
 */

export type Metadata = Readonly<Record<string, unknown>>;

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A metadata value, read from the map's own keys only. Null when absent, and
 * for an empty string, which in Stripe's metadata means no value.
 */
export function metadataValue(metadata: Metadata | null, key: string): unknown {
	if (metadata === null || !Object.hasOwn(metadata, key)) return null;
	const value = metadata[key];
	return value === "" ? null : value;
}

/** A Stripe id that the row's ref pattern takes, or undefined when it is malformed. */
export function ref(value: unknown): string | null | undefined {
	if (value === null || value === undefined) return null;
	return typeof value === "string" && REF_PATTERN.test(value)
		? value
		: undefined;
}

/**
 * True for a value shaped like a checkout ref of #54, whole or broken. It
 * starts with the ref's prefix and its separator once spaces around it are
 * trimmed, in any case. Such a
 * value is never read as an account id, and a broken one is noted.
 *
 * This keeps a value shaped like a ref from becoming an account id. It does
 * not make the page's `mm-ids` header safe to copy. A visitor can send any
 * text in that header, such as `acct_42`, and a backend that copies it raw
 * into the field the account id is read from turns it into a stored account
 * id. A backend passes the header through `checkoutIds` or
 * `decodeCheckoutRef`. A ref inside a longer value, such as an order number,
 * a space and a ref, stays an account id, because nothing can tell it from
 * a real one.
 */
export function looksLikeRef(value: unknown): boolean {
	return (
		typeof value === "string" &&
		value.trim().toLowerCase().startsWith(`${CHECKOUT_REF_PREFIX}_`)
	);
}

/** The checkout ids a ref of #54 holds, read by its own decoder, or null. */
export function decodeRef(value: unknown): ExplicitIds | null {
	if (typeof value !== "string") return null;
	const ids = decodeCheckoutRef(value);
	return ids === null
		? null
		: { visitorId: ids.visitor_id, sessionId: ids.session_id };
}

/**
 * The checkout ids, from the metadata of #54 or from a ref in
 * `client_reference_id`. Ids that cannot be used are left off and noted,
 * and the money is stored all the same, as `POST /v1/revenue` stores money
 * whose ids name no session.
 */
export function checkoutIds(
	metadata: Metadata | null,
	clientReference: unknown,
	notes: StripeNoteReason[],
): ExplicitIds | null {
	const visitor = metadataValue(metadata, CHECKOUT_METADATA_KEYS.visitor);
	const session = metadataValue(metadata, CHECKOUT_METADATA_KEYS.session);
	const fromRef = decodeRef(clientReference);
	if (fromRef === null && looksLikeRef(clientReference)) {
		// The form of a ref, broken. Its ids are not read, and it is noted.
		notes.push("stripe_checkout_ids_unusable");
	}
	let fromMetadata: ExplicitIds | null = null;
	if (visitor !== null || session !== null) {
		if (
			typeof visitor === "string" &&
			typeof session === "string" &&
			VISITOR_ID_PATTERN.test(visitor) &&
			SESSION_ID_PATTERN.test(session)
		) {
			fromMetadata = { visitorId: visitor, sessionId: session };
		} else {
			notes.push("stripe_checkout_ids_unusable");
			return null;
		}
	}
	if (fromMetadata !== null && fromRef !== null) {
		const same =
			fromMetadata.visitorId === fromRef.visitorId &&
			fromMetadata.sessionId === fromRef.sessionId;
		if (!same) {
			notes.push("stripe_checkout_ids_unusable");
			return null;
		}
	}
	return fromMetadata ?? fromRef;
}

/**
 * The account id from where the site's setting says, or null.
 *
 * A Payment Link takes `client_reference_id` from its URL, which anyone who
 * has the link can change (https://docs.stripe.com/payment-links/url-parameters,
 * checked 2026-12-10). An account id there is a stranger's claim, and a live
 * payment with an account id links the checkout session to that account
 * (#18). So it is never read from a session a Payment Link made, and is
 * noted as `stripe_user_id_from_link`. The metadata of a Payment Link is
 * set by the seller when the link is made, and is read.
 */
function accountId(
	context: StripeContext,
	metadata: Metadata | null,
	clientReference: unknown,
	paymentLink: unknown,
	notes: StripeNoteReason[],
): string | null {
	const { account_id_from: from, account_id_key: key } = context.settings;
	let value: unknown = null;
	if (from === "client_reference_id") {
		// A ref of #54 in the same field, whole or broken, is never an account.
		value = looksLikeRef(clientReference) ? null : clientReference;
		const fromLink = paymentLink !== null && paymentLink !== undefined;
		if (fromLink && value !== null && value !== undefined && value !== "") {
			notes.push("stripe_user_id_from_link");
			return null;
		}
	} else if (from === "checkout_metadata" && key !== null) {
		value = metadataValue(metadata, key);
	}
	return userIdFrom(value, notes);
}

/**
 * An account id held to the rules of a user id, or null. Stripe drops a
 * metadata key whose value is empty, and an empty `client_reference_id`
 * names nothing. Any other value that is not a user id is noted.
 */
export function userIdFrom(
	value: unknown,
	notes: StripeNoteReason[],
): string | null {
	if (value === null || value === undefined || value === "") return null;
	// A value shaped like a checkout ref is never an account id, from any
	// source (review of #264).
	if (looksLikeRef(value)) {
		notes.push("stripe_user_id_unusable");
		return null;
	}
	const parsed = userIdSchema.safeParse(value);
	if (!parsed.success) {
		notes.push("stripe_user_id_unusable");
		return null;
	}
	return parsed.data;
}

/**
 * A checkout this site counts as another site's or as untagged. On an
 * account several sites share, its payment's refunds reach this site too
 * and name nothing but the payment intent, so the site keeps that id
 * (#265), and a refund of it is counted and never waits for a payment that
 * will not come here. Refunds already held for it are dropped and counted.
 * It keeps the id before it drops, and a held refund reads the id again
 * after it is held, so the two at once never both miss each other.
 */
async function notOurs(
	context: StripeContext,
	session: Record<string, unknown>,
	reason: "stripe_other_site" | "stripe_untagged",
): Promise<StripeMapping> {
	const payment =
		session.mode === "payment" ? ref(session.payment_intent) : null;
	if (payment === null || payment === undefined) {
		return { kind: "counted", reason };
	}
	return countOtherPayment(context, payment, reason);
}

export async function countOtherPayment(
	context: StripeContext,
	payment: string,
	reason: "stripe_other_site" | "stripe_untagged" | "stripe_other_product",
): Promise<StripeMapping> {
	// A payment this site stores is never another's, also when its checkout
	// comes again after the site's settings changed (review of #265).
	const stored = await context.revenue.paymentStored({
		siteId: context.site.id,
		provider: "stripe",
		livemode: context.livemode,
		paymentObjectId: payment,
	});
	if (stored) return { kind: "counted", reason };
	await context.links.putOtherPayment(
		context.site.id,
		context.livemode,
		payment,
		context.now,
	);
	return {
		kind: "counted",
		reason,
		alsoCounted: await dropOtherMovements(context, payment),
	};
}

/** The invoice, its link and the movement can arrive together. Only the
 * handler that removed a hold counts it, under the movement's own reason. */
export async function dropOtherMovements(
	context: StripeContext,
	payment: string,
) {
	const key = {
		siteId: context.site.id,
		provider: "stripe",
		livemode: context.livemode,
		paymentObjectId: payment,
	};
	const refunds = await context.revenue.dropHeld({
		...key,
		types: ["refund", "refund_reversed"],
	});
	const disputes = await context.revenue.dropHeld({
		...key,
		types: ["dispute", "dispute_reversed"],
	});
	return [
		...Array.from(
			{ length: refunds },
			() => "stripe_refund_other_site" as const,
		),
		...Array.from(
			{ length: disputes },
			() => "stripe_dispute_other_site" as const,
		),
	];
}

/** `checkout.session.completed` and `checkout.session.async_payment_succeeded`. */
export async function mapCheckoutSession(
	event: StripeEvent,
	context: StripeContext,
): Promise<StripeMapping> {
	const session = event.object;
	if (session.object !== "checkout.session") {
		return { kind: "counted", reason: "stripe_unmappable" };
	}
	const rawMetadata = session.metadata ?? null;
	if (rawMetadata !== null && !isRecord(rawMetadata)) {
		return { kind: "counted", reason: "stripe_unmappable" };
	}
	const metadata: Metadata | null = rawMetadata;
	// The site tag chooses among sites and never grants anything. The row,
	// if any, is still written only for the site that verified the event.
	const tag = metadataValue(metadata, CHECKOUT_SITE_METADATA_KEY);
	if (tag !== null && tag !== context.site.siteKey) {
		return await notOurs(context, session, "stripe_other_site");
	}
	if (tag === null && context.settings.require_site_tag) {
		return await notOurs(context, session, "stripe_untagged");
	}
	if (session.mode === "subscription") {
		return await mapSubscriptionCheckout(event, context, session, metadata);
	}
	// A one-off checkout carries no lines, so a site that names its products
	// cannot tell it is its own without the tag (#264).
	if (tag === null && context.settings.products.length > 0) {
		return await notOurs(context, session, "stripe_untagged");
	}
	if (session.mode !== "payment") {
		return session.mode === "setup"
			? { kind: "counted", reason: "stripe_no_money" }
			: { kind: "counted", reason: "stripe_unmappable" };
	}
	if (session.payment_status === "unpaid") {
		return { kind: "counted", reason: "stripe_unpaid" };
	}
	if (session.payment_status === "no_payment_required") {
		return { kind: "counted", reason: "stripe_no_money" };
	}
	if (session.payment_status !== "paid") {
		return { kind: "counted", reason: "stripe_unmappable" };
	}
	const paymentIntent = ref(session.payment_intent);
	if (paymentIntent === null || paymentIntent === undefined) {
		return { kind: "counted", reason: "stripe_unmappable" };
	}
	const total = session.amount_total;
	const details = session.total_details;
	if (!isStripeAmount(total) || !isRecord(details)) {
		return { kind: "counted", reason: "stripe_unmappable" };
	}
	const tax = details.amount_tax;
	if (!isStripeAmount(tax) || tax > total) {
		return { kind: "counted", reason: "stripe_unmappable" };
	}
	const money = stripeMoney(total - tax, session.currency);
	if (!money.ok) return { kind: "counted", reason: money.reason };
	// The total with tax, which a refund of this payment is scaled by (#265).
	const withTax = stripeMoney(total, session.currency);
	const customer = ref(session.customer);
	if (customer === undefined) {
		return { kind: "counted", reason: "stripe_unmappable" };
	}
	const notes: StripeNoteReason[] = [];
	const clientReference = session.client_reference_id ?? null;
	const userId = accountId(
		context,
		metadata,
		clientReference,
		session.payment_link ?? null,
		notes,
	);
	const explicitIds = checkoutIds(metadata, clientReference, notes);
	return {
		kind: "rows",
		rows: [
			{
				providerObjectId: paymentIntent,
				type: "payment",
				paymentObjectId: null,
				occurredAt: new Date(event.created * 1000),
				amountMinor: money.amountMinor,
				amountWithTaxMinor: withTax.ok ? withTax.amountMinor : null,
				currency: money.currency,
				settledAmountMinor: null,
				settledCurrency: null,
				customerRef: customer,
				subscriptionRef: null,
				productRef: null,
				userId,
				explicitIds,
			},
		],
		notes,
		// A payment counted as another site's or untagged before the site's
		// settings changed is this site's now, so it is forgotten as another's
		// once it is stored (review of #265).
		cleanup: () =>
			context.links.deleteOtherPayment(
				context.site.id,
				context.livemode,
				paymentIntent,
			),
	};
}

/**
 * A checkout in `subscription` mode (#264). It moves no money, because its
 * money comes on the subscription's invoices, so counting it too would count
 * the first payment twice. It keeps its account id and checkout ids for the
 * subscription's first invoice, which carries neither, keyed on
 * `subscription` (D6, decided on the agent's recommendation on 2026-12-10,
 * the owner can overrule). When the first invoice is stored already, it
 * sends that row again with them, and the revenue store's repeat fills what
 * the row lacks. It keeps the link before it reads the row, and the invoice
 * writes its row before it reads the link again, so two events at once
 * never both miss each other.
 *
 * Its `client_reference_id` is never read as an account id. A pricing table
 * sells subscriptions and takes that value from an attribute of the page,
 * which anyone can change, and nothing in the session says a pricing table
 * made it (https://docs.stripe.com/payments/checkout/pricing-table, checked
 * 2026-12-10). A ref of #54 there is still read as the checkout ids, which
 * count only when they name a stored session.
 */
async function mapSubscriptionCheckout(
	event: StripeEvent,
	context: StripeContext,
	session: Record<string, unknown>,
	metadata: Metadata | null,
): Promise<StripeMapping> {
	const subscription = ref(session.subscription);
	if (subscription === null || subscription === undefined) {
		return { kind: "counted", reason: "stripe_unmappable" };
	}
	const notes: StripeNoteReason[] = [];
	const clientReference = session.client_reference_id ?? null;
	const { account_id_from: from, account_id_key: key } = context.settings;
	let userId: string | null = null;
	if (from === "client_reference_id") {
		if (
			!looksLikeRef(clientReference) &&
			clientReference !== null &&
			clientReference !== ""
		) {
			notes.push("stripe_user_id_from_page");
		}
	} else if (from === "checkout_metadata" && key !== null) {
		userId = userIdFrom(metadataValue(metadata, key), notes);
	}
	const explicitIds = checkoutIds(metadata, clientReference, notes);
	const counted = {
		kind: "counted" as const,
		reason: "stripe_subscription_checkout" as const,
		notes,
	};
	if (userId === null && explicitIds === null) return counted;
	await context.links.putSubscriptionCheckout(
		context.site.id,
		context.livemode,
		subscription,
		{ userId, explicitIds },
		context.now,
	);
	const stored = await context.revenue.findSubscriptionPayment(
		context.site.id,
		"stripe",
		context.livemode,
		subscription,
	);
	if (stored === null) return counted;
	void event;
	return {
		kind: "rows",
		// The first payment holds what the link said once this is written, so
		// the link is deleted then (review of #264).
		cleanup: () =>
			context.links.deleteSubscriptionCheckout(
				context.site.id,
				context.livemode,
				subscription,
			),
		rows: [
			{
				providerObjectId: stored.providerObjectId,
				type: stored.type,
				paymentObjectId: stored.paymentObjectId,
				occurredAt: stored.occurredAt,
				amountMinor: stored.amountMinor,
				amountWithTaxMinor: stored.amountWithTaxMinor,
				currency: stored.currency,
				settledAmountMinor: stored.settledAmountMinor,
				settledCurrency: stored.settledCurrency,
				customerRef: stored.customerRef,
				subscriptionRef: stored.subscriptionRef,
				productRef: stored.productRef,
				userId: userId ?? stored.userId,
				explicitIds,
			},
		],
		notes,
	};
}

/**
 * `checkout.session.async_payment_failed`. A delayed payment that failed is
 * no money. It is counted for the site it names, so a person sees it.
 */
export function mapFailedCheckoutPayment(
	event: StripeEvent,
	context: StripeContext,
): StripeMapping {
	const session = event.object;
	if (session.object !== "checkout.session") {
		return { kind: "counted", reason: "stripe_unmappable" };
	}
	const metadata = isRecord(session.metadata) ? session.metadata : null;
	const tag = metadataValue(metadata, CHECKOUT_SITE_METADATA_KEY);
	if (tag !== null && tag !== context.site.siteKey) {
		return { kind: "counted", reason: "stripe_other_site" };
	}
	if (tag === null && context.settings.require_site_tag) {
		return { kind: "counted", reason: "stripe_untagged" };
	}
	return { kind: "counted", reason: "stripe_payment_failed" };
}
