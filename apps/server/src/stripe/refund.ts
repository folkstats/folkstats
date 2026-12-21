import { ref } from "./checkout-session.js";
import type { StripeContext, StripeEvent, StripeMapping } from "./handlers.js";
import { isStripeAmount, stripeMoney } from "./money.js";

/**
 * Refunds of one-off and invoice payments (#265, #336). See "Refunds" in
 * `docs/stripe-notes.md`, every field read at
 * https://docs.stripe.com/api/refunds/object on 2026-12-11.
 *
 * - `refund.created`, `refund.updated` and `refund.failed` carry the refund. A
 *   success gives one `refund` debit, keyed on the refund's id. A
 *   charge's running `amount_refunded` is never read, and `charge.refunded`
 *   is not taken.
 * - It names its payment by `payment_intent`, the key of a one-off payment
 *   (#36) or a link to an invoice (#336). A refund that names none is
 *   counted as `stripe_unmappable`.
 * - Its amount includes tax. It is stored as sent in
 *   `amount_with_tax_minor`, and `amount_minor` is scaled by the payment's
 *   figures in the store (D2 option B, `refund-scale.ts`). Until the
 *   payment and its figures are stored, the refund is held aside, counted
 *   where an operator sees it, and never dropped.
 * - `occurred_at` is the refund's `created`, the same in every event about
 *   it, which also orders a payment's refunds whatever the order of
 *   delivery.
 * - A refund that is `pending` or `requires_action` moves no money yet and
 *   is counted. A failed or canceled snapshot writes the refund and its
 *   reversal together (#338). Both take the refund's own time, so even
 *   a failure without a prior success nets to zero in its period.
 * - It carries no product, no site tag and no customer of its own. It
 *   belongs to the site whose payment it names, and takes that payment's
 *   attribution. A refund of a payment this site counted as another site's
 *   or as untagged, and does not store, is counted as
 *   `stripe_refund_other_site`. A payment the site stores wins over that
 *   memory, so a change of the site's settings between two deliveries of
 *   one checkout never loses a refund (review of #265).
 *
 * Its description, reason, metadata, charge, receipt number and every other
 * field are never read.
 */

/** `refund.created`, `refund.updated` and `refund.failed`. */
export async function mapRefund(
	event: StripeEvent,
	context: StripeContext,
): Promise<StripeMapping> {
	const refund = event.object;
	if (refund.object !== "refund") {
		return { kind: "counted", reason: "stripe_unmappable" };
	}
	const status = refund.status;
	if (status === "pending" || status === "requires_action") {
		return { kind: "counted", reason: "stripe_refund_not_succeeded" };
	}
	const reversed = status === "failed" || status === "canceled";
	if (!reversed && status !== "succeeded") {
		return { kind: "counted", reason: "stripe_unmappable" };
	}
	const id = ref(refund.id);
	const payment = ref(refund.payment_intent);
	const created = refund.created;
	if (
		id === null ||
		id === undefined ||
		payment === null ||
		payment === undefined ||
		!isStripeAmount(created) ||
		created === 0
	) {
		return { kind: "counted", reason: "stripe_unmappable" };
	}
	const money = stripeMoney(refund.amount, refund.currency);
	if (!money.ok) return { kind: "counted", reason: money.reason };
	if (await isOtherPayment(context, payment)) {
		return { kind: "counted", reason: "stripe_refund_other_site" };
	}
	return {
		kind: "rows",
		rows: [
			{
				providerObjectId: id,
				type: "refund",
				paymentObjectId: payment,
				occurredAt: new Date(created * 1000),
				// Worked out by the store from the payment's figures.
				amountMinor: money.amountMinor,
				amountWithTaxMinor: money.amountMinor,
				scaled: true,
				reverseRefund: reversed,
				currency: money.currency,
				settledAmountMinor: null,
				settledCurrency: null,
				customerRef: null,
				subscriptionRef: null,
				productRef: null,
				userId: null,
				explicitIds: null,
			},
		],
		// The payment's checkout may have been counted as another site's while
		// this refund was held, after the read above. Read again.
		afterHold: async () => {
			if (!(await isOtherPayment(context, payment))) return null;
			const removed = await context.revenue.dropHeld({
				siteId: context.site.id,
				provider: "stripe",
				livemode: context.livemode,
				paymentObjectId: payment,
				providerObjectId: id,
				types: ["refund", "refund_reversed"],
			});
			return removed === 0 ? "already_counted" : "stripe_refund_other_site";
		},
	};
}

/** A stored payment wins over the site's earlier settings. An ambiguous
 * link still needs the operator, even if one of its invoices is foreign. */
export async function isOtherPayment(context: StripeContext, payment: string) {
	const key = {
		siteId: context.site.id,
		provider: "stripe",
		livemode: context.livemode,
		paymentObjectId: payment,
	};
	const target = await context.revenue.paymentTarget(key);
	if (
		target === null ||
		(await context.revenue.paymentStored({ ...key, paymentObjectId: target }))
	)
		return false;
	return (
		(await context.links.isOtherPayment(key.siteId, key.livemode, payment)) ||
		(target !== payment &&
			(await context.links.isOtherPayment(key.siteId, key.livemode, target)))
	);
}
