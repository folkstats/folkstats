import { describe, expect, it } from "vitest";
import { businessSummary, compareGroups } from "./founder-period";

describe("change comparisons", () => {
	it("does not turn a label outside either list into a gain or loss", () => {
		const before = {
			has_more: true,
			rows: [
				{ value: "top", metrics: { visitors: 5 } },
				{ value: "shared", metrics: { visitors: 1 } },
			],
		};
		const after = {
			has_more: false,
			rows: [
				{ value: "other", metrics: { visitors: 4 } },
				{ value: "shared", metrics: { visitors: 3 } },
			],
		};
		const rows = compareGroups(before, after, (r) => r.metrics.visitors);
		expect(rows.find((r) => r.value === "other")?.delta).toBeNull();
		expect(rows.find((r) => r.value === "shared")?.delta).toBe(2);
		expect(rows.find((r) => r.value === "top")?.delta).toBe(-5);
	});
	it("keeps other currencies out of base sales and counts new customers once", () => {
		const usd = {
			currency: "USD",
			gross_revenue: 120,
			refunds: 20,
			minor_unit_digits: 2,
		};
		const eur = { ...usd, currency: "EUR", gross_revenue: 800 };
		const day = { new_customers: 1, purchases: 3, currencies: [eur, usd] };
		expect(businessSummary([day, day], "USD", 2)).toEqual({
			customers: 2,
			purchases: 6,
			gross: 240,
			refunds: 40,
		});
		expect(businessSummary([day], "USD", 0)).toBeNull();
		expect(businessSummary([day], "JPY", 0)).toBeNull();
		const big = {
			...day,
			currencies: [{ ...usd, gross_revenue: Number.MAX_SAFE_INTEGER }],
		};
		expect(businessSummary([big, big], "USD", 2)).toBeNull();
	});
});
