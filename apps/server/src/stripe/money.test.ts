import { describe, expect, it } from "vitest";
import {
	ISO_MINOR_UNITS_NOT_TWO,
	STRIPE_ZERO_DECIMAL,
	stripeMoney,
} from "./money.js";

/**
 * Stripe's amounts in the row's unit (#36, D9). Each special currency the
 * rule names has a test. See "Currencies and amounts" in
 * `docs/stripe-notes.md`.
 */
describe("Stripe amounts in the row's unit (#36)", () => {
	it("takes a two-decimal currency as Stripe writes it and puts its code in capitals", () => {
		expect(stripeMoney(1999, "usd")).toEqual({
			ok: true,
			amountMinor: 1999,
			currency: "USD",
		});
		expect(stripeMoney(104500, "huf")).toEqual({
			ok: true,
			amountMinor: 104500,
			currency: "HUF",
		});
		expect(stripeMoney(80045, "twd")).toEqual({
			ok: true,
			amountMinor: 80045,
			currency: "TWD",
		});
	});

	it("takes a zero-decimal currency that ISO 4217 also gives no decimals as is", () => {
		for (const code of ["jpy", "krw", "clp", "vnd", "xof"]) {
			expect(stripeMoney(500, code)).toEqual({
				ok: true,
				amountMinor: 500,
				currency: code.toUpperCase(),
			});
		}
	});

	it("divides ISK by 100, as Stripe writes it with two decimals that are always 00", () => {
		expect(stripeMoney(50000, "isk")).toEqual({
			ok: true,
			amountMinor: 500,
			currency: "ISK",
		});
		expect(stripeMoney(50050, "isk")).toEqual({
			ok: false,
			reason: "stripe_currency_unclear",
		});
	});

	it("counts a currency where Stripe's page is unclear or disagrees with ISO 4217", () => {
		// UGX is on the zero-decimal list and is also written with two decimals.
		expect(stripeMoney(50000, "ugx")).toMatchObject({ ok: false });
		// MGA has no decimals in Stripe and two in ISO 4217.
		expect(stripeMoney(5000, "mga")).toMatchObject({ ok: false });
		// Stripe documents no three or four decimal currency.
		for (const code of ["bhd", "iqd", "jod", "kwd", "lyd", "omr", "tnd"]) {
			expect(stripeMoney(5000, code)).toEqual({
				ok: false,
				reason: "stripe_currency_unclear",
			});
		}
		// A code with no minor unit, and a code the runtime does not know.
		expect(stripeMoney(5000, "xau")).toMatchObject({ ok: false });
		expect(stripeMoney(5000, "zzz")).toEqual({
			ok: false,
			reason: "stripe_currency_unclear",
		});
	});

	it("refuses an amount or a code that is not one", () => {
		for (const amount of [-1, 1.5, Number.NaN, 2 ** 60, "100", null]) {
			expect(stripeMoney(amount, "usd")).toEqual({
				ok: false,
				reason: "stripe_unmappable",
			});
		}
		for (const code of ["", "us", "usdd", "u$d", 840, null]) {
			expect(stripeMoney(100, code)).toEqual({
				ok: false,
				reason: "stripe_unmappable",
			});
		}
	});

	it("lists every zero-decimal currency of Stripe's that ISO 4217 does not also give no decimals", () => {
		const disagree = [...STRIPE_ZERO_DECIMAL].filter(
			(code) => ISO_MINOR_UNITS_NOT_TWO[code] !== 0,
		);
		expect(disagree).toEqual(["MGA"]);
	});
});
