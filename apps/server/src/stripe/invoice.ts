import { CHECKOUT_SITE_METADATA_KEY, type RevenueType } from "@folkstats/core";
import type { ExplicitIds } from "../store/revenue-store.js";
import {
	checkoutIds,
	countOtherPayment,
	isRecord,
	type Metadata,
	metadataValue,
	ref,
	userIdFrom,
} from "./checkout-session.js";
import type {
	StripeContext,
	StripeEvent,
	StripeMapping,
	StripeNoteReason,
	StripeRevenueRow,
} from "./handlers.js";
import { isStripeAmount, stripeMoney } from "./money.js";

/**
 * Subscription money (#264). See "Invoices" in `docs/stripe-notes.md`, every
 * field read at https://docs.stripe.com/api/invoices/object on 2026-12-10.
 *
 * - `invoice.paid` for an invoice whose `parent` is a subscription is one row
 *   keyed on the invoice. `billing_reason` alone gives its type, so one
 *   invoice gets one type in every delivery and every order.
 *   `subscription_create` is a `payment`, and `subscription_cycle`,
 *   `subscription_update`, `subscription_threshold` and `subscription` (from
 *   before May 2018) are a `renewal`. Any other reason is counted.
 * - An invoice with no subscription parent is counted, never stored (D7,
 *   decided on the agent's recommendation on 2026-12-10, the owner can
 *   overrule). A one-off Checkout payment with invoice creation on makes
 *   one, and its money is the session's row, keyed on the payment intent.
 * - The amount is `total_excluding_tax` (D8, decided the same way). A
 *   zero-amount invoice, as in a trial, is stored with 0.
 * - `total` is kept as the amount with tax, which a refund of the invoice is
 *   scaled by through the payment link (#336). A
 *   total that is missing or below the amount leaves it out, and the money
 *   is stored all the same.
 * - `occurred_at` is `status_transitions.paid_at`, the same in every event
 *   about the invoice.
 * - The account id and the checkout ids go on the first payment only. A
 *   renewal finds its customer and inherits the customer's snapshot (#18),
 *   so it carries neither. They come from the subscription's metadata, which
 *   the invoice carries as `parent.subscription_details.metadata`, and else
 *   from what the subscription's checkout said, kept by the checkout's event.
 * - The site is the one the subscription's `mm_site` names, else the one
 *   whose products a line names, else the site the event was sent to unless
 *   it requires the tag. A row is only ever written for the site whose
 *   webhook address and signing secret verified the event.
 *
 * The customer's email and name, the lines' descriptions and every other
 * free text of the invoice are never read.
 */

const TYPE_OF_REASON: Readonly<Record<string, RevenueType>> = Object.freeze({
	subscription_create: "payment",
	subscription_cycle: "renewal",
	subscription_update: "renewal",
	subscription_threshold: "renewal",
	subscription: "renewal",
});

/**
 * Billing reasons of real money on a subscription's invoice that are neither
 * its first payment nor a renewal by Stripe's own words (review of #264): an
 * invoice made by hand, by a quote, or for pending invoice items. Whether one
 * is a payment or a renewal is not settled by the documentation, so it is
 * counted where a person sees it, and is on the owner's list (#267).
 */
const UNMAPPED_REASONS: readonly string[] = [
	"manual",
	"quote_accept",
	"automatic_pending_invoice_item_invoice",
];

interface LineIds {
	prices: string[];
	products: string[];
}

/** The price and product ids of the lines the invoice carries. */
function lineIds(lines: unknown): LineIds {
	const out: LineIds = { prices: [], products: [] };
	if (!isRecord(lines) || !Array.isArray(lines.data)) return out;
	for (const line of lines.data) {
		if (!isRecord(line) || !isRecord(line.pricing)) continue;
		const details = line.pricing.price_details;
		if (!isRecord(details)) continue;
		const price = ref(details.price);
		const product = ref(details.product);
		if (typeof price === "string") out.prices.push(price);
		if (typeof product === "string") out.products.push(product);
	}
	return out;
}

