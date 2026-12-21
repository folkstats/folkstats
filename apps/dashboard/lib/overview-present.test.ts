import { describe, expect, it } from "vitest";
import type { Overview } from "./overview";
import { chartRows, headlineCells, rangeWords } from "./overview-present";

const range = (from: string, to: string) => ({
	from: `${from}T00:00:00.000Z`,
	to: `${to}T00:00:00.000Z`,
	from_date: from,
	to_date: to,
	time_zone: "Europe/Berlin",
});
const freshness = {
	state: "fresh" as const,
	as_of: "2026-12-07T12:00:00.000Z",
	stale_after_minutes: 2880,
	last_event_at: "2026-12-07T11:58:00.000Z",
	last_test_event_at: null,
	kinds: {
		browser: {
			state: "fresh" as const,
			last_event_at: "2026-12-07T11:58:00.000Z",
		},
		server: { state: "never" as const, last_event_at: null },
		request: { state: "never" as const, last_event_at: null },
	},
};

function overview(parts: Partial<Overview> = {}): Overview {
	return {
		freshness,
		asked: [
			"visitors",
			"sessions",
			"pageviews",
			"bounce_rate",
			"avg_session_duration",
		],
		headline: {
			ok: true,
			data: {
				site_id: "x",
				range: range("2026-11-10", "2026-11-23"),
				metrics: {
					visitors: 1200,
					sessions: 1500,
					pageviews: 4000,
					bounce_rate: 0.452,
					avg_session_duration: 134.4,
				},
				comparison: {
					range: range("2026-10-27", "2026-11-09"),
					metrics: {
						visitors: 1000,
						sessions: 1500,
						pageviews: 5000,
						bounce_rate: 0.4,
						avg_session_duration: 120,
					},
				},
				freshness,
			},
		},
		empty: false,
		chart: "skipped",
		sources: "skipped",
		pages: "skipped",
		...parts,
	};
}

describe("the headline numbers", () => {
	it("ignores an unsolicited malformed comparison when switched off", () => {
		const data = overview();
		if (!data.headline.ok) throw new Error("Missing test headline");
		data.headline.data.comparison = { history: {} } as never;
		expect(headlineCells(data, [], false)[0]).toMatchObject({
			value: "1,200",
			change: null,
		});
	});
	it("are written the way the design says, each with its change in words", () => {
		const cells = headlineCells(overview(), []);
		const by = Object.fromEntries(cells.map((c) => [c.metric, c]));
		expect(by.visitors).toMatchObject({
			state: "value",
			value: "1,200",
			change: { direction: "up", text: "Up 20% on the period before" },
		});
		expect(by.sessions).toMatchObject({
			value: "1,500",
			change: { direction: "same" },
		});
		expect(by.pageviews).toMatchObject({
			value: "4,000",
			change: { direction: "down", text: "Down 20% on the period before" },
		});
		expect(by.bounce_rate).toMatchObject({
			value: "45%",
			change: { text: "Up 5 points on the period before" },
		});
		expect(by.avg_session_duration).toMatchObject({
			value: "2m 14s",
			change: { text: "Up 12% on the period before" },
		});
	});

	it("show a dash and not a zero for a rate with nothing to divide", () => {
		const o = overview();
		if (o.headline.ok) {
			o.headline.data.metrics.bounce_rate = null;
			o.headline.data.metrics.avg_session_duration = null;
		}
		const cells = headlineCells(o, []);
		const bounce = cells.find((c) => c.metric === "bounce_rate");
		expect(bounce).toMatchObject({ state: "value", value: null });
		expect(bounce?.state === "value" && bounce.change?.text).toBe(
			"No sessions in this range",
		);
	});

	it("say why a number is missing under a page filter, and still show the others", () => {
		const cells = headlineCells(overview(), [
			{ dimension: "page_path", operator: "eq", value: "/" },
		]);
		const state = (m: string) => cells.find((c) => c.metric === m)?.state;
		expect(state("visitors")).toBe("value");
		expect(state("pageviews")).toBe("value");
		for (const m of ["sessions", "bounce_rate", "avg_session_duration"]) {
			expect(state(m)).toBe("unavailable");
		}
		const sessions = cells.find((c) => c.metric === "sessions");
		expect(sessions?.state === "unavailable" && sessions.reason).toMatch(
			/page filter/,
		);
	});

	it("are an error card when the totals failed, with a plain sentence, and never a number", () => {
		const cells = headlineCells(
			overview({ headline: { ok: false, failure: "busy" } }),
			[],
		);
		for (const cell of cells) {
			expect(cell.state).toBe("error");
			expect(cell.state === "error" && cell.message).toMatch(/busy/);
		}
	});

	it("are empty cards, not zeros, for a range with nothing in it", () => {
		const cells = headlineCells(overview({ empty: true }), []);
		expect(new Set(cells.map((c) => c.state))).toEqual(new Set(["empty"]));
	});
});

