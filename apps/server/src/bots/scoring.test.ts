import { describe, expect, it } from "vitest";
import { type Evidence, judge, RULES } from "./scoring.js";

const pages = (n: number, gap: number, unique = false) =>
	Array.from({ length: n }, (_, i) => ({
		at: i * gap,
		path: unique ? "/" + i : "/",
	}));
const normal: Evidence = {
	automation: 0,
	requestsOnly: false,
	runsScript: true,
	sessions: 1,
	pages: [],
};

describe("synthetic visits (#113)", () => {
	for (const [reason, hit, miss] of [
		[
			"automation",
			{ automation: 1, pages: pages(60, 121) },
			{ automation: 0, pages: pages(60, 121) },
		],
		[
			"speed",
			{ automation: 2, pages: pages(60, 121) },
			{ automation: 2, pages: pages(59, 121) },
		],
		[
			"regular",
			{ automation: 1, pages: pages(12, 1010) },
			{ automation: 1, pages: pages(11, 1010) },
		],
		[
			"breadth",
			{ automation: 1, pages: pages(32, 101, true) },
			{ automation: 1, pages: pages(31, 101, true) },
		],
		[
			"script_free",
			{ requestsOnly: true, pages: pages(12, 1010) },
			{ requestsOnly: true, pages: pages(11, 1010) },
		],
		["burst", { automation: 1, sessions: 8 }, { automation: 1, sessions: 7 }],
	] as const) {
		it("needs " + reason + " at the threshold and misses just below", () => {
			expect(judge({ ...normal, ...hit }, RULES)).toContain(reason);
			expect(judge({ ...normal, ...miss }, RULES)).toEqual([]);
		});
	}
	it("does not mistake related flags, a single sign or a script-free site for a bot", () => {
		for (const signs of [
			{ automation: 3 },
			{ pages: pages(60, 50) },
			{ requestsOnly: true, pages: pages(12, 1010), runsScript: false },
			{
				pages: pages(12, 1010).map((p, i) => ({
					...p,
					at: p.at + (i % 2) * 100,
				})),
				automation: 1,
			},
			{ automation: 1, pages: pages(32, 101) },
		]) {
			expect(judge({ ...normal, ...signs }, RULES)).toEqual([]);
		}
	});
	it("honours thresholds without allowing a single weak sign to decide", () => {
		const hit = { ...normal, pages: pages(40, 100) };
		expect(judge({ ...hit, automation: 2 }, { ...RULES, speed: 40 })).toEqual([
			"automation",
			"speed",
		]);
		expect(judge(hit, { ...RULES, speed: 40 })).toEqual([]);
	});
});
