import { describe, expect, it } from "vitest";
import { DEFAULT_LEASE_MS, JOB_NAME } from "./definition.js";
import {
	lateResolutionJob,
	maintenanceJobs,
	stripeLinkJobs,
} from "./schedules.js";

/**
 * The maintenance jobs (#63 and #102), with a store that records what it is asked.
 * Each replaces work that was done lazily, or not at all, before.
 */

const NOW = new Date("2026-12-10T12:34:56.000Z");

function recorder() {
	const calls: unknown[][] = [];
	return {
		calls,
		store: {
			purge: async (at: Date) => {
				calls.push(["purge", at]);
			},
			ensurePartitions: async (
				from: Date,
				to: Date,
				options?: { lockTimeoutMs?: number; statementTimeoutMs?: number },
			) => {
				calls.push(["ensurePartitions", from, to, options]);
				return [];
			},
			deleteExpiredVisitors: async (at: Date) => {
				calls.push(["deleteExpiredVisitors", at]);
			},
			deleteSaltsBefore: async (day: string) => {
				calls.push(["deleteSaltsBefore", day]);
				return 0;
			},
			deleteServerEventKeysBefore: async (before: Date) => {
				calls.push(["deleteServerEventKeysBefore", before]);
				return 0;
			},
		},
	};
}

const byName = (store: ReturnType<typeof recorder>["store"]) =>
	new Map(maintenanceJobs({ store }).map((job) => [job.name, job]));

describe("the maintenance jobs", () => {
	it("are four, with names the runner takes, a sentence each and an interval", () => {
		const jobs = maintenanceJobs({ store: recorder().store });
		expect(jobs.map((job) => job.name)).toEqual([
			"partitions_ahead",
			"old_salts",
			"old_server_event_keys",
			"purge",
		]);
		for (const job of jobs) {
			expect(job.name).toMatch(JOB_NAME);
			expect(job.summary).toMatch(/^[A-Z].*\.$/);
			expect(job.everyMs).toBeGreaterThan(0);
		}
	});

	it("runs the daily purge with the attempt time", async () => {
		const r = recorder();
		const job = byName(r.store).get("purge");
		await job?.run({ now: NOW });
		expect(r.calls).toEqual([["purge", NOW]]);
		expect(job?.everyMs).toBe(86400000);
	});
	it("makes the partitions of this month and the three after it, once a day", async () => {
		const r = recorder();
		const job = byName(r.store).get("partitions_ahead");
		await job?.run({ now: NOW });
		expect(r.calls).toEqual([
			[
				"ensurePartitions",
				NOW,
				// The first instant after March 2027, the third month after December.
				new Date("2027-04-01T00:00:00.000Z"),
				// Every insert queues behind its wait for the lock, so it is short,
				// and the scan of the default partition under the lock is bounded.
				{ lockTimeoutMs: 2_000, statementTimeoutMs: 10_000 },
			],
		]);
		expect(job?.everyMs).toBe(24 * 60 * 60_000);
	});

	it("deletes the salts of the days before yesterday, once an hour", async () => {
		const r = recorder();
		const job = byName(r.store).get("old_salts");
		await job?.run({ now: NOW });
		expect(r.calls).toEqual([
			["deleteSaltsBefore", "2026-12-09"],
			["deleteExpiredVisitors", NOW],
		]);
		expect(job?.everyMs).toBe(60 * 60_000);
	});

	it("deletes the idempotency keys of server events older than 48 hours, once an hour", async () => {
		const r = recorder();
		const job = byName(r.store).get("old_server_event_keys");
		await job?.run({ now: NOW });
		expect(r.calls).toEqual([
			[
				"deleteServerEventKeysBefore",
				new Date(NOW.getTime() - 48 * 60 * 60_000),
			],
		]);
		expect(job?.everyMs).toBe(60 * 60_000);
	});

	it("lets a failure reach the runner, which retries it", async () => {
		const r = recorder();
		r.store.deleteSaltsBefore = async () => {
			throw new Error("down");
		};
		await expect(
			byName(r.store).get("old_salts")?.run({ now: NOW }),
		).rejects.toThrow("down");
	});
});

describe("the expiry of Stripe subscription links (review of #264)", () => {
	it("deletes the links stored more than 21 days ago, once an hour", async () => {
		const asked: Date[] = [];
		const others: Date[] = [];
		const [job] = stripeLinkJobs({
			links: {
				deleteSubscriptionCheckoutsBefore: async (before: Date) => {
					asked.push(before);
					return 0;
				},
				deleteOtherPaymentsBefore: async (before: Date) => {
					others.push(before);
					return 0;
				},
			},
		});
		expect(job?.name).toBe("old_stripe_links");
		expect(job?.name).toMatch(JOB_NAME);
		expect(job?.summary).toMatch(/^[A-Z].*\.$/);
		await job?.run({ now: NOW });
		// 14 days of a bank debit, 3 days of Stripe's retries and 4 of margin.
		expect(asked).toEqual([new Date("2026-11-19T12:34:56.000Z")]);
		// The payments counted as another site's are kept 400 days (#265).
		expect(others).toEqual([new Date("2025-11-05T12:34:56.000Z")]);
		expect(job?.everyMs).toBe(60 * 60_000);
	});
});

describe("the pass of late resolution (#24)", () => {
	it("runs hourly within the default lease, with the runner's clock and the pass's own bounds", async () => {
		const runs: unknown[] = [];
		const job = lateResolutionJob({
			settle: async (run) => {
				runs.push(run);
				return { examined: 0, changed: 0, complete: true };
			},
		});
		expect(job.name).toBe("late_resolution");
		expect(job.name).toMatch(JOB_NAME);
		expect(job.summary).toMatch(/^[A-Z].*\.$/);
		expect(job.everyMs).toBe(60 * 60_000);
		// The default lease, which a run of 10,000 rows finishes well within.
		expect(job.leaseMs).toBeUndefined();
		expect(DEFAULT_LEASE_MS).toBe(15 * 60_000);
		await job.run({ now: NOW });
		// No batch size or row limit from the job, so the pass's defaults hold.
		expect(runs).toEqual([{ now: NOW }]);
	});

	it("lets a failure of the pass reach the runner, which retries it", async () => {
		const job = lateResolutionJob({
			settle: async () => {
				throw new Error("lock timeout");
			},
		});
		await expect(job.run({ now: NOW })).rejects.toThrow("lock timeout");
	});
});