describe("the range in words", () => {
	it("omits a previous range when comparison is off", () => {
		expect(rangeWords(overview(), false)).toBe(
			"2026-11-10 to 2026-11-23 in Europe/Berlin time.",
		);
	});
	it("uses the API's own dates and zone, and the period before", () => {
		expect(rangeWords(overview())).toBe(
			"2026-11-10 to 2026-11-23 in Europe/Berlin time, compared with 2026-10-27 to 2026-11-09.",
		);
	});
	it("names one day once, and nothing when the totals failed", () => {
		const o = overview();
		if (o.headline.ok) {
			o.headline.data.range = range("2026-11-10", "2026-11-10");
			o.headline.data.comparison = null;
		}
		expect(rangeWords(o)).toBe("2026-11-10 in Europe/Berlin time.");
		expect(
			rangeWords(overview({ headline: { ok: false, failure: "failed" } })),
		).toBeNull();
	});
});

describe("the chart rows", () => {
	const point = (label: string, v: number | null) => ({
		start: "2026-11-10T00:00:00.000Z",
		end: "2026-11-11T00:00:00.000Z",
		label,
		metrics: { bounce_rate: v, visitors: v },
	});
	const answer = (labels: string[], interval: "day" | "hour") =>
		({
			site_id: "x",
			range: range("2026-11-10", "2026-11-11"),
			interval,
			points: labels.map((l, i) => point(l, i === 1 ? null : i + 1)),
			comparison: {
				range: range("2026-11-08", "2026-11-09"),
				interval,
				points: labels.map((l, i) =>
					point(
						l
							.replace("2026-11-10", "2026-11-08")
							.replace("2026-11-11", "2026-11-09"),
						(i + 1) * 10,
					),
				),
			},
			freshness,
		}) as never;

	it("omits comparison data from the chart when disabled", () => {
		expect(
			chartRows(answer(["2026-11-10"], "day"), "visitors", false).rows,
		).toEqual([{ x: "2026-11-10", current: 1 }]);
	});

	it("lay the period before beside the range by place, with a gap for a missing value", () => {
		const out = chartRows(
			answer(["2026-11-10", "2026-11-11"], "day"),
			"visitors",
		);
		expect(out.xLabel).toBe("Day");
		expect(out.rows).toEqual([
			{ x: "2026-11-10", current: 1, before: 10 },
			{ x: "2026-11-11", current: null, before: 20 },
		]);
	});

	it.each([
		{
			name: "spring gap now",
			today: "2026-03-29",
			priorDay: "2026-03-28",
			now: ["01", "03", "04"],
			previous: ["01", "02", "03", "04"],
			expected: [10, 30, 40],
		},
		{
			name: "spring gap before",
			today: "2026-03-30",
			priorDay: "2026-03-29",
			now: ["01", "02", "03", "04"],
			previous: ["01", "03", "04"],
			expected: [10, null, 20, 30],
		},
		{
			name: "fall overlap now",
			today: "2026-10-25",
			priorDay: "2026-10-24",
			now: ["01", "02", "02", "03"],
			previous: ["01", "02", "03"],
			expected: [10, 20, null, 30],
		},
		{
			name: "fall overlap before",
			today: "2026-10-26",
			priorDay: "2026-10-25",
			now: ["01", "02", "03"],
			previous: ["01", "02", "02", "03"],
			expected: [10, 20, 40],
		},
		{
			name: "both clocks repeat",
			today: "2026-10-25",
			priorDay: "2025-10-26",
			now: ["01", "02", "02", "03"],
			previous: ["01", "02", "02", "03"],
			expected: [10, 20, 30, 40],
		},
	])(
		"matches local hours across a $name without shifting later metrics or rates",
		({ now, previous, expected, today, priorDay }) => {
			const series = {
				interval: "hour",
				range: range(today, today),
				points: now.map((h) => point(`${today}T${h}:00`, 1)),
				comparison: {
					range: range(priorDay, priorDay),
					points: previous.map((h, i) => ({
						...point(`${priorDay}T${h}:00`, 10 * (i + 1)),
						conversions: { rate: (i + 1) / 10 },
					})),
				},
			};
			for (const goals of [true, false]) {
				const rows = chartRows(series as never, "visitors", true, goals).rows;
				expect(rows.map((r) => r.before)).toEqual(expected);
			}
		},
	);
	it("keeps unavailable goal rates empty across consecutive local dates", () => {
		const series = {
			interval: "hour",
			range: range("2026-03-29", "2026-03-30"),
			points: ["2026-03-29", "2026-03-30"].map((day) =>
				point(`${day}T03:00`, 1),
			),
			comparison: {
				range: range("2026-03-27", "2026-03-28"),
				points: [
					{ ...point("2026-03-27T03:00", 1), conversions: { rate: null } },
					{ ...point("2026-03-28T03:00", 1), conversions: { rate: 0 } },
				],
			},
		};
		expect(
			chartRows(series as never, "visitors", true, true).rows.map(
				(r) => r.before,
			),
		).toEqual([null, 0]);
	});
	it("draw a rate as a percent and shorten an hour label without converting it", () => {
		const out = chartRows(
			answer(["2026-11-10T09:00", "2026-11-10T10:00"], "hour"),
			"bounce_rate",
		);
		expect(out.xLabel).toBe("Hour");
		expect(out.rows[0]).toEqual({
			x: "11-10 09:00",
			current: 100,
			before: 1000,
		});
	});
});
