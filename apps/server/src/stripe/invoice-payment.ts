import { dropOtherMovements, isRecord, ref } from "./checkout-session.js";
import type { StripeHandler } from "./handlers.js";
import { isOtherPayment } from "./refund.js";

/** Only a successful intent payment identifies a refund's invoice (#336).
 * See "Invoice payments" in docs/stripe-notes.md. The invoice, not this
 * allocation, supplies the amount and the site's tag. */
export const mapInvoicePayment: StripeHandler = async ({ object }, context) => {
	const payment = object.payment;
	const invoice = ref(object.invoice);
	const intent =
		isRecord(payment) && payment.type === "payment_intent"
			? ref(payment.payment_intent)
			: null;
	if (
		object.object !== "invoice_payment" ||
		object.status !== "paid" ||
		!invoice ||
		!intent ||
		invoice === intent
	) {
		return { kind: "counted", reason: "stripe_unmappable" };
	}
	const key = {
		siteId: context.site.id,
		provider: "stripe",
		livemode: context.livemode,
		paymentObjectId: intent,
	};
	const left = await context.revenue.linkPayment({
		...key,
		invoice,
		receivedAt: context.now,
		lookbackDays: context.lookbackDays,
	});
	// A foreign invoice may have arrived before its link. Recheck after
	// committing the link, just as a refund does after entering a hold.
	return {
		kind: "counted",
		reason: "stripe_invoice_payment",
		alsoCounted: [
			...Array.from(
				{ length: left },
				() => "revenue_held_refund_stored" as const,
			),
			...((await isOtherPayment(context, intent))
				? await dropOtherMovements(context, intent)
				: []),
		],
	};
};
