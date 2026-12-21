import { afterEach, describe, expect, it, vi } from "vitest";
import { createDropCounter, DROP_FLUSH_INTERVAL_MS } from "./drops.js";
import { createLogger } from "./log.js";
import type { DropRow } from "./store/drop-store.js";

const SITE = "00000000-0000-4000-8000-0000000000d1";

function recorder(fail = false) {
	const writes: DropRow[][] = [];
	let failing = fail;
	return {
		writes,
		setFailing: (value: boolean) => {
			failing = value;
		},
		store: {
			addDrops: async (rows: DropRow[]) => {
				if (failing) {
					throw Object.assign(new Error("down"), { code: "57P01" });
				}
				writes.push(rows.map((row) => ({ ...row })));
			},
		},
	};
}

afterEach(() => {
	vi.useRealTimers();
});

describe("the drop counter (#66)", () => {
	it("adds the drops of a site, a day and a reason in memory and writes them in one statement", async () => {
		const { writes, store } = recorder();
		const lines: string[] = [];
		const counter = createDropCounter({
			store,
			logger: createLogger((line) => lines.push(line)),
			now: () => new Date("2026-12-09T23:59:59Z"),
		});
		for (let i = 0; i < 3; i++) counter.note(SITE, "site_rate");
		counter.note(SITE, "hostname_not_allowed");
		counter.note(null, "unknown_site");
		counter.note(null, "unknown_site");
		await counter.flush();
		expect(writes).toHaveLength(1);
		expect(
			[...(writes[0] as DropRow[])].sort((a, b) =>
				a.reason.localeCompare(b.reason),
			),
		).toEqual([
			{
				siteId: SITE,
				day: "2026-12-09",
				reason: "hostname_not_allowed",
				count: 1,
			},
			{ siteId: SITE, day: "2026-12-09", reason: "site_rate", count: 3 },
			{ siteId: null, day: "2026-12-09", reason: "unknown_site", count: 2 },
		]);
		// Nothing is held after a write that worked.
		await counter.flush();
		expect(writes).toHaveLength(1);
		expect(lines).toEqual([]);
	});

	it("cuts days in UTC", async () => {
		const { writes, store } = recorder();
		let now = new Date("2026-12-09T23:59:59.999Z");
		const counter = createDropCounter({
			store,
			logger: createLogger(() => {}),
			now: () => now,
		});
		counter.note(SITE, "address_rate");
		now = new Date("2026-12-10T00:00:00Z");
		counter.note(SITE, "address_rate");
		await counter.flush();
		expect(writes[0]?.map((row) => row.day).sort()).toEqual([
			"2026-12-09",
			"2026-12-10",
		]);
	});

	it("writes about once a second without being asked", async () => {
		vi.useFakeTimers();
		const { writes, store } = recorder();
		const counter = createDropCounter({
			store,
			logger: createLogger(() => {}),
		});
		counter.note(SITE, "body_too_large");
		await vi.advanceTimersByTimeAsync(DROP_FLUSH_INTERVAL_MS - 1);
		expect(writes).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(writes).toHaveLength(1);
	});

	it("keeps the counts of a write that fails, logs the class and the code once, and adds them to the next", async () => {
		const { writes, store, setFailing } = recorder(true);
		const lines: string[] = [];
		const counter = createDropCounter({
			store,
			logger: createLogger((line) => lines.push(line)),
			now: () => new Date("2026-12-09T12:00:00Z"),
		});
		counter.note(SITE, "site_rate");
		expect(await counter.flush()).toBe(false);
		counter.note(SITE, "site_rate");
		expect(await counter.flush()).toBe(false);
		expect(lines).toHaveLength(1);
		const entry = JSON.parse(lines[0] as string);
		expect(entry).toMatchObject({
			level: "error",
			event: "drop_counts_failed",
			count: 1,
			error_class: "Error",
			error_code: "57P01",
		});
		expect(lines[0]).not.toContain(SITE);
		setFailing(false);
		expect(await counter.flush()).toBe(true);
		expect(writes).toEqual([
			[{ siteId: SITE, day: "2026-12-09", reason: "site_rate", count: 2 }],
		]);
	});

	it("drains what it holds", async () => {
		const { writes, store } = recorder();
		const counter = createDropCounter({
			store,
			logger: createLogger(() => {}),
		});
		counter.note(SITE, "excluded_path");
		await counter.drain();
		expect(writes.flat().map((row) => row.count)).toEqual([1]);
	});

	it("never holds more rows than its cap, and counts the drops it could not hold", async () => {
		const { writes, store } = recorder();
		const counter = createDropCounter({
			store,
			logger: createLogger(() => {}),
			maxRows: 2,
		});
		counter.note("00000000-0000-4000-8000-000000000001", "site_rate");
		counter.note("00000000-0000-4000-8000-000000000002", "site_rate");
		counter.note("00000000-0000-4000-8000-000000000003", "site_rate");
		// A row it holds still counts.
		counter.note("00000000-0000-4000-8000-000000000001", "site_rate");
		expect(counter.unheld()).toBe(1);
		await counter.flush();
		expect(
			(writes[0] ?? []).map((row) => [row.siteId?.slice(-1), row.count]),
		).toEqual([
			["1", 2],
			["2", 1],
		]);
	});
});

describe("the review of #66: the lines about counts that were not written", () => {
	const site = (n: number) => `00000000-0000-4000-8000-0000000000e${n}`;
	const events = (lines: string[]) =>
		lines.map((line) => JSON.parse(line) as { event: string; count: number });

	it("logs a failed write and a full counter on limits of their own, and the lines add up to what was lost", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-09T10:00:00Z"));
		const { store } = recorder(true);
		const lines: string[] = [];
		const counter = createDropCounter({
			store,
			logger: createLogger((line) => lines.push(line)),
			maxRows: 1,
		});
		counter.note(site(1), "site_rate");
		await counter.flush(); // fails, and keeps its row
		for (let n = 2; n <= 9; n++) {
			vi.setSystemTime(Date.now() + 5_000);
			counter.note(site(n), "site_rate"); // no room
			await counter.flush();
		}
		// The full counter has a line in the first minute, beside the failed write.
		expect(events(lines).map((line) => line.event)).toEqual([
			"drop_counts_failed",
			"drop_counts_full",
		]);
		vi.setSystemTime(Date.now() + 61_000);
		counter.note(site(2), "site_rate"); // no room
		await counter.flush();
		const logged = events(lines);
		const lost = logged
			.filter((line) => line.event === "drop_counts_full")
			.reduce((sum, line) => sum + line.count, 0);
		expect(lost).toBe(counter.unheld());
		expect(lost).toBe(9);
	});

	it("logs what a drain at shutdown could not write, every time", async () => {
		const { store } = recorder(true);
		const lines: string[] = [];
		const counter = createDropCounter({
			store,
			logger: createLogger((line) => lines.push(line)),
		});
		counter.note(site(1), "site_rate");
		counter.note(site(1), "site_rate");
		counter.note(null, "unknown_site");
		await counter.flush(); // the failed write's line uses the minute
		await counter.drain();
		const last = events(lines).at(-1);
		expect(last).toMatchObject({ event: "drop_counts_unwritten", count: 3 });
	});
});
