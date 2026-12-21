import type { DropHealth } from "../drops.js";
import { describeError, type Logger } from "../log.js";
import type { BotCountRow, BotCountStore } from "../store/bot-count-store.js";

/**
 * The counts of declared bots (#57). On a site whose `declared_bots` setting
 * is `count`, ingest notes each event of a declared bot here with its site,
 * its bot's name from the rules file and the cleaned path the event would
 * have stored. Nothing else of the request is kept. The counts are written
 * as the drop counts are (#66): one statement at most about once a second
 * adds what was noted to the stored count of each site, UTC day, bot and
 * path, and no request waits for the database.
 *
 * THE PATH CAP. A bot counts at most `BOT_PATH_CAP` distinct paths for a site
 * and a UTC day. Past that, a path is counted in the bot's `other` row, whose
 * path is null. An event that named no page is counted there too. The cap holds here for what this process has seen today, and
 * again in the statement that writes, against what is already stored, so a
 * restart cannot pass it. Two server processes writing at the same moment
 * could pass it by what they write at once.
 *
 * A failed write keeps its counts for the next one, up to `maxRows`, and the
 * shutdown hook drains it. `health` says what it knows of its own failures,
 * in the shape of the drop counter's, and the route shows it, so "no bot came"
 * and "the counts could not be written" never look the same.
 */

export const BOT_PATH_CAP = 200;
export const BOT_FLUSH_INTERVAL_MS = 1_000;
/** Far more rows than an install of the target size makes in a second. */
export const MAX_HELD_BOT_ROWS = 20_000;
const LOG_INTERVAL_MS = 60_000;

/** What ingest needs. */
export interface BotCountSink {
	/** A null path is an event that named no page, counted in the `other` row. */
	note(siteId: string, bot: string, path: string | null): void;
	health?(): DropHealth;
}

export interface BotCounter extends BotCountSink {
	flush(): Promise<boolean>;
	drain(): Promise<void>;
	health(): DropHealth;
}

export interface BotCounterOptions {
	store: Pick<BotCountStore, "addBotCounts">;
	logger: Logger;
	now?: () => Date;
	maxRows?: number;
	pathCap?: number;
}

export function createBotCounter(options: BotCounterOptions): BotCounter {
	const now = options.now ?? (() => new Date());
	const maxRows = options.maxRows ?? MAX_HELD_BOT_ROWS;
	const pathCap = options.pathCap ?? BOT_PATH_CAP;
	const since = now();
	const held = new Map<string, BotCountRow>();
	// The paths this process has counted today, by site and bot. Only the
	// current UTC day is kept.
	let seenDay = "";
	const seen = new Map<string, Set<string>>();
	let timer: ReturnType<typeof setTimeout> | null = null;
	let flushing: Promise<boolean> | null = null;
	let lost = 0;
	let lostPending = 0;
	let failedWrites = 0;
	let lastFailedAt: Date | null = null;
	let failing = false;
	const lastLoggedAt = {
		bot_counts_failed: Number.NEGATIVE_INFINITY,
		bot_counts_full: Number.NEGATIVE_INFINITY,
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
			logOnce({ level: "warn", event: "bot_counts_full", count: lostPending })
		) {
			lostPending = 0;
		}
	};

	function add(row: BotCountRow): boolean {
		const key = `${row.siteId}|${row.day}|${row.bot}|${row.path ?? ""}|${row.path === null ? "other" : "path"}`;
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
		}, BOT_FLUSH_INTERVAL_MS);
		timer.unref();
	}

	function flush(): Promise<boolean> {
		if (flushing !== null) return flushing;
		if (timer !== null) clearTimeout(timer);
		timer = null;
		reportLost();
		if (held.size === 0) return Promise.resolve(true);
		const batch = [...held.values()];
		held.clear();
		flushing = (async () => {
			try {
				await options.store.addBotCounts(batch, pathCap);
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
					event: "bot_counts_failed",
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
		note(siteId, bot, path) {
			const day = now().toISOString().slice(0, 10);
			if (day !== seenDay) {
				seen.clear();
				seenDay = day;
			}
			const pair = `${siteId}|${bot}`;
			let paths = seen.get(pair);
			if (paths === undefined) {
				paths = new Set();
				seen.set(pair, paths);
			}
			let counted: string | null = path;
			if (path !== null && !paths.has(path)) {
				if (paths.size < pathCap) paths.add(path);
				else counted = null;
			}
			if (!add({ siteId, day, bot, path: counted, count: 1 })) {
				lost++;
				lostPending++;
			}
			schedule();
		},
		flush,
		async drain() {
			if (timer !== null) clearTimeout(timer);
			timer = null;
			for (let attempt = 0; attempt < 2; attempt++) {
				if (flushing !== null) await flushing;
				if (held.size === 0) break;
				await flush();
			}
			let left = lostPending;
			for (const row of held.values()) left += row.count;
			if (left > 0) {
				options.logger.log({
					level: "error",
					event: "bot_counts_unwritten",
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
