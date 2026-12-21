import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LogEntry } from "./log.js";
import {
	createTestEventMarks,
	TEST_MARK_FLUSH_INTERVAL_MS,
} from "./test-event-marks.js";

/**
 * The time of the last test event of each site is written in batches, like
 * events are (#21). It is driven with fake timers and a store that records
 * what it is asked to write.
 */
beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";

function setup(fail = 0) {
	const writes: { siteId: string; at: Date }[][] = [];
	let failures = fail;
	const lines: LogEntry[] = [];
	const marks = createTestEventMarks({
		sites: {
			recordTestEvents: async (batch) => {
				if (failures > 0) {
					failures--;
					throw new Error("down");
				}
				writes.push(batch);
			},
		},
		logger: { log: (entry) => lines.push(entry) },
	});
	return { marks, writes, lines };
}

describe("the marks of test events", () => {
	it("writes nothing when a mark is added, and one batch a second later", async () => {
		const { marks, writes } = setup();
		marks.add(A, new Date("2026-12-07T10:00:00Z"));
		expect(writes).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(TEST_MARK_FLUSH_INTERVAL_MS - 1);
		expect(writes).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(writes).toEqual([
			[{ siteId: A, at: new Date("2026-12-07T10:00:00Z") }],
		]);
	});

	it("turns many test events into one write with the latest time of each site", async () => {
		const { marks, writes } = setup();
		for (let i = 0; i < 200; i++) {
			marks.add(A, new Date(Date.UTC(2026, 11, 7, 10, 0, i % 50)));
		}
		marks.add(B, new Date("2026-12-07T09:00:00Z"));
		marks.add(A, new Date("2026-12-07T09:59:00Z"));
		await vi.advanceTimersByTimeAsync(TEST_MARK_FLUSH_INTERVAL_MS);
		expect(writes).toHaveLength(1);
		expect(writes[0]).toEqual([
			{ siteId: A, at: new Date("2026-12-07T10:00:49Z") },
			{ siteId: B, at: new Date("2026-12-07T09:00:00Z") },
		]);
	});

	it("keeps its marks when a write fails, tries again, and logs without text from a request", async () => {
		const { marks, writes, lines } = setup(1);
		marks.add(A, new Date("2026-12-07T10:00:00Z"));
		await vi.advanceTimersByTimeAsync(TEST_MARK_FLUSH_INTERVAL_MS);
		expect(writes).toHaveLength(0);
		expect(lines.map((line) => line.event)).toEqual([
			"test_event_marks_failed",
		]);
		await vi.advanceTimersByTimeAsync(TEST_MARK_FLUSH_INTERVAL_MS);
		expect(writes).toHaveLength(1);
	});

	it("writes what is waiting when drained", async () => {
		const { marks, writes } = setup();
		marks.add(B, new Date("2026-12-07T10:00:00Z"));
		await marks.drain();
		expect(writes).toHaveLength(1);
		await marks.drain();
		expect(writes).toHaveLength(1);
	});
});
