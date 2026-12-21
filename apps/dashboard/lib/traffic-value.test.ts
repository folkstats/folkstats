import { describe, expect, it } from "vitest";
import type { SeriesAnswer, TotalsAnswer } from "./api/server";
import { trafficValue } from "./traffic-value";

function fixture(from: string, hours: number, elapsed: number) {
	const iso = (h: number) =>
		new Date(Date.parse(from) + h * 3600000).toISOString();
	const range = { from: iso(0), to: iso(hours), time_zone: "Europe/Stockholm" };
	const common = { site_id: "one", range, freshness: { as_of: iso(elapsed) } };
	const clock = new Intl.DateTimeFormat("en-GB", {
		timeZone: range.time_zone,
		hour: "2-digit",
		minute: "2-digit",
	});
	const traffic = {
		...common,
		interval: "hour",
		points: Array.from({ length: hours }, (_, i) => ({
			label: `2026-10-25T${clock.format(Date.parse(iso(i)))}`,
			start: iso(i),
			end: iso(i + 1),
			metrics: { visitors: i, pageviews: 2 * i },
		})),
	} as SeriesAnswer;
	const totals = {
		...common,
		metrics: { visitors: 19, pageviews: 75 },
	} as TotalsAnswer;
	return { traffic, totals, live: true };
}

describe("traffic and value through site time", () => {
	it.each([0, 0.25, 14, 14.25, 23.99])(
		"cuts the current bucket at %s hours, keeping distinct totals",
		(elapsed) => {
			const model = trafficValue(fixture("2026-12-16T23:00Z", 24, elapsed));
			expect(model?.rows).toHaveLength(Math.ceil(elapsed));
			expect(model?.rows.at(-1)?.right ?? 0).toBeCloseTo(elapsed / 24);
			expect(model?.metrics[0]?.value).toBe(19);
			expect(model?.ticks.at(-1)?.label).toBe("23:59");
		},
	);
	it.each([
		["2026-10-24T22:00Z", 25, 15],
		["2026-03-28T23:00Z", 23, 13],
	] as const)(
		"uses the length of the local day from %s",
		(from, hours, elapsed) => {
			const model = trafficValue(fixture(from, hours, elapsed));
			expect(model?.time).toBe("14:00");
			expect(model?.rows.at(-1)?.right).toBeCloseTo(elapsed / hours);
		},
	);
	it("refuses stale day bounds or a mismatched series", () => {
		const args = fixture("2026-12-16T23:00Z", 24, 24);
		expect(trafficValue(args)).toBeNull();
		args.totals.freshness.as_of = args.traffic.freshness.as_of =
			args.totals.range.from;
		args.traffic.site_id = "two";
		expect(trafficValue(args)).toBeNull();
	});
});
