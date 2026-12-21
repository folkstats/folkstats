import { expect, it, vi } from "vitest";
import { mix } from "./judge.mjs";
import { drive, expected, pages } from "./workload.mjs";

const requests = mix("2026-12-01");
it("covers a hundred distinct resources with heavier traffic and two placements on the busiest", () => {
	const profiles = pages();
	expect(profiles.size).toBe(100);
	expect(profiles.get("p_01").owner).toBe("fern");
	expect([...profiles.get("p_01").links.keys()]).toEqual(["l_01", "l_02"]);
	expect(profiles.get("p_04").owner).toBe("moss");
	expect(expected(requests[0])).toMatchObject({
		views: 1050,
		visitors: 1050,
		clicks: 350,
	});
});
it("awaits four concurrent customers per wave and starts both background flows even on short phases", async () => {
	let active = 0,
		peak = 0;
	const result = await drive(requests, {
		report: async (r) => {
			active++;
			peak = Math.max(active, peak);
			await Promise.resolve();
			active--;
			return { status: 200, body: r.id };
		},
		collect: async () => false,
		totals: async () => ({ status: 503, correct: false }),
	});
	expect(peak).toBe(4);
	expect(result.rows.map((r) => r.body)).toEqual(requests.map((r) => r.id));
	expect(result.attempts).toBeGreaterThan(0);
	expect(result.accepted).toBe(0);
	expect(result.site[0].status).toBe(503);
});
it("checks ownership against the last cached page under the opposite login", async () => {
	const { deniedForOtherOwner } = await import("./measure.mjs");
	const last = requests.at(-1);
	for (const [status, answer] of [
		[404, true],
		[200, false],
		[503, false],
	]) {
		expect(
			await deniedForOtherOwner(async (r) => {
				expect(r.owner).not.toBe(last.owner);
				expect(r.path).toBe(last.path);
				return { status, body: { status: "missing" } };
			}, last),
		).toBe(answer);
	}
});

// Advance the monotonic clock faster than the timers to simulate late
// callbacks deterministically, without waiting on the test machine.
async function simulate(clock, duration) {
	vi.useFakeTimers({ now: 0 });
	const time = vi
		.spyOn(performance, "now")
		.mockImplementation(() => clock(Date.now()));
	try {
		const views = [],
			reads = [];
		const phase = drive(requests.slice(0, 1), {
			report: () =>
				new Promise((resolve) =>
					setTimeout(() => resolve({ status: 200 }), duration),
				),
			collect: async () => views.push(performance.now()) > 0,
			totals: async () => reads.push(performance.now()),
		});
		await vi.advanceTimersByTimeAsync(duration);
		const result = await phase;
		await vi.advanceTimersByTimeAsync(2000);
		expect(views).toHaveLength(result.attempts);
		expect(reads).toHaveLength(result.site.length);
		return { views, reads };
	} finally {
		time.mockRestore();
		vi.useRealTimers();
	}
}

it("keeps collection and site reads aligned with phase start despite repeated lateness", async () => {
	const { views, reads } = await simulate((ms) => ms * 1.05, 4400);
	expect(views).toHaveLength(47);
	expect(reads).toHaveLength(5);
	for (const [i, t] of views.entries()) {
		expect(t).toBeGreaterThanOrEqual(i * 100);
		expect(t).toBeLessThan(i * 100 + 10);
	}
});
it("skips missed slots on a long stall without a catch-up burst or post-phase tick", async () => {
	const { views, reads } = await simulate(
		(ms) => (ms < 100 ? ms : ms + 995),
		360,
	);
	expect(views).toEqual([0, 1095, 1200, 1300]);
	expect(reads).toEqual([0, 1095]);
});
it("waits for the monotonic deadline when a callback wakes early", async () => {
	const { views } = await simulate((ms) => ms * 0.99, 220);
	expect(views).toHaveLength(3);
	expect(views[1]).toBeGreaterThanOrEqual(100);
	expect(views[2]).toBeGreaterThanOrEqual(200);
});