/** `invoice.paid`. */
export async function mapPaidInvoice(
	event: StripeEvent,
	context: StripeContext,
): Promise<StripeMapping> {
	const invoice = event.object;
	if (invoice.object !== "invoice") {
		return { kind: "counted", reason: "stripe_unmappable" };
	}
	const parent = invoice.parent ?? null;
	if (parent === null) {
		return { kind: "counted", reason: "stripe_not_subscription_invoice" };
	}
	if (!isRecord(parent)) {
		return { kind: "counted", reason: "stripe_unmappable" };
	}
	if (parent.type !== "subscription_details") {
		return typeof parent.type === "string"
			? { kind: "counted", reason: "stripe_not_subscription_invoice" }
			: { kind: "counted", reason: "stripe_unmappable" };
	}
	const details = parent.subscription_details;
	if (!isRecord(details)) {
		return { kind: "counted", reason: "stripe_unmappable" };
	}
	const subscription = ref(details.subscription);
	if (subscription === null || subscription === undefined) {
		return { kind: "counted", reason: "stripe_unmappable" };
	}
	const rawMetadata = details.metadata ?? null;
	if (rawMetadata !== null && !isRecord(rawMetadata)) {
		return { kind: "counted", reason: "stripe_unmappable" };
	}
	const metadata: Metadata | null = rawMetadata;
	const lines = lineIds(invoice.lines);
	// The site tag and the products choose among sites and never grant
	// anything. The row is still written only for the site that verified it.
	const tag = metadataValue(metadata, CHECKOUT_SITE_METADATA_KEY);
	const { products, require_site_tag: requireTag } = context.settings;
	// A subscription that is not this site's leaves no link of its own here
	// (review of #264): the checkout's account id and ids are deleted.
	const notOurs = async (
		reason: "stripe_other_site" | "stripe_other_product" | "stripe_untagged",
	): Promise<StripeMapping> => {
		await context.links.deleteSubscriptionCheckout(
			context.site.id,
			context.livemode,
			subscription,
		);
		const id = ref(invoice.id);
		return id
			? countOtherPayment(context, id, reason)
			: { kind: "counted", reason };
	};
	if (tag !== null) {
		if (tag !== context.site.siteKey) return await notOurs("stripe_other_site");
	} else if (requireTag) {
		// A site that requires the tag never takes untagged money, whatever
		// else its setting says (review of #264).
		return await notOurs("stripe_untagged");
	} else if (products.length > 0) {
		const named = [...lines.prices, ...lines.products].some((id) =>
			products.includes(id),
		);
		if (!named) return await notOurs("stripe_other_product");
	}
	const reason = invoice.billing_reason;
	if (typeof reason === "string" && UNMAPPED_REASONS.includes(reason)) {
		return { kind: "counted", reason: "stripe_unmapped_invoice_reason" };
	}
	const type =
		typeof reason === "string" && Object.hasOwn(TYPE_OF_REASON, reason)
			? TYPE_OF_REASON[reason]
			: undefined;
	if (type === undefined || invoice.status !== "paid") {
		return { kind: "counted", reason: "stripe_unmappable" };
	}
	const id = ref(invoice.id);
	const transitions = invoice.status_transitions;
	const paidAt = isRecord(transitions) ? transitions.paid_at : null;
	if (
		id === null ||
		id === undefined ||
		!isStripeAmount(paidAt) ||
		paidAt === 0
	) {
		return { kind: "counted", reason: "stripe_unmappable" };
	}
	const amount = invoice.total_excluding_tax;
	if (!isStripeAmount(amount)) {
		return { kind: "counted", reason: "stripe_unmappable" };
	}
	const money = stripeMoney(amount, invoice.currency);
	if (!money.ok) return { kind: "counted", reason: money.reason };
	const total = invoice.total;
	const withTax =
		isStripeAmount(total) && total >= amount
			? stripeMoney(total, invoice.currency)
			: null;
	const customer = ref(invoice.customer);
	if (customer === undefined) {
		return { kind: "counted", reason: "stripe_unmappable" };
	}
	const row: StripeRevenueRow = {
		providerObjectId: id,
		type,
		paymentObjectId: null,
		occurredAt: new Date(paidAt * 1000),
		amountMinor: money.amountMinor,
		amountWithTaxMinor: withTax?.ok === true ? withTax.amountMinor : null,
		currency: money.currency,
		settledAmountMinor: null,
		settledCurrency: null,
		customerRef: customer,
		subscriptionRef: subscription,
		productRef: lines.prices[0] ?? lines.products[0] ?? null,
		userId: null,
		explicitIds: null,
	};
	const forgetOther = () =>
		context.links.deleteOtherPayment(context.site.id, context.livemode, id);
	if (type === "renewal")
		return { kind: "rows", rows: [row], cleanup: forgetOther };

	// The first payment. Its own subscription metadata first.
	const notes: StripeNoteReason[] = [];
	const { account_id_from: from, account_id_key: key } = context.settings;
	const ownUser =
		from === "subscription_metadata" && key !== null
			? userIdFrom(metadataValue(metadata, key), notes)
			: null;
	const ownIds = checkoutIds(metadata, null, notes);
	// With `checkout_metadata` the account comes only through the checkout.
	// While its link is not here, the invoice resolves on none of its own ids
	// either, so it never resolves on its ids alone before the account comes
	// (review of #264). Then both orders end the same. It hands them to the
	// store to hold aside instead (#277). The checkout's fill uses the held
	// session with the account, and a checkout that never comes leaves the
	// pass to resolve the row on it once the hold ends.
	const waitsForCheckout = from === "checkout_metadata";
	const fill = (
		link: {
			userId: string | null;
			explicitIds: ExplicitIds | null;
		} | null,
	): StripeRevenueRow => ({
		...row,
		userId: ownUser ?? link?.userId ?? null,
		explicitIds: ownIds ?? link?.explicitIds ?? null,
	});
	const read = () =>
		context.links.getSubscriptionCheckout(
			context.site.id,
			context.livemode,
			subscription,
		);
	const forget = () =>
		context.links.deleteSubscriptionCheckout(
			context.site.id,
			context.livemode,
			subscription,
		);
	const link = await read();
	if (link !== null) {
		// The row holds what the link said, so the link is deleted once it is
		// written.
		return {
			kind: "rows",
			rows: [fill(link)],
			notes,
			cleanup: async () => {
				await forgetOther();
				await forget();
			},
		};
	}
	const first: StripeRevenueRow = waitsForCheckout
		? { ...row, userId: ownUser, explicitIds: null, heldIds: ownIds }
		: fill(null);
	let used = false;
	return {
		kind: "rows",
		rows: [first],
		notes,
		// Read the link again once the row is written. A checkout that kept
		// its link after the first read and looked for this row before it was
		// written is caught here.
		afterWrite: async () => {
			const later = await read();
			if (later === null) return [];
			used = true;
			const filled = fill(later);
			const same =
				filled.userId === first.userId &&
				filled.explicitIds === first.explicitIds;
			return same ? [] : [filled];
		},
		cleanup: async () => {
			await forgetOther();
			if (used) await forget();
		},
	};
}
