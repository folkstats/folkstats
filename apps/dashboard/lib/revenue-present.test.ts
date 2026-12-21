import { describe, expect, it } from "vitest";
import { formatMoney, formatPerVisitor } from "@/lib/currency";
import type { Money, RevenueSeries } from "@/lib/revenue";
import {
	formatConversion,
	revenueChart,
	shownCurrencies,
	UNEXPLAINED,
} from "@/lib/revenue-present";

const money = (currency: string, net: number, gross = net): Money => ({
	currency,
	minor_unit_digits: 2,
	gross_revenue: gross,
	refunds: gross - net,
	refunds_reversed: 0,
	disputes: 0,
	disputes_won: 0,
	net_revenue: net,
	revenue_per_visitor: null,
});

describe("money", () => {
	it("uses the supplied digits even for a familiar currency", () => {
		expect(formatMoney(12345, "USD", 3)).toBe("USD 12.345");
		expect(formatPerVisitor(0.1, "USD", 3)).toBe("less than USD 0.001");
	});
	it("shows a dash when a response lacks usable digits", () => {
		for (const digits of [undefined, -1, 5, 1.5]) {
			expect(formatMoney(12345, "USD", digits)).toBe("–");
			expect(formatPerVisitor(0.1, "USD", digits)).toBe("–");
		}
	});

	it("is shown in the major unit of its own currency, with its code, worked out from the whole number", () => {
		expect(formatMoney(123450, "USD", 2)).toBe("USD 1,234.50");
		expect(formatMoney(100000, "HUF", 2)).toBe("HUF 1,000.00");
		expect(formatMoney(1500000, "IDR", 2)).toBe("IDR 15,000.00");
		expect(formatMoney(1000, "IQD", 3)).toBe("IQD 1.000");
		expect(formatMoney(4900, "JPY", 0)).toBe("JPY 4,900");
		expect(formatMoney(1500, "KWD", 3)).toBe("KWD 1.500");
		expect(formatMoney(12345, "CLF", 4)).toBe("CLF 1.2345");
		expect(formatMoney(5, "CLF", 4)).toBe("CLF 0.0005");
		expect(formatMoney(7, "XAU", 0)).toBe("XAU 7");
		expect(formatMoney(7, "USD", 2)).toBe("USD 0.07");
	});

	it("keeps one sign on a negative amount, and a zero has none", () => {
		expect(formatMoney(-2500, "USD", 2)).toBe("-USD 25.00");
		expect(formatMoney(-1, "GBP", 2)).toBe("-GBP 0.01");
		expect(formatMoney(0, "EUR", 2)).toBe("EUR 0.00");
		expect(formatMoney(-0, "EUR", 2)).toBe("EUR 0.00");
	});

	it("prints a value that is not a finite number as a dash, and never throws", () => {
		for (const value of [Number.NaN, Number.POSITIVE_INFINITY, -Infinity]) {
			expect(formatMoney(value, "USD", 2)).toBe("–");
			expect(formatPerVisitor(value, "USD", 2)).toBe("–");
		}
	});

	it("prints the largest amount the API answers exactly, to the last minor unit", () => {
		const max = Number.MAX_SAFE_INTEGER;
		expect(formatMoney(max, "USD", 2)).toBe("USD 90,071,992,547,409.91");
		expect(formatMoney(-max, "USD", 2)).toBe("-USD 90,071,992,547,409.91");
		expect(formatMoney(max, "JPY", 0)).toBe("JPY 9,007,199,254,740,991");
		expect(formatMoney(max, "KWD", 3)).toBe("KWD 9,007,199,254,740.991");
		expect(formatMoney(max, "CLF", 4)).toBe("CLF 900,719,925,474.0991");
	});

	it("writes revenue per visitor to the currency's smallest unit, and never calls a small amount zero", () => {
		expect(formatPerVisitor(37.46, "USD", 2)).toBe("USD 0.37");
		expect(formatPerVisitor(57.7, "GBP", 2)).toBe("GBP 0.58");
		expect(formatPerVisitor(0.04, "GBP", 2)).toBe("less than GBP 0.01");
		expect(formatPerVisitor(0.4, "JPY", 0)).toBe("less than JPY 1");
		expect(formatPerVisitor(0.6, "JPY", 0)).toBe("JPY 1");
		expect(formatPerVisitor(0.4, "KWD", 3)).toBe("less than KWD 0.001");
		expect(formatPerVisitor(0, "GBP", 2)).toBe("GBP 0.00");
		expect(formatPerVisitor(-0.04, "GBP", 2)).toBe(
			"a loss of less than GBP 0.01",
		);
		expect(formatPerVisitor(-57.7, "GBP", 2)).toBe("-GBP 0.58");
	});

	it("shows the base currency always and another only when it holds money", () => {
		const lines = shownCurrencies(
			[
				money("USD", 0),
				money("EUR", 0),
				money("GBP", 500),
				// Refunded in full, so its net is zero but it held money.
				money("SEK", 0, 1000),
			],
			"USD",
		);
		expect(lines.map((m) => m.currency)).toEqual(["USD", "GBP", "SEK"]);
	});

	it("never calls a conversion rate above zero 0.0%, and keeps a real zero", () => {
		// One new customer in 2,252 visitors.
		expect(formatConversion(1 / 2252)).toBe("less than 0.1%");
		expect(formatConversion(0.0006)).toBe("0.1%");
		expect(formatConversion(0)).toBe("0.0%");
	});

	it("writes a conversion rate with one decimal, also past 100%", () => {
		expect(formatConversion(0.004)).toBe("0.4%");
		expect(formatConversion(0.0234)).toBe("2.3%");
		expect(formatConversion(0)).toBe("0.0%");
		expect(formatConversion(1.25)).toBe("125.0%");
	});
});

