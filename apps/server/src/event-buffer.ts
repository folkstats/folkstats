import type { DropSink } from "./drops.js";
import {
	type DropReason,
	describeError,
	type LogEvent,
	type Logger,
	type LogLevel,
} from "./log.js";
import {
	DataRefusedError,
	type EventStore,
	type NewEvent,
} from "./store/event-store.js";

/**
 * The write buffer (#21). An accepted event is appended here and the endpoint
 * answers at once, so a 202 means "accepted into memory", not "stored". A
 * flush writes the oldest events through `EventStore.insertBatch`.
 *
 * It uses only the `EventStore` interface and knows no table.
 *
 * - A flush happens when one second has passed since the oldest unflushed
 *   event, or when 500 events are waiting, whichever comes first.
 * - One flush runs at a time. A batch is at most 500 events.
 * - A flush that fails keeps its events. The next try is one second later,
 *   so a database that is down is not hammered.
 * - A flush fails for one of two causes. The server or the connection failed
 *   (any error that is not `DataRefusedError`): the batch stays and the next
 *   try is later, as above. Or the database refused the data of the batch
 *   (`DataRefusedError`), which no retry can fix. The batch is then split in
 *   two and each half is written in its own transaction, again and again down
 *   to single events. An event that is refused alone is dropped and counted
 *   as `unstorable`. A half that was written leaves the buffer before the
 *   next one is tried, and a transaction that failed wrote nothing, so no
 *   event is written twice. If a half fails for the server's reason, the
 *   split stops and what is not written stays for the normal retry. The cost
 *   is about two transactions for each halving per bad event, so one bad event
 *   in a batch of 500 costs about 18 more, and a batch of 500 bad events about
 *   1,000.
 * - The buffer holds at most `BUFFER_CAPACITY` events. When it is full a new
 *   event is dropped and counted. The oldest are kept, because they are the
 *   ones that have waited longest and the ones a retry is about to write.
 * - An entry that writes no row (`latestOnly`, #89) is never counted as a
 *   drop, neither when the buffer is full nor when the database refuses it
 *   alone. Ingest counted it as `duplicate_page_view` before it came here,
 *   so one report is counted once (#282). A refusal by the database is still
 *   logged as `unstorable` with its code. While it waits it takes a place
 *   like any entry, and when it is written it is counted as written.
 * - `drain` writes everything that is waiting. The shutdown hook calls it
 *   before the database pool closes.
 * - `settle` writes every event that was waiting when it was called, and
 *   rejects at the first failed flush. An identity link (#79) calls it when
 *   the session it names is not stored yet, and never while the buffer waits
 *   after a failure (`backingOff`).
 * - `waitForWrite` waits, for at most a given time, until every event that
 *   was waiting when it was called has left the buffer through the regular
 *   flushes, and forces none. A browser identify calls it (the review of
 *   #83), so a stranger cannot make the buffer write by sending one.
 *
 * Nothing here logs an event, a site or any text a visitor wrote. A line
 * names the event kind and a count, and an error line names the class and
 * the code of the failure.
 */

/** A flush happens at the latest this long after the oldest unflushed event. */
export const FLUSH_INTERVAL_MS = 1_000;
/** A flush happens at once when this many events are waiting. It is also the most one flush writes. */
export const FLUSH_BATCH_SIZE = 500;
/**
 * The most events held in memory. Ten batches. An install of the target size
 * (well under 5 million events a month) sends a few events a second, so this
 * is many minutes of ingest through a database that is down. An event is a
 * few hundred bytes, and at the schema's caps about 17 KB at the very most, so
 * a full buffer is a few megabytes in practice and under about 90 MB in the
 * worst case, which a 2 GB machine holds.
 */
export const BUFFER_CAPACITY = 5_000;
/** How long `drain` keeps trying a failing store. Under the shutdown limit. */
export const DRAIN_DEADLINE_MS = 5_000;
const DRAIN_RETRY_MS = 200;

export interface BufferCounters {
	/** Events in memory now, not yet written. */
	buffered: number;
	/** Events written since the server started. */
	flushed: number;
	/** Events dropped because the buffer was full. */
	droppedFull: number;
	/** Events dropped because the database refused them alone. */
	droppedUnstorable: number;
	/** Flushes that failed. The events stayed in the buffer. */
	failedFlushes: number;
}

/** What ingest needs. A test can pass anything with this shape. */
export interface EventSink {
	/** Returns false when the event was dropped. */
	add(event: NewEvent): boolean;
	/** Earliest unwritten row for this site, if this sink buffers events (#202). */
	oldestPending?(siteId: string): Date | null;
}

