import { afterEach, describe, expect, it, vi } from "vitest";
import {
	aligned,
	breakdown,
	changeCount,
	chooseFunnel,
	impact,
	previousDates,
	question,
	rate,
	type Site,
} from "./founder";

const request = vi.hoisted(() => vi.fn());
vi.mock("./api/owner", () => ({ serverApi: async () => ({ POST: request }) }));
const site: Site = {
	status: "found",
	analyticsMode: "extended",
	id: "demo",
	timeZone: "Asia/Tokyo",
	site: { name: "Demo", slug: "demo" },
};
const view = (search = "", settings: Site = site) =>
	question(settings, new URLSearchParams(search));
afterEach(() => {
	vi.useRealTimers();
	request.mockReset();
});

describe("founder comparisons", () => {
	it("retains the selected report on filter recovery but leaves cross-report links clean", () => {
		const q = view(
			"funnel=alternate&marker=release&movement=device&filter=device:eq:mobile&after=first",
		);
		for (const params of [q.controls, q.scope.recovery]) {
			expect(params.get("funnel")).toBe("alternate");
			expect(params.get("marker")).toBe("release");
			expect(params.get("movement")).toBe("device");
			expect(params.has("after")).toBe(false);
		}
		expect(q.scope.recovery.has("filter")).toBe(false);
		expect(q.params.has("funnel")).toBe(false);
		expect(q.params.has("marker")).toBe(false);
	});

	it("only auto-selects an unambiguous funnel, preserving explicit and missing choices", () => {
		const funnels = [{ slug: "signup" }, { slug: "try" }];
		expect(
			chooseFunnel({ funnels, next_after: null }, undefined, null),
		).toBeUndefined();
		expect(
			chooseFunnel(
				{ funnels: funnels.slice(0, 1), next_after: "signup" },
				undefined,
				null,
			),
		).toBeUndefined();
		expect(
			chooseFunnel(
				{ funnels: funnels.slice(0, 1), next_after: null },
				undefined,
				null,
			),
		).toBe("signup");
		expect(chooseFunnel({ funnels, next_after: null }, "unlisted", null)).toBe(
			"unlisted",
		);
		expect(chooseFunnel({ funnels, next_after: null }, "signup", "try")).toBe(
			"try",
		);
	});
	it("uses the last seven complete dates in the site zone and honors presets", () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-03-31T18:00:00Z"));
		expect(view().dates).toEqual({ from: "2026-03-25", to: "2026-03-31" });
		expect(view("range=7d").dates).toEqual({
			from: "2026-03-26",
			to: "2026-04-01",
		});
		expect(view("range=today").dates).toEqual({
			from: "2026-04-01",
			to: "2026-04-01",
		});
		expect(view("range=yesterday").dates).toEqual({
			from: "2026-03-31",
			to: "2026-03-31",
		});
		expect(previousDates({ from: "2024-03-01", to: "2024-03-03" })).toEqual({
			from: "2024-02-27",
			to: "2024-02-29",
		});
	});
	it("keeps revenue out of Privacy, unsupported audiences and non-person defaults", () => {
		expect(view("filter=channel:eq:search&rank=Visitors&mode=test").money).toBe(
			true,
		);
		expect(view("filter=device:eq:mobile").money).toBe(false);
		expect(view("kinds=agent").money).toBe(false);
		expect(view("", { ...site, defaultKinds: ["bot"] }).money).toBe(false);
		expect(view("", { ...site, analyticsMode: "privacy" }).money).toBe(false);
		expect(
			view(
				"rank=Visitors&mode=test&marker=abc&filter=channel:eq:search",
			).params.getAll("filter"),
		).toEqual(["channel:eq:search"]);
		expect(view("rank=Visitors&mode=test").params.has("mode")).toBe(false);
	});
	it("keeps the count difference exact after rounding and guards missing denominators", () => {
		expect(impact(100, 80, 10, 5)).toEqual({
			expected: 8,
			volume: -2,
			rate: -3,
		});
		expect(impact(3, 10, 1, 6)).toEqual({ expected: 3, volume: 2, rate: 3 });
		expect(impact(0, 20, 0, 1)).toBeNull();
		expect(impact(20, 0, 1, 0)).toBeNull();
		expect(rate(null)).toBe("–");
		expect(rate(0)).toBe("0%");
		expect(changeCount("visitors", 3, 4)).toBe("1 fewer visitor");
	});
	it("joins separate session queries by label and rejects a different period or site", async () => {
		const q = view("from=2026-03-01&to=2026-03-07");
		const range = {
			from_date: q.dates.from,
			to_date: q.dates.to,
			time_zone: site.timeZone,
			from: "",
			to: "",
		};
		const data = {
			site_id: site.id,
			range,
			dimension: "channel",
			rows: [{ value: "search", metrics: { visitors: 5 } }],
		};
		request.mockResolvedValueOnce({ data }).mockResolvedValueOnce({
			data: {
				...data,
				rows: [
					{ value: "paid", metrics: { bounce_rate: 1 } },
					{ value: "search", metrics: { bounce_rate: 0.4 } },
				],
			},
		});
		const results = await breakdown(q, q.dates, "channel");
		expect(results?.rows[0]?.metrics).toEqual({
			visitors: 5,
			bounce_rate: 0.4,
		});
		expect(request.mock.calls.map((c) => c[1].body.metrics)).toEqual([
			["visitors", "pageviews"],
			["sessions", "bounce_rate"],
		]);
		expect(aligned(q, q.prior, data)).toBe(false);
		expect(aligned(q, q.dates, { ...data, site_id: "other" })).toBe(false);
		request.mockResolvedValueOnce({
			data: { ...data, range: { ...range, time_zone: "UTC" } },
		});
		expect(await breakdown(q, q.dates, "channel")).toBeNull();
	});
});
