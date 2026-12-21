import { describe, expect, it } from "vitest";
import {
	monthBounds,
	monthLabel,
	monthsBetween,
	partitionName,
} from "./partitions.js";

const at = (text: string) => new Date(text);

describe("the months a span touches", () => {
	it("lists every month from the one that holds the start to the one that holds the last instant", () => {
		const months = monthsBetween(
			at("2026-09-15T10:00:00Z"),
			at("2026-12-06T00:00:00Z"),
		);
		expect(months.map(monthLabel)).toEqual([
			"2026-09",
			"2026-10",
			"2026-11",
			"2026-12",
		]);
		expect(months.map(partitionName)).toEqual([
			"events_2026_09",
			"events_2026_10",
			"events_2026_11",
			"events_2026_12",
		]);
	});

	it("leaves out a month that the end only touches, because the end is excluded", () => {
		expect(
			monthsBetween(at("2026-09-01T00:00:00Z"), at("2026-10-01T00:00:00Z")).map(
				monthLabel,
			),
		).toEqual(["2026-09"]);
		expect(
			monthsBetween(at("2026-09-30T23:59:59Z"), at("2026-10-01T00:00:00Z")).map(
				monthLabel,
			),
		).toEqual(["2026-09"]);
		expect(
			monthsBetween(at("2026-09-30T23:59:59Z"), at("2026-10-01T00:00:01Z")).map(
				monthLabel,
			),
		).toEqual(["2026-09", "2026-10"]);
	});

	it("crosses a year, and is empty for a span with no length", () => {
		expect(
			monthsBetween(at("2026-11-20T00:00:00Z"), at("2027-02-02T00:00:00Z")).map(
				monthLabel,
			),
		).toEqual(["2026-11", "2026-12", "2027-01", "2027-02"]);
		expect(
			monthsBetween(at("2026-09-05T00:00:00Z"), at("2026-09-05T00:00:00Z")),
		).toEqual([]);
		expect(
			monthsBetween(at("2026-09-06T00:00:00Z"), at("2026-09-05T00:00:00Z")),
		).toEqual([]);
	});

	it("gives the bounds that migration 0004 gives a month, in UTC", () => {
		const { from, to } = monthBounds(at("2026-12-01T00:00:00Z"));
		expect(from.toISOString()).toBe("2026-12-01T00:00:00.000Z");
		expect(to.toISOString()).toBe("2027-01-01T00:00:00.000Z");
		expect(monthBounds(at("2026-02-01T00:00:00Z")).to.toISOString()).toBe(
			"2026-03-01T00:00:00.000Z",
		);
	});
});