export interface EventBuffer extends EventSink {
	oldestPending(siteId: string): Date | null;
	/** Writes one batch now, or waits for the one that is running. True when it was written. */
	flush(): Promise<boolean>;
	/** Writes everything. Rejects when the store stays down past the deadline. */
	drain(): Promise<void>;
	/**
	 * Writes, or drops as unstorable, every event that was waiting when it was
	 * called. Rejects when a flush fails, without retrying.
	 */
	settle(): Promise<void>;
	/**
	 * True while the buffer waits after a failed flush (#79). An identity link
	 * does not force a write then, so an identify cannot hammer a database
	 * that is down.
	 */
	backingOff(): boolean;
	/**
	 * Waits until every event that was waiting when it was called has left
	 * the buffer through the regular flushes, or `limitMs` has passed. Forces
	 * no flush. True when they left (review of #83).
	 */
	waitForWrite(limitMs: number): Promise<boolean>;
	counters(): BufferCounters;
}

export interface EventBufferOptions {
	store: EventStore;
	logger: Logger;
	/** Where a dropped event is counted with its site and reason (#66). */
	drops?: DropSink;
	capacity?: number;
	drainDeadlineMs?: number;
}

interface Entry {
	event: NewEvent;
	queuedAt: number;
	/** The order the entry was added in, from 1. */
	seq: number;
}

/** At most one line per interval for one kind of trouble, with the count since the last line. */
function rateLimited(
	logger: Logger,
	event: LogEvent,
	level: LogLevel,
	reason?: DropReason,
): { note(error?: unknown): void; emit(): void } {
	let pending = 0;
	let lastAt = Number.NEGATIVE_INFINITY;
	let lastError: unknown;
	let timer: ReturnType<typeof setTimeout> | null = null;
	const emit = () => {
		if (timer !== null) clearTimeout(timer);
		timer = null;
		if (pending === 0) return;
		logger.log({
			level,
			event,
			count: pending,
			...(reason === undefined ? {} : { reason }),
			...(lastError === undefined ? {} : describeError(lastError)),
		});
		pending = 0;
		lastError = undefined;
		lastAt = Date.now();
	};
	return {
		emit,
		note(error) {
			pending++;
			if (error !== undefined) lastError = error;
			if (timer !== null) return;
			const wait = lastAt + FLUSH_INTERVAL_MS - Date.now();
			if (wait <= 0) {
				emit();
				return;
			}
			timer = setTimeout(emit, wait);
			timer.unref();
		},
	};
}

