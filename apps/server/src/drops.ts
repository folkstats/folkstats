import type { DropReason } from "@folkstats/core";
import { describeError, type Logger } from "./log.js";
import type { DropRow, DropStore } from "./store/drop-store.js";

/**
 * The drop counter (#66). Every drop of ingest is noted here with its site
 * (or none) and its reason, which costs an addition in memory. The counts are
 * written the way events are (#21): one statement at most about once a
 * second adds what was noted to the stored count of each site, UTC day and
 * reason, so a count survives a restart. No request waits for the database.
 *
 * A failed write keeps its counts, and they are added to the next one. The
 * shutdown hook calls `drain` after the event buffer has drained, because the
 * buffer can still drop an event it cannot store, and before the pool closes.
 *
 * It holds a site id, a day, a reason and a number, never anything a sender
 * wrote. A line about a failed write holds a count, the class and the code
 * of the error. It and the line about lost drops each come once a minute at
 * most, on limits of their own, and a lost count no line has named yet is
 * carried to the next. `drain` always says what it could not write.
 * `health` says what the counter knows of its own failures, and the drop
 * routes show it, so a reader can tell "nothing dropped" from "not counted".
 */

export const DROP_FLUSH_INTERVAL_MS = 1_000;
/** Far more rows than an install of the target size makes in a second. */
export const MAX_HELD_DROP_ROWS = 10_000;
const LOG_INTERVAL_MS = 60_000;

/** What ingest and the buffer need. */
export interface DropSink {
	note(siteId: string | null, reason: DropReason): void;
	/** What the counter knows of its own failures. A sink that counts nothing has none. */
	health?(): DropHealth;
}

/**
 * What a counter knows of its own failures since its process started, so a
 * reader can tell "nothing was dropped" from "the counts could not be
 * written" (the review of #66).
 */
export interface DropHealth {
	/** When this counter started, at process start. */
	since: Date;
	/** No drop was lost and the last write went through, so the stored counts hold every drop. */
	complete: boolean;
	/** The last write failed and none has worked since. Its counts are held for the next. */
	failing: boolean;
	/** Writes of the counts that failed since start. */
	failedWrites: number;
	/** When the last write failed, or null. */
	lastFailedAt: Date | null;
	/** Drops noted while the counter held its most rows, which no count holds. */
	lost: number;
}

export interface DropCounter extends DropSink {
	/** Writes now, or waits for the write that is running. True when it was written. */
	flush(): Promise<boolean>;
	/** Writes what is held, and logs what it could not write. */
	drain(): Promise<void>;
	/** Drops noted while the counter held its most rows, since start. Logged too. */
	unheld(): number;
	health(): DropHealth;
}

export interface DropCounterOptions {
	store: Pick<DropStore, "addDrops">;
	logger: Logger;
	now?: () => Date;
	maxRows?: number;
}

/** A sink that counts nothing, for code that was given no counter. */
export const NO_DROPS: DropSink = { note() {} };

export function createDropCounter(options: DropCounterOptions): DropCounter {
	const now = options.now ?? (() => new Date());
	const maxRows = options.maxRows ?? MAX_HELD_DROP_ROWS;
	const since = now();
	const held = new Map<string, DropRow>();
	let timer: ReturnType<typeof setTimeout> | null = null;
	let flushing: Promise<boolean> | null = null;
	let unheld = 0;
	// Lost drops that no line has named yet. Carried until one does.
	let unheldPending = 0;
	let failedWrites = 0;
	let lastFailedAt: Date | null = null;
	let failing = false;
	// Each kind of line has its own limit, so one never hides the other.
	const lastLoggedAt = {
		drop_counts_failed: Number.NEGATIVE_INFINITY,
		drop_counts_full: Number.NEGATIVE_INFINITY,
	};

	/** True when the line was written, false when the minute is not over. */
	const logOnce = (
		entry: Parameters<Logger["log"]>[0] & { event: keyof typeof lastLoggedAt },
	): boolean => {
		const at = Date.now();
		if (at - lastLoggedAt[entry.event] < LOG_INTERVAL_MS) return false;
		lastLoggedAt[entry.event] = at;
		options.logger.log(entry);
		return true;
	};

	const reportLost = () => {
		if (unheldPending === 0) return;
		const logged = logOnce({
			level: "warn",
			event: "drop_counts_full",
			count: unheldPending,
		});
		if (logged) unheldPending = 0;
	};

	function schedule() {
		if (timer !== null || flushing !== null || held.size === 0) return;
		timer = setTimeout(() => {
			timer = null;
			void flush();
		}, DROP_FLUSH_INTERVAL_MS);
		timer.unref();
	}

	function flush(): Promise<boolean> {
		if (flushing !== null) return flushing;
		if (timer !== null) clearTimeout(timer);
		timer = null;
		reportLost();
		if (held.size === 0) return Promise.resolve(true);
		// The rows leave memory now. A failed write puts its counts back.
		const batch = [...held.values()];
		held.clear();
		flushing = (async () => {
			try {
				await options.store.addDrops(batch);
				failing = false;
				return true;
			} catch (error) {
				failing = true;
				failedWrites++;
				lastFailedAt = now();
				for (const row of batch) {
					if (!add(row.siteId, row.day, row.reason, row.count)) {
						unheld += row.count;
						unheldPending += row.count;
					}
				}
				logOnce({
					level: "error",
					event: "drop_counts_failed",
					count: batch.length,
					...describeError(error),
				});
				reportLost();
				return false;
			} finally {
				flushing = null;
				schedule();
			}
		})();
		return flushing;
	}

	function add(
		siteId: string | null,
		day: string,
		reason: DropReason,
		count: number,
	): boolean {
		const key = `${siteId ?? ""}|${day}|${reason}`;
		const row = held.get(key);
		if (row !== undefined) {
			row.count += count;
			return true;
		}
		if (held.size >= maxRows) return false;
		held.set(key, { siteId, day, reason, count });
		return true;
	}

	return {
		note(siteId, reason) {
			const day = now().toISOString().slice(0, 10);
			if (!add(siteId, day, reason, 1)) {
				unheld++;
				unheldPending++;
			}
			schedule();
		},
		flush,
		async drain() {
			if (timer !== null) clearTimeout(timer);
			timer = null;
			// Two tries, so what was noted during the first write is written too.
			for (let attempt = 0; attempt < 2; attempt++) {
				if (flushing !== null) await flushing;
				if (held.size === 0) break;
				await flush();
			}
			// The process is ending, so what is left is lost. One line says how
			// much, whatever lines came before it.
			let left = unheldPending;
			for (const row of held.values()) left += row.count;
			if (left > 0) {
				options.logger.log({
					level: "error",
					event: "drop_counts_unwritten",
					count: left,
				});
				unheldPending = 0;
			}
		},
		unheld: () => unheld,
		health: () => ({
			since,
			complete: !failing && unheld === 0,
			failing,
			failedWrites,
			lastFailedAt,
			lost: unheld,
		}),
	};
}
