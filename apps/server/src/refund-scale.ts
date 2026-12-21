/**
 * The tax of a refund, option B of D2 (#265, decided by the owner on
 * 2026-12-11). See "D2, the tax of a refund" in `docs/architecture.md`.
 *
 * A provider's refund carries its tax and does not say how much of it is
 * tax, while a revenue row's `amount_minor` is without tax. So a scaled
 * refund gets its payment's ratio of the amount without tax (`n`) to the
 * total with tax (`g`). Every number here is a whole number of the
 * currency's minor unit, worked in BigInt, never in floating point.
 *
 * The refunds of one payment are put in their own order, by their time at
 * the provider and then by id, never by arrival. With `C_i` the running
 * total of their amounts with tax in that order, refund `i` gets
 * `floor(C_i * n / g) - floor(C_(i-1) * n / g)`. So they sum to
 * `floor(C * n / g)`, which is exactly `n` when they add up to `g`, and the
 * result depends only on the set of refunds.
 *
 * A dispute's amount includes tax too, and the owner decided on 2026-12-11
 * that D2 covers it (#337). Its withdrawn amount joins the same total as a
 * refund, and its reinstated amount comes off it, see `scaleRefunds`.
 *
 * Both revenue stores call these, so the rule is written once.
 */

/** The types whose amount is scaled (#265, #337). */
export type ScaledType =
	| "refund"
	| "refund_reversed"
	| "dispute"
	| "dispute_reversed";

/** A scaled refund as the rule reads it. */
export interface RefundFigures {
	providerObjectId: string;
	/** A refund when left out. */
	type?: ScaledType;
	/** The refund's own time at the provider, the row's `occurred_at`. */
	occurredAt: Date;
	/** The amount as the provider sent it, with its tax. */
	amountWithTaxMinor: number;
}

/** A refund's scaled amount, and whether it is an estimate. */
export interface ScaledAmount {
	amountMinor: number;
	estimated: boolean;
}

/** Why a refund waits, worked out when it is read so it never goes stale. */
export const HOLD_REASONS = [
	"no_payment",
	"several_payments",
	"no_figures",
	"currency_differs",
] as const;
export type HoldReason = (typeof HOLD_REASONS)[number];

/**
 * The order of a payment's refunds: their own time, then the id byte by
 * byte. Ids are held to ASCII letters, digits and `-_.:`, so the comparison
 * of JavaScript strings is the comparison of their bytes.
 */
export function refundOrder(a: RefundFigures, b: RefundFigures): number {
	const time = a.occurredAt.getTime() - b.occurredAt.getTime();
	if (time !== 0) return time;
	if (a.providerObjectId === b.providerObjectId) {
		return TYPE_RANK[a.type ?? "refund"] - TYPE_RANK[b.type ?? "refund"];
	}
	return a.providerObjectId < b.providerObjectId ? -1 : 1;
}

const TYPE_RANK: Record<ScaledType, number> = {
	refund: 0,
	refund_reversed: 1,
	dispute: 2,
	dispute_reversed: 3,
};

/** The key of a scaled row in what `scaleRefunds` gives. */
export function scaleKey(row: {
	providerObjectId: string;
	type?: ScaledType;
}): string {
	return `${row.type ?? "refund"} ${row.providerObjectId}`;
}

/** The floor of `top / g` for `g` above zero, below zero too, where BigInt division truncates. */
function floorDiv(top: bigint, g: bigint): bigint {
	const q = top / g;
	return top % g !== 0n && top < 0n ? q - 1n : q;
}

/**
 * The scaled amount of each row of one payment, by `scaleKey`. `payment`
 * must have `amountWithTaxMinor` above zero unless every row is zero, which
 * `holdReason` sees to.
 *
 * The running total is signed (#337). A refund or a dispute adds its amount
 * with tax, and a reinstated dispute takes its amount off, because that
 * money came back. Each row gets the difference of the scaled total before
 * and after it, as a whole number of at least zero. So the rows of a
 * payment, money taken back less money returned, always net to
 * `floor(C * n / g)` with `C` the net amount with tax, and a reinstatement
 * is scaled right after its own dispute, so one of the
 * same amount gets exactly the dispute's amount and the two net to zero. A
 * total that only adds would put the reinstatement at another place, where
 * it can round one unit away from its dispute.
 *
 * A row is exact when the payment carries no tax (`n` equal to `g`), when
 * its amount without tax is zero, or when the row moves the total from zero
 * to all of `g` or from all of `g` back to zero. Every other row is
 * estimated, a partial refund or dispute of a payment that carries tax among
 * them, even when the rows together are the whole and their sum is exact.
 */
export function scaleRefunds(
	payment: { amountMinor: number; amountWithTaxMinor: number },
	refunds: readonly RefundFigures[],
): Map<string, ScaledAmount> {
	const n = BigInt(payment.amountMinor);
	const g = BigInt(payment.amountWithTaxMinor);
	const out = new Map<string, ScaledAmount>();
	const plain = n === g || n === 0n;
	const scaled = (total: bigint) => (g === 0n ? 0n : floorDiv(total * n, g));
	let before = 0n;
	// Pair only for rounding. A return belongs to the day of its own
	// funds event in reports. Until its withdrawal arrives it sorts alone.
	const withdrawals = new Map<string, Date>();
	for (const row of refunds) {
		if (row.type === "dispute")
			withdrawals.set(row.providerObjectId, row.occurredAt);
	}
	const ordered = refunds.map((row) => {
		const at =
			row.type === "dispute_reversed"
				? withdrawals.get(row.providerObjectId)
				: undefined;
		return at === undefined ? row : { ...row, occurredAt: at };
	});
	for (const refund of ordered.sort(refundOrder)) {
		const key = scaleKey(refund);
		if (out.has(key)) continue;
		const amount = BigInt(refund.amountWithTaxMinor);
		// Both halves of a failed refund carry its creation time and id.
		// TYPE_RANK puts them together, even beside a dispute with that id.
		const back =
			refund.type === "dispute_reversed" || refund.type === "refund_reversed";
		const after = back ? before - amount : before + amount;
		const moved = back
			? scaled(before) - scaled(after)
			: scaled(after) - scaled(before);
		const whole = back
			? before === g && after === 0n
			: before === 0n && after === g;
		out.set(key, {
			amountMinor: Number(plain ? (n === 0n ? 0n : amount) : moved),
			estimated: !(plain || whole),
		});
		before = after;
	}
	return out;
}

/** What `holdReason` reads of a payment. Null figures are a payment stored without them. */
export interface PaymentFigures {
	amountMinor: number;
	amountWithTaxMinor: number | null;
	currency: string;
}

/**
 * Why a scaled refund must wait for its payment, or null when it can be
 * stored. A refund in another currency is never converted, and a refund
 * above zero of a payment of zero cannot be scaled.
 */
export function holdReason(
	payment: PaymentFigures | null,
	refund: { amountWithTaxMinor: number; currency: string },
): HoldReason | null {
	if (payment === null) return "no_payment";
	if (payment.currency !== refund.currency) return "currency_differs";
	if (payment.amountWithTaxMinor === null) return "no_figures";
	if (payment.amountWithTaxMinor === 0 && refund.amountWithTaxMinor > 0) {
		return "no_figures";
	}
	return null;
}
