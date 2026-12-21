import { describe, expect, it } from "vitest";
import { askable } from "./metric-rules";
import type { Filter } from "./query-state";

const on = (dimension: Filter["dimension"]): Filter[] => [
	{ dimension, operator: "eq", value: "x" },
];

describe("which numbers can be asked under the filters", () => {
	it("allows every number with no filter and with a filter on a session dimension", () => {
		for (const filters of [
			[],
			on("channel"),
			on("source"),
			on("landing_page"),
		]) {
			for (const metric of [
				"visitors",
				"sessions",
				"pageviews",
				"bounce_rate",
				"avg_session_duration",
			] as const) {
				expect(askable(metric, filters), metric).toEqual({ ok: true });
			}
		}
	});

	it("refuses a number counted over sessions under a filter on a page", () => {
		for (const metric of [
			"sessions",
			"bounce_rate",
			"avg_session_duration",
		] as const) {
			const answer = askable(metric, on("page_path"));
			expect(answer.ok).toBe(false);
			expect(answer.ok === false && answer.reason).toMatch(/page filter/i);
		}
		expect(askable("visitors", on("page_path"))).toEqual({ ok: true });
		expect(askable("pageviews", on("page_path"))).toEqual({ ok: true });
	});

	it("refuses page views under a filter on an event name, and names the filter", () => {
		const answer = askable("pageviews", on("event_name"));
		expect(answer.ok).toBe(false);
		expect(answer.ok === false && answer.reason).toMatch(/event filter/i);
		expect(askable("visitors", on("event_name"))).toEqual({ ok: true });
	});

	it("refuses when any one filter is the problem", () => {
		expect(askable("sessions", [...on("channel"), ...on("page_path")]).ok).toBe(
			false,
		);
	});
});
