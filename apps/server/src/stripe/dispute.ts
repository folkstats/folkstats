import { ref } from "./checkout-session.js";
import type {
	StripeContext,
	StripeEvent,
	StripeMapping,
	StripeRevenueRow,
} from "./handlers.js";
import { isStripeAmount, stripeMoney } from "./money.js";
import { isOtherPayment } from "./refund.js";

/**
 * Disputes (#337, D5 of #265). See "Disputes" in `docs/stripe-notes.md`,
 * every field read at https://docs.stripe.com/api/disputes/object on
 * 2026-12-12.
 *
 * - `charge.dispute.funds_withdrawn` is one row of type `dispute` and
 *   `charge.dispute.funds_reinstated` one row of type `dispute_reversed`,
 *   each keyed on the dispute's id, so every event about one movement, in
 *   any order and however often, gives one row. `created`, `updated` and
 *   `closed` are not taken, because they move no money.
 * - An inquiry, a status that starts with `warning_`, moves no money and is
 *   counted as `stripe_dispute_inquiry`.
 * - It names its payment by `payment_intent`, the key of a one-off payment
 *   (#36). A dispute that names none is counted as `stripe_unmappable`. One
 *   of a subscription's payment names a payment intent no stored row is
 *   keyed on, and is held as `no_payment` until #336 links it.
 * - A withdrawal or a return on a win takes the dispute's `amount` in
 *   its `currency` from that movement's own event, including tax. It is stored as sent in `amount_with_tax_minor`, and `amount_minor`
 *   is scaled by the payment's figures in the store (D2 option B, which the
 *   owner confirmed for disputes on 2026-12-11). A withdrawn amount adds to
 *   the payment's running total of refunds and disputes, and a reinstated
 *   amount comes off it (`refund-scale.ts`). A return is never made to
 *   match the withdrawn amount.
 * - For a dispute that was not won, only a single unambiguous credit
 *   gives the amount returned. A loss after a partial refund can return
 *   only the refunded part. See "Disputes" in docs/stripe-notes.md.
 * - Each movement uses the funds event's `created` for `occurred_at`.
 *   The dispute can have opened months before the return. The two
 *   movements sit together only in the scaling order.
 * - It carries no product, no site tag and no customer of its own. It
 *   belongs to the site whose payment it names, and takes that payment's
 *   attribution. A dispute of a payment this site counted as another site's
 *   or as untagged, and does not store, is counted as
 *   `stripe_dispute_other_site`. A payment the site stores wins over that
 *   memory, as for a refund (review of #265).
 *
 * No evidence, reason, metadata, charge or balance transaction is stored.
 */

// The list covers the whole dispute. A second credit could be an earlier
// return. Never choose by position, guess a fee or convert a currency.
function reinstatedAmount(
	transactions: unknown,
	currency: unknown,
): number | null {
	if (!Array.isArray(transactions)) return null;
	let credit: number | null = null;
	for (const item of transactions) {
		if (
			item === null ||
			typeof item !== "object" ||
			item.object !== "balance_transaction" ||
			!Number.isSafeInteger(item.amount)
		)
			return null;
		if (item.amount <= 0) continue;
		if (
			credit !== null ||
			item.reporting_category !== "dispute_reversal" ||
			item.currency !== currency ||
			item.exchange_rate !== null ||
			item.fee !== 0 ||
			item.net !== item.amount
		)
			return null;
		credit = item.amount;
	}
	return credit;
}

const TYPES: Readonly<Record<string, StripeRevenueRow["type"]>> = {
	"charge.dispute.funds_withdrawn": "dispute",
	"charge.dispute.funds_reinstated": "dispute_reversed",
};

/** `charge.dispute.funds_withdrawn` and `charge.dispute.funds_reinstated`. */
export async function mapDisputeFunds(
	event: StripeEvent,
	context: StripeContext,
): Promise<StripeMapping> {
	const type = Object.hasOwn(TYPES, event.type) ? TYPES[event.type] : undefined;
	const dispute = event.object;
	if (type === undefined || dispute.object !== "dispute") {
		return { kind: "counted", reason: "stripe_unmappable" };
	}
	const status = dispute.status;
	if (typeof status !== "string") {
		return { kind: "counted", reason: "stripe_unmappable" };
	}
	if (status.startsWith("warning_")) {
		return { kind: "counted", reason: "stripe_dispute_inquiry" };
	}
	const id = ref(dispute.id);
	const payment = ref(dispute.payment_intent);
	const created = event.created;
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
	let money = stripeMoney(dispute.amount, dispute.currency);
	if (!money.ok) return { kind: "counted", reason: money.reason };
	if (type === "dispute_reversed" && status !== "won") {
		const amount = reinstatedAmount(
			dispute.balance_transactions,
			dispute.currency,
		);
		if (amount === null)
			return { kind: "counted", reason: "stripe_dispute_reinstated_unclear" };
		money = stripeMoney(amount, dispute.currency);
	}
	if (!money.ok) return { kind: "counted", reason: money.reason };
	if (await isOtherPayment(context, payment)) {
		return { kind: "counted", reason: "stripe_dispute_other_site" };
	}
	return {
		kind: "rows",
		rows: [
			{
				providerObjectId: id,
				type,
				paymentObjectId: payment,
				occurredAt: new Date(created * 1000),
				// Worked out by the store from the payment's figures.
				amountMinor: money.amountMinor,
				amountWithTaxMinor: money.amountMinor,
				scaled: true,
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
		// this dispute was held, after the read above. Read again.
		afterHold: async () => {
			if (!(await isOtherPayment(context, payment))) return null;
			const removed = await context.revenue.dropHeld({
				siteId: context.site.id,
				provider: "stripe",
				livemode: context.livemode,
				paymentObjectId: payment,
				providerObjectId: id,
				types: [type],
			});
			return removed === 0 ? "already_counted" : "stripe_dispute_other_site";
		},
	};
}
