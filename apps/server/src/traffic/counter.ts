import type { DropHealth } from "../drops.js";
import { describeError, type Logger } from "../log.js";
import type {
	TrafficCountRow,
	TrafficCountStore,
} from "../store/traffic-count-store.js";

/**
 * The counts of the traffic rules (#114). Ingest notes here each browser
 * event a rule marked `internal`, with its site and the rule's name, and
 * nothing else of the request. The counts are written as the drop counts are
 * (#66): one statement at most about once a second adds what was noted to the
 * stored count of each site, UTC day and rule, and no request waits for the
 * database.
 *
 * A failed write keeps its counts for the next one, up to `maxRows`, and the
 * shutdown hook drains it. `health` says what it knows of its own failures,
 * in the shape of the drop counter's, and the route shows it, so "no rule
 * matched" and "the counts could not be written" never look the same. A line
 * it logs holds a count, and for a failed write the class and the code of the
 * error, never a site or a rule.
 */

export const TRAFFIC_FLUSH_INTERVAL_MS = 1_000;
/** Far more rows than an install of the target size makes in a second. */
export const MAX_HELD_TRAFFIC_ROWS = 10_000;
const LOG_INTERVAL_MS = 60_000;

/** What ingest needs. */
export interface TrafficCountSink {
	note(siteId: string, rule: string): void;
	health?(): DropHealth;
}

export interface TrafficCounter extends TrafficCountSink {
	flush(): Promise<boolean>;
	drain(): Promise<void>;
	health(): DropHealth;
}

export interface TrafficCounterOptions {
	store: Pick<TrafficCountStore, "addTrafficCounts">;
	logger: Logger;
	now?: () => Date;
	maxRows?: number;
}

export function createTrafficCounter(
	options: TrafficCounterOptions,
): TrafficCounter {
	const now = options.now ?? (() => new Date());
	const maxRows = options.maxRows ?? MAX_HELD_TRAFFIC_ROWS;
	const since = now();
	const held = new Map<string, TrafficCountRow>();
	let timer: ReturnType<typeof setTimeout> | null = null;
	let flushing: Promise<boolean> | null = null;
	let lost = 0;
	// Lost counts that no line has named yet. Carried until one does.
	let lostPending = 0;
	let failedWrites = 0;
	let lastFailedAt: Date | null = null;
	let failing = false;
	const lastLoggedAt = {
		traffic_counts_failed: Number.NEGATIVE_INFINITY,
		traffic_counts_full: Number.NEGATIVE_INFINITY,
	};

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
		if (lostPending === 0) return;
		if (
			logOnce({
				level: "warn",
				event: "traffic_counts_full",
				count: lostPending,
			})
		) {
			lostPending = 0;
		}
	};

	function add(row: TrafficCountRow): boolean {
		const key = `${row.siteId}|${row.day}|${row.rule}`;
		const found = held.get(key);
		if (found !== undefined) {
			found.count += row.count;
			return true;
		}
		if (held.size >= maxRows) return false;
		held.set(key, { ...row });
		return true;
	}

	function schedule() {
		if (timer !== null || flushing !== null || held.size === 0) return;
		timer = setTimeout(() => {
			timer = null;
			void flush();
		}, TRAFFIC_FLUSH_INTERVAL_MS);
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
				await options.store.addTrafficCounts(batch);
				failing = false;
				return true;
			} catch (error) {
				failing = true;
				failedWrites++;
				lastFailedAt = now();
				for (const row of batch) {
					if (!add(row)) {
						lost += row.count;
						lostPending += row.count;
					}
				}
				logOnce({
					level: "error",
					event: "traffic_counts_failed",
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

	return {
		note(siteId, rule) {
			const day = now().toISOString().slice(0, 10);
			if (!add({ siteId, day, rule, count: 1 })) {
				lost++;
				lostPending++;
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
			let left = lostPending;
			for (const row of held.values()) left += row.count;
			if (left > 0) {
				options.logger.log({
					level: "error",
					event: "traffic_counts_unwritten",
					count: left,
				});
				lostPending = 0;
			}
		},
		health: () => ({
			since,
			complete: !failing && lost === 0,
			failing,
			failedWrites,
			lastFailedAt,
			lost,
		}),
	};
}