describe("the three kinds of unexplained money", () => {
	it("are the API's three, in its order, each with one plain sentence", () => {
		expect(UNEXPLAINED.map((u) => u.state)).toEqual([
			"before_install",
			"no_web_session",
			"unattributed",
		]);
		for (const kind of UNEXPLAINED) {
			// The copy rules. A sentence ends with a full stop and has no colon or em dash.
			expect(kind.sentence).toMatch(/^[A-Z][^:—]+\.$/);
			expect(kind.label).not.toMatch(/[:—]/);
		}
	});
});

describe("the chart", () => {
	const point = (label: string, currencies: Money[]) => ({
		start: `${label}T00:00:00.000Z`,
		end: `${label}T00:00:00.000Z`,
		label,
		visitors: 1,
		purchases: 1,
		new_customers: 1,
		conversion_rate: 1,
		currencies: currencies.map((c) => ({ ...c, revenue_per_visitor: null })),
	});
	const series = (points: ReturnType<typeof point>[], interval = "day") =>
		({
			base_currency: "USD",
			interval,
			points,
		}) as unknown as RevenueSeries;

	it("draws net revenue of the base currency in whole minor units and names the other currencies apart", () => {
		const chart = revenueChart(
			series([
				point("2026-11-01", [money("USD", 4900), money("EUR", 0)]),
				point("2026-11-02", [money("USD", -1900), money("EUR", 9900)]),
			]),
		);
		expect(chart.rows).toEqual([
			{ x: "2026-11-01", net: 4900 },
			{ x: "2026-11-02", net: -1900 },
		]);
		// The rows hold whole minor units, and the chart prints them with the money formatter.
		expect(chart.currency).toBe("USD");
		expect(chart.others).toEqual(["EUR"]);
		expect(chart.xLabel).toBe("Day");
	});

	it("shortens an hour on the axis and names no other currency when there is none", () => {
		const chart = revenueChart(
			series([point("2026-11-01T13:00", [money("USD", 100)])], "hour"),
		);
		expect(chart.rows[0]?.x).toBe("11-01 13:00");
		expect(chart.others).toEqual([]);
		expect(chart.xLabel).toBe("Hour");
	});
});
