import { describeError, type Logger } from "./log.js";

/**
 * The time of the last test event of each site (#38). A test event is checked
 * like any other and is then not written to the events table, so the only
 * trace it leaves is one time for its site. That time is written the way
 * events are (#21). An accepted test event is noted in memory, which costs
 * nothing, and one write a second at most carries the latest time of every
 * site that had one. No request waits for the database, and a burst of test
 * events is one statement.
 *
 * It holds a site id and a time and never anything a visitor wrote. A failed
 * write keeps its marks, and the next try is one interval later. `drain`
 * writes what is waiting, and the shutdown hook calls it before the pool
 * closes.
 */

export const TEST_MARK_FLUSH_INTERVAL_MS = 1_000;
/** Marks are held for the sites that sent a test event. A site is one entry. */
const MAX_HELD_SITES = 10_000;
/** A line about a failing write comes at most this often. */
const LOG_INTERVAL_MS = 60_000;

export interface TestEventMark {
	siteId: string;
	at: Date;
}

/** What ingest needs. */
export interface TestEventSink {
	add(siteId: string, at: Date): void;
}

export interface TestEventMarks extends TestEventSink {
	/** Writes now, or waits for the write that is running. */
	flush(): Promise<boolean>;
	drain(): Promise<void>;
}

export interface TestEventMarksOptions {
	sites: { recordTestEvents(marks: TestEventMark[]): Promise<void> };
	logger: Logger;
}

export function createTestEventMarks(
	options: TestEventMarksOptions,
): TestEventMarks {
	const held = new Map<string, Date>();
	let timer: ReturnType<typeof setTimeout> | null = null;
	let flushing: Promise<boolean> | null = null;
	let lastLoggedAt = Number.NEGATIVE_INFINITY;

	function clearTimer() {
		if (timer !== null) clearTimeout(timer);
		timer = null;
	}

	function schedule() {
		if (timer !== null || flushing !== null || held.size === 0) return;
		timer = setTimeout(() => {
			timer = null;
			void flush();
		}, TEST_MARK_FLUSH_INTERVAL_MS);
		timer.unref();
	}

	function flush(): Promise<boolean> {
		if (flushing !== null) return flushing;
		clearTimer();
		if (held.size === 0) return Promise.resolve(true);
		const batch = [...held].map(([siteId, at]) => ({ siteId, at }));
		flushing = (async () => {
			try {
				await options.sites.recordTestEvents(batch);
				// A mark added meanwhile for the same site may be newer. Keep it.
				for (const mark of batch) {
					if (held.get(mark.siteId)?.getTime() === mark.at.getTime()) {
						held.delete(mark.siteId);
					}
				}
				return true;
			} catch (error) {
				const now = Date.now();
				if (now - lastLoggedAt >= LOG_INTERVAL_MS) {
					lastLoggedAt = now;
					options.logger.log({
						level: "error",
						event: "test_event_marks_failed",
						count: batch.length,
						...describeError(error),
					});
				}
				return false;
			} finally {
				flushing = null;
				schedule();
			}
		})();
		return flushing;
	}

	return {
		add(siteId, at) {
			const known = held.get(siteId);
			if (known === undefined && held.size >= MAX_HELD_SITES) return;
			if (known === undefined || at > known) held.set(siteId, at);
			schedule();
		},
		flush,
		async drain() {
			clearTimer();
			// Two tries, so a mark added during the first write is written too.
			for (let attempt = 0; attempt < 2 && held.size > 0; attempt++) {
				await flush();
			}
		},
	};
}