export function createEventBuffer(options: EventBufferOptions): EventBuffer {
	const { store, logger } = options;
	const capacity = options.capacity ?? BUFFER_CAPACITY;
	const drainDeadlineMs = options.drainDeadlineMs ?? DRAIN_DEADLINE_MS;
	const queue: Entry[] = [];
	let flushing: Promise<boolean> | null = null;
	let timer: ReturnType<typeof setTimeout> | null = null;
	/** After a failure, no flush starts before this time. */
	let notBefore = 0;
	let draining = false;
	let added = 0;
	const counts: BufferCounters = {
		buffered: 0,
		flushed: 0,
		droppedFull: 0,
		droppedUnstorable: 0,
		failedFlushes: 0,
	};
	const dropReport = rateLimited(
		logger,
		"event_buffer_dropped",
		"warn",
		"buffer_full",
	);
	const unstorableReport = rateLimited(
		logger,
		"event_buffer_dropped",
		"warn",
		"unstorable",
	);
	const failReport = rateLimited(logger, "event_buffer_flush_failed", "error");

	/** Identifies waiting for the events added up to `last` to leave. */
	const waiters = new Set<{ last: number; done: (left: boolean) => void }>();
	function wake() {
		for (const waiter of waiters) {
			if ((queue[0]?.seq ?? added + 1) > waiter.last) waiter.done(true);
		}
	}

	function clearTimer() {
		if (timer !== null) clearTimeout(timer);
		timer = null;
	}

	function schedule() {
		if (draining || flushing !== null) return;
		const oldest = queue[0];
		if (oldest === undefined) {
			clearTimer();
			return;
		}
		const now = Date.now();
		if (queue.length >= FLUSH_BATCH_SIZE && now >= notBefore) {
			clearTimer();
			void runFlush();
			return;
		}
		if (timer !== null) return;
		const due = Math.max(oldest.queuedAt + FLUSH_INTERVAL_MS, notBefore);
		timer = setTimeout(
			() => {
				timer = null;
				void runFlush();
			},
			Math.max(0, due - now),
		);
		timer.unref();
	}

	/** A write of the first `entries.length` events of the queue, which are `entries`. */
	async function writeRange(entries: Entry[]): Promise<void> {
		const result = await store.insertBatch(entries.map((entry) => entry.event));
		for (const site of result.excludedSites ?? [])
			options.drops?.note(site, "actor_excluded");
		// Events added meanwhile sit behind the batch, so the front is ours.
		queue.splice(0, entries.length);
		counts.flushed += entries.length;
	}

	/**
	 * `entries` are the front of the queue and were refused as a whole for
	 * their data, with `refusal`. Writes them in halves. Returns false when the server failed
	 * during it, with the failure noted, and true when every event of
	 * `entries` has left the queue, written or dropped.
	 */
	async function splitWrite(
		entries: Entry[],
		refusal: DataRefusedError,
	): Promise<boolean> {
		if (entries.length === 1) {
			queue.splice(0, 1);
			// An entry that writes no row was counted by ingest already, so it
			// is no drop of its site (#282). The refusal is still logged with
			// its code, so a refusal of the raise is never silent.
			if ((entries[0] as Entry).event.latestOnly !== true) {
				counts.droppedUnstorable++;
				options.drops?.note((entries[0] as Entry).event.siteId, "unstorable");
			}
			unstorableReport.note(refusal);
			return true;
		}
		const middle = Math.ceil(entries.length / 2);
		for (const half of [entries.slice(0, middle), entries.slice(middle)]) {
			try {
				await writeRange(half);
			} catch (error) {
				if (error instanceof DataRefusedError) {
					if (await splitWrite(half, error)) continue;
					return false;
				}
				counts.failedFlushes++;
				failReport.note(error);
				return false;
			}
		}
		return true;
	}

	function runFlush(): Promise<boolean> {
		if (flushing !== null) return flushing;
		clearTimer();
		const batch = queue.slice(0, FLUSH_BATCH_SIZE);
		if (batch.length === 0) return Promise.resolve(true);
		flushing = (async () => {
			try {
				await writeRange(batch);
				notBefore = 0;
				return true;
			} catch (error) {
				if (error instanceof DataRefusedError) {
					if (await splitWrite(batch, error)) {
						notBefore = 0;
						return true;
					}
					notBefore = Date.now() + FLUSH_INTERVAL_MS;
					return false;
				}
				counts.failedFlushes++;
				notBefore = Date.now() + FLUSH_INTERVAL_MS;
				failReport.note(error);
				return false;
			} finally {
				flushing = null;
				wake();
				schedule();
			}
		})();
		return flushing;
	}

	return {
		oldestPending(siteId) {
			// A batch stays in the bounded queue through writes and retries.
			// Concurrent ingest can enqueue rows out of receive order.
			let oldest: Date | null = null;
			for (const { event } of queue) {
				if (event.siteId !== siteId || event.latestOnly) continue;
				if (oldest === null || event.receivedAt < oldest)
					oldest = event.receivedAt;
			}
			return oldest;
		},
		add(event) {
			if (queue.length >= capacity) {
				// An entry that writes no row (a server's report of a page the
				// script sent, #89) was counted by ingest already, as
				// `duplicate_page_view`. It is refused and not counted again (#282).
				if (event.latestOnly === true) return false;
				counts.droppedFull++;
				options.drops?.note(event.siteId, "buffer_full");
				dropReport.note();
				return false;
			}
			queue.push({ event, queuedAt: Date.now(), seq: ++added });
			schedule();
			return true;
		},
		flush: runFlush,
		async drain() {
			draining = true;
			clearTimer();
			const deadline = Date.now() + drainDeadlineMs;
			try {
				while (queue.length > 0 || flushing !== null) {
					const ok = await runFlush();
					if (ok || queue.length === 0) continue;
					if (Date.now() >= deadline) {
						logger.log({
							level: "error",
							event: "event_buffer_drain_failed",
							count: queue.length,
						});
						throw new Error(
							"The event buffer could not be written before the deadline.",
						);
					}
					await new Promise<void>((resolve) => {
						const wait = setTimeout(resolve, DRAIN_RETRY_MS);
						wait.unref();
					});
				}
			} finally {
				dropReport.emit();
				unstorableReport.emit();
				failReport.emit();
			}
		},
		async settle() {
			const last = added;
			// Entries leave from the front, so the front says how far it has come.
			while ((queue[0]?.seq ?? last + 1) <= last) {
				if (!(await runFlush())) {
					throw new Error("The event buffer could not be written.");
				}
			}
		},
		backingOff: () => Date.now() < notBefore,
		waitForWrite(limitMs) {
			const last = added;
			if ((queue[0]?.seq ?? last + 1) > last) return Promise.resolve(true);
			return new Promise<boolean>((resolve) => {
				const waiter = {
					last,
					done: (left: boolean) => {
						clearTimeout(limit);
						waiters.delete(waiter);
						resolve(left);
					},
				};
				const limit = setTimeout(() => waiter.done(false), limitMs);
				limit.unref();
				waiters.add(waiter);
			});
		},
		counters() {
			return { ...counts, buffered: queue.length };
		},
	};
}
