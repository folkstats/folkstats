import { expect, it } from "vitest";
import { ingestPass, measure } from "./score.mjs";

it("fails a slow stub at warm p95, even with one fast outlier", async () => {
	let now = 0,
		calls = 0;
	const result = await measure(
		1000,
		async () => {
			now += ++calls === 5 ? 10 : 1200;
			return true;
		},
		() => now,
	);
	expect(result.pass).toBe(false);
	expect(result.p95).toEqual(1200);
	expect(calls).toBe(23);
});
it("excludes three warmups, accepts one slow tail and rejects a tie or bad response", async () => {
	const sample = async (ms, bad) => {
		let n = 0,
			now = 0;
		return measure(
			1000,
			async () => {
				now += ++n <= 4 ? 2000 : ms;
				return n !== bad;
			},
			() => now,
		);
	};
	expect((await sample(999)).pass).toBe(true);
	expect((await sample(1000)).pass).toBe(false);
	expect((await sample(999, 5)).pass).toBe(false);
	expect((await sample(999, 2)).pass).toBe(false);
});
it("rejects drops, missing writes, failed requests, low rates or missing samples", () => {
	const data = {
		stored: 6000,
		accepted: 6000,
		dashboards: 12,
		drops: {},
		seconds: 61,
		memory: [{ postgres: 10, server: 9, dashboard: 8 }],
	};
	expect(ingestPass(data)).toBe(true);
	for (const wrong of [
		{ stored: 5999 },
		{ accepted: 5999 },
		{ dashboards: 11 },
		{ seconds: 67 },
		{ drops: { site_rate: 1 } },
		{ memory: [] },
		{ memory: [{ postgres: 1, server: 2 }] },
	]) {
		expect(ingestPass({ ...data, ...wrong })).toBe(false);
	}
});
