import { describe, expect, it } from "vitest";
import {
	describeChange,
	formatDuration,
	formatInZone,
	formatNumber,
	formatPercent,
} from "./format";

describe("numbers", () => {
	it("are written the same in every place", () => {
		expect(formatNumber(1234567)).toBe("1,234,567");
		expect(formatPercent(0.4549)).toBe("45%");
		expect(formatPercent(0)).toBe("0%");
		expect(formatPercent(1)).toBe("100%");
		expect(formatDuration(0)).toBe("0s");
		expect(formatDuration(44.6)).toBe("45s");
		expect(formatDuration(134)).toBe("2m 14s");
		expect(formatDuration(3900)).toBe("1h 5m");
	});
});

describe("a change against the period before", () => {
	it("is a share of what it was, in words", () => {
		expect(describeChange("count", 112, 100)).toEqual({
			direction: "up",
			text: "Up 12% on the period before",
		});
		expect(describeChange("count", 50, 100)).toEqual({
			direction: "down",
			text: "Down 50% on the period before",
		});
		expect(describeChange("count", 100, 100).direction).toBe("same");
		expect(describeChange("count", 1001, 1000).text).toBe(
			"Up less than 1% on the period before",
		);
	});

	it("is never a percent of zero", () => {
		expect(describeChange("count", 5, 0).text).toBe(
			"Up from none on the period before",
		);
		expect(describeChange("count", 0, 0).direction).toBe("same");
		expect(describeChange("count", 0, 5).text).toBe(
			"Down 100% on the period before",
		);
	});

	it("is points for a rate", () => {
		expect(describeChange("rate", 0.5, 0.45).text).toBe(
			"Up 5 points on the period before",
		);
		expect(describeChange("rate", 0.45, 0.46).text).toBe(
			"Down 1 point on the period before",
		);
		expect(describeChange("rate", 0.451, 0.45).text).toBe(
			"Up less than 1 point on the period before",
		);
	});

	it("says so when a rate has nothing to divide, and does not call it zero", () => {
		expect(describeChange("rate", null, 0.4).direction).toBe("none");
		expect(describeChange("rate", 0.4, null).text).toBe(
			"No sessions in the period before",
		);
	});
});

describe("a time in the site's zone", () => {
	it("is the local day and the minute, the same on every render", () => {
		expect(formatInZone("2026-11-23T10:30:59.000Z", "UTC")).toBe(
			"2026-11-23 10:30",
		);
		expect(formatInZone("2026-11-23T23:30:00.000Z", "Europe/Berlin")).toBe(
			"2026-11-24 00:30",
		);
		expect(formatInZone("2026-11-23T03:00:00.000Z", "America/New_York")).toBe(
			"2026-11-22 22:00",
		);
		expect(formatInZone("2026-06-01T00:00:00.000Z", "Asia/Kolkata")).toBe(
			"2026-06-01 05:30",
		);
	});

	it("is UTC with its name for a zone it does not know, and null for a time that is not one", () => {
		expect(formatInZone("2026-11-23T10:30:00.000Z", "Not/AZone")).toBe(
			"2026-11-23 10:30 UTC",
		);
		expect(formatInZone("not a time", "UTC")).toBeNull();
	});
});
