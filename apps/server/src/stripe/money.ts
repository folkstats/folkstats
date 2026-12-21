import { isCurrency, MAX_AMOUNT_MINOR } from "@folkstats/core";

/**
 * Stripe's amounts in the unit the neutral row stores (#36). See
 * "Currencies and amounts" in `docs/stripe-notes.md`, checked 2026-12-10.
 *
 * The row holds a whole number in the currency's minor unit as ISO 4217
 * gives it, and an ISO code in capitals. Stripe writes codes in lower case
 * and amounts in its "smallest currency unit", which is two decimals unless
 * a currency is on its list of zero-decimal currencies, with special cases.
 * An amount is stored only where Stripe's documented representation agrees
 * with ISO 4217. Where they disagree, or Stripe's page is unclear, the money
 * is counted as `stripe_currency_unclear` and never converted by a guess
 * (D9, decided on the agent's recommendation on 2026-12-10, the owner can
 * overrule).
 */

/**
 * Stripe's zero-decimal currencies, read at https://docs.stripe.com/currencies
 * ("Zero-decimal currencies") on 2026-12-10.
 */
export const STRIPE_ZERO_DECIMAL: ReadonlySet<string> = new Set([
	"BIF",
	"CLP",
	"DJF",
	"GNF",
	"JPY",
	"KMF",
	"KRW",
	"MGA",
	"PYG",
	"RWF",
	"UGX",
	"VND",
	"VUV",
	"XAF",
	"XOF",
	"XPF",
]);

/**
 * The minor units of ISO 4217 that are not 2, from list one as published on
 * 2026-09-17 (https://www.six-group.com/dam/download/financial-information/data-center/iso-currrency/lists/list-one.xml,
 * read 2026-12-10). Null is a code with no minor unit, such as gold. Every
 * other code has 2.
 */
export const ISO_MINOR_UNITS_NOT_TWO: Readonly<Record<string, number | null>> =
	Object.freeze({
		BHD: 3,
		BIF: 0,
		CLF: 4,
		CLP: 0,
		DJF: 0,
		GNF: 0,
		IQD: 3,
		ISK: 0,
		JOD: 3,
		JPY: 0,
		KMF: 0,
		KRW: 0,
		KWD: 3,
		LYD: 3,
		OMR: 3,
		PYG: 0,
		RWF: 0,
		TND: 3,
		UGX: 0,
		UYI: 0,
		UYW: 4,
		VND: 0,
		VUV: 0,
		XAF: 0,
		XAG: null,
		XAU: null,
		XBA: null,
		XBB: null,
		XBC: null,
		XBD: null,
		XDR: null,
		XOF: 0,
		XPD: null,
		XPF: 0,
		XPT: null,
		XSU: null,
		XTS: null,
		XUA: null,
		XXX: null,
	});

/** Null means the code has no minor unit. */
export function isoMinorUnits(code: string): number | null {
	return Object.hasOwn(ISO_MINOR_UNITS_NOT_TWO, code)
		? (ISO_MINOR_UNITS_NOT_TWO[code] ?? null)
		: 2;
}

/**
 * The currencies Stripe writes with two decimals that are always `00`
 * although they have none ("Special cases" on the same page). The amount is
 * divided by 100. UGX is also on the zero-decimal list, which says the
 * opposite, so it is not here and is counted as unclear.
 */
const TWO_DECIMALS_ALWAYS_ZERO: ReadonlySet<string> = new Set(["ISK"]);

/** Stripe contradicts itself about these, so they are never stored. */
const CONTRADICTED: ReadonlySet<string> = new Set(["UGX"]);

export type StripeMoney =
	| { ok: true; amountMinor: number; currency: string }
	| { ok: false; reason: "stripe_currency_unclear" | "stripe_unmappable" };

/** True for a whole number from 0 up to the largest the row takes. */
export function isStripeAmount(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isSafeInteger(value) &&
		value >= 0 &&
		value <= MAX_AMOUNT_MINOR
	);
}

/** An amount and a currency as Stripe wrote them, in the row's unit and code. */
export function stripeMoney(amount: unknown, currency: unknown): StripeMoney {
	if (!isStripeAmount(amount))
		return { ok: false, reason: "stripe_unmappable" };
	if (typeof currency !== "string" || !/^[A-Za-z]{3}$/.test(currency)) {
		return { ok: false, reason: "stripe_unmappable" };
	}
	const code = currency.toUpperCase();
	if (!isCurrency(code) || CONTRADICTED.has(code)) {
		return { ok: false, reason: "stripe_currency_unclear" };
	}
	if (TWO_DECIMALS_ALWAYS_ZERO.has(code)) {
		return amount % 100 === 0
			? { ok: true, amountMinor: amount / 100, currency: code }
			: { ok: false, reason: "stripe_currency_unclear" };
	}
	const stripeDigits = STRIPE_ZERO_DECIMAL.has(code) ? 0 : 2;
	const isoDigits = isoMinorUnits(code);
	return isoDigits === stripeDigits
		? { ok: true, amountMinor: amount, currency: code }
		: { ok: false, reason: "stripe_currency_unclear" };
}
