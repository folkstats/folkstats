import type { DropReason } from "@folkstats/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	BUFFER_CAPACITY,
	createEventBuffer,
	FLUSH_BATCH_SIZE,
	FLUSH_INTERVAL_MS,
} from "./event-buffer.js";
import type { LogEntry } from "./log.js";
import { DataRefusedError, type NewEvent } from "./store/event-store.js";
import { fakeStore } from "./test-helpers.js";

/**
 * The write buffer, driven with fake timers and a fake store. The clock is
 * the fake one, so a second of waiting costs no time.
 */
beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

let n = 0;
const event = (): NewEvent => ({
	siteId: "00000000-0000-4000-8000-000000000000",
	type: "event",
	name: `e${n++}`,
	receivedAt: new Date(),
	properties: {},
	hostname: null,
	path: null,
	params: {},
	hasClickId: false,
});

function setup(options: { capacity?: number; failWith?: Error } = {}) {
	const store = fakeStore();
	const calls: number[] = [];
	const insert = store.insertBatch;
	let failures = options.failWith === undefined ? 0 : Number.POSITIVE_INFINITY;
	store.insertBatch = async (batch) => {
		calls.push(batch.length);
		if (failures > 0) {
			failures--;
			throw options.failWith as Error;
		}
		return insert(batch);
	};
	const lines: LogEntry[] = [];
	const buffer = createEventBuffer({
		store,
		logger: { log: (entry) => lines.push(entry) },
		...(options.capacity === undefined ? {} : { capacity: options.capacity }),
	});
	return {
		store,
		buffer,
		calls,
		lines,
		heal: () => {
			failures = 0;
		},
	};
}

describe("the event buffer", () => {
	it("retains the earliest pending row by site through a retry (#202)", async () => {
		const { buffer, heal } = setup({ failWith: new Error("temporary") });
		const row = event();
		buffer.add({ ...row, receivedAt: new Date(30) });
		buffer.add({ ...row, siteId: "another", receivedAt: new Date(5) });
		buffer.add({ ...row, latestOnly: true, receivedAt: new Date(1) });
		buffer.add({ ...row, receivedAt: new Date(20) });
		expect(buffer.oldestPending(row.siteId)).toEqual(new Date(20));
		expect(buffer.oldestPending("another")).toEqual(new Date(5));
		expect(await buffer.flush()).toBe(false);
		expect(buffer.oldestPending(row.siteId)).toEqual(new Date(20));
		heal();
		await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL_MS);
		expect(buffer.oldestPending(row.siteId)).toBeNull();
	});
	it("writes nothing before a second has passed, then writes everything", async () => {
		const { store, buffer } = setup();
		for (let i = 0; i < 3; i++) buffer.add(event());
		await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL_MS - 1);
		expect(store.events).toHaveLength(0);
		expect(buffer.counters().buffered).toBe(3);
		await vi.advanceTimersByTimeAsync(1);
		expect(store.events).toHaveLength(3);
		expect(buffer.counters()).toMatchObject({ buffered: 0, flushed: 3 });
	});

	it("counts the second from the oldest event, not from the newest", async () => {
		const { store, buffer } = setup();
		buffer.add(event());
		await vi.advanceTimersByTimeAsync(700);
		buffer.add(event());
		await vi.advanceTimersByTimeAsync(300);
		expect(store.events).toHaveLength(2);
	});

	it("flushes at once when 500 events are waiting", async () => {
		const { store, buffer, calls } = setup();
		for (let i = 0; i < FLUSH_BATCH_SIZE - 1; i++) buffer.add(event());
		await vi.advanceTimersByTimeAsync(10);
		expect(store.events).toHaveLength(0);
		buffer.add(event());
		await vi.advanceTimersByTimeAsync(0);
		expect(store.events).toHaveLength(FLUSH_BATCH_SIZE);
		expect(calls).toEqual([FLUSH_BATCH_SIZE]);
	});

	it("loses nothing and writes nothing twice across many flushes", async () => {
		const { store, buffer, calls } = setup();
		const sent: string[] = [];
		for (let i = 0; i < 1_730; i++) {
			const e = event();
			sent.push(e.name as string);
			buffer.add(e);
			if (i % 97 === 0) await vi.advanceTimersByTimeAsync(400);
		}
		await vi.advanceTimersByTimeAsync(5_000);
		expect(store.events.map((e) => e.name)).toEqual(sent);
		expect(Math.max(...calls)).toBeLessThanOrEqual(FLUSH_BATCH_SIZE);
		expect(buffer.counters()).toMatchObject({ buffered: 0, flushed: 1_730 });
	});

	it("runs one flush at a time", async () => {
		const { store, buffer } = setup();
		let running = 0;
		let overlap = false;
		const insert = store.insertBatch;
		store.insertBatch = async (batch) => {
			running++;
			if (running > 1) overlap = true;
			await new Promise((r) => setTimeout(r, 50));
			running--;
			return insert(batch);
		};
		for (let i = 0; i < 1_200; i++) buffer.add(event());
		await vi.advanceTimersByTimeAsync(10_000);
		expect(overlap).toBe(false);
		expect(store.events).toHaveLength(1_200);
	});

	it("drops a new event and counts it when the buffer is full", async () => {
		const { store, buffer } = setup({ capacity: 5 });
		const kept: boolean[] = [];
		for (let i = 0; i < 8; i++) kept.push(buffer.add(event()));
		expect(kept).toEqual([true, true, true, true, true, false, false, false]);
		expect(buffer.counters()).toMatchObject({ buffered: 5, droppedFull: 3 });
		await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL_MS);
		expect(store.events).toHaveLength(5);
		// The oldest were kept and the newest dropped.
		const firstName = store.events[0]?.name as string;
		const first = Number(firstName.slice(1));
		expect(store.events.map((e) => e.name)).toEqual(
			Array.from({ length: 5 }, (_, i) => `e${first + i}`),
		);
		expect(buffer.add(event())).toBe(true);
	});

	it("has a fixed capacity above the batch size", () => {
		expect(BUFFER_CAPACITY).toBeGreaterThan(FLUSH_BATCH_SIZE);
	});

	it("keeps events when a flush fails, tries again on the next tick and counts the failure", async () => {
		const { store, buffer, heal, calls } = setup({
			failWith: new Error("connection lost, and this text must not be logged"),
		});
		for (let i = 0; i < 4; i++) buffer.add(event());
		await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL_MS);
		expect(store.events).toHaveLength(0);
		expect(buffer.counters()).toMatchObject({ buffered: 4, failedFlushes: 1 });
		await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL_MS);
		expect(buffer.counters().failedFlushes).toBe(2);
		heal();
		await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL_MS);
		expect(store.events).toHaveLength(4);
		expect(new Set(store.events.map((e) => e.name)).size).toBe(4);
		expect(buffer.counters()).toMatchObject({ buffered: 0, flushed: 4 });
		expect(calls).toEqual([4, 4, 4]);
	});

	it("does not spin on a failing store when 500 events are waiting", async () => {
		const { buffer, calls } = setup({ failWith: new Error("down") });
		for (let i = 0; i < FLUSH_BATCH_SIZE + 10; i++) buffer.add(event());
		await vi.advanceTimersByTimeAsync(0);
		expect(calls).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL_MS * 3);
		expect(calls.length).toBeLessThanOrEqual(4);
	});

	it("drain writes everything, including more than one batch, and stops the timers", async () => {
		const { store, buffer } = setup();
		for (let i = 0; i < 1_300; i++) buffer.add(event());
		await buffer.drain();
		expect(store.events).toHaveLength(1_300);
		expect(buffer.counters().buffered).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("drain waits for a flush that is already running", async () => {
		const { store, buffer } = setup();
		const insert = store.insertBatch;
		store.insertBatch = async (batch) => {
			await new Promise((r) => setTimeout(r, 300));
			return insert(batch);
		};
		for (let i = 0; i < FLUSH_BATCH_SIZE; i++) buffer.add(event());
		buffer.add(event());
		const done = buffer.drain();
		await vi.advanceTimersByTimeAsync(2_000);
		await done;
		expect(store.events).toHaveLength(FLUSH_BATCH_SIZE + 1);
	});

	it("drain gives up after its deadline when the store stays down", async () => {
		const { buffer, lines } = setup({ failWith: new Error("down") });
		for (let i = 0; i < 3; i++) buffer.add(event());
		const settled = buffer.drain().then(
			() => "ok",
			() => "failed",
		);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(await settled).toBe("failed");
		expect(buffer.counters().buffered).toBe(3);
		expect(lines.some((l) => l.event === "event_buffer_drain_failed")).toBe(
			true,
		);
	});

	it("logs a drop and a failed flush at most once per interval, with no event data", async () => {
		const { buffer, lines } = setup({
			capacity: 2,
			failWith: new Error("secret-marker in a driver message"),
		});
		for (let i = 0; i < 50; i++) buffer.add(event());
		await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL_MS * 4);
		const dropped = lines.filter((l) => l.event === "event_buffer_dropped");
		const failed = lines.filter((l) => l.event === "event_buffer_flush_failed");
		expect(dropped.length).toBeGreaterThanOrEqual(1);
		expect(dropped.length).toBeLessThanOrEqual(5);
		expect(dropped.reduce((sum, l) => sum + (l.count ?? 0), 0)).toBe(48);
		expect(failed.length).toBeLessThanOrEqual(5);
		expect(failed.length).toBeGreaterThanOrEqual(1);
		expect(JSON.stringify(lines)).not.toContain("secret-marker");
		expect(JSON.stringify(lines)).not.toContain("e1");
	});

	it("keeps no timer alive on its own", () => {
		const real = globalThis.setTimeout;
		const unrefs: ReturnType<typeof vi.fn>[] = [];
		const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			...args: Parameters<typeof setTimeout>
		) => {
			const handle = real(...args);
			const unref = vi.fn(() => handle);
			unrefs.push(unref);
			return Object.assign(handle, { unref });
		}) as unknown as typeof setTimeout);
		const { buffer } = setup();
		buffer.add(event());
		expect(unrefs.length).toBeGreaterThan(0);
		for (const unref of unrefs) expect(unref).toHaveBeenCalled();
		spy.mockRestore();
	});

	describe("an event the database refuses", () => {
		const BAD = "bad";
		/** A store that refuses any batch holding a bad event, as one transaction. */
		function refusing() {
			const made = setup();
			const insert = made.store.insertBatch;
			made.store.insertBatch = async (batch) => {
				if (batch.some((e) => e.name === BAD)) {
					made.calls.push(batch.length);
					throw new DataRefusedError("22P05");
				}
				return insert(batch);
			};
			// `setup` counted calls in its own wrapper, which is now bypassed for
			// the data failures only, so count every call here.
			return made;
		}
		const bad = (): NewEvent => ({ ...event(), name: BAD });

		it("is dropped and counted, and the events before and after it are stored once", async () => {
			const { store, buffer, lines } = refusing();
			const good = Array.from({ length: 9 }, event);
			for (const e of good.slice(0, 4)) buffer.add(e);
			buffer.add(bad());
			for (const e of good.slice(4)) buffer.add(e);
			await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL_MS);
			expect(store.events.map((e) => e.name)).toEqual(good.map((e) => e.name));
			expect(buffer.counters()).toMatchObject({
				buffered: 0,
				flushed: 9,
				droppedUnstorable: 1,
			});
			const dropped = lines.filter((l) => l.event === "event_buffer_dropped");
			expect(dropped).toHaveLength(1);
			expect(dropped[0]).toMatchObject({
				count: 1,
				reason: "unstorable",
				error_code: "22P05",
			});
			expect(JSON.stringify(lines)).not.toContain(BAD);
			expect(JSON.stringify(lines)).not.toContain(good[0]?.name ?? "?");
		});

		it("costs about two transactions for each halving, and the buffer moves on", async () => {
			const { store, buffer, calls } = refusing();
			for (let i = 0; i < FLUSH_BATCH_SIZE; i++) {
				buffer.add(i === 123 ? bad() : event());
			}
			await vi.advanceTimersByTimeAsync(0);
			expect(store.events).toHaveLength(FLUSH_BATCH_SIZE - 1);
			expect(calls.length).toBeLessThanOrEqual(
				2 * Math.ceil(Math.log2(500)) + 1,
			);
			expect(buffer.counters().buffered).toBe(0);
		});

		it("costs at most about a thousand transactions when every event is bad", async () => {
			const { store, buffer, calls } = refusing();
			for (let i = 0; i < FLUSH_BATCH_SIZE; i++) buffer.add(bad());
			await vi.advanceTimersByTimeAsync(0);
			expect(store.events).toHaveLength(0);
			expect(calls.length).toBeLessThanOrEqual(1_000);
			expect(buffer.counters()).toMatchObject({
				buffered: 0,
				droppedUnstorable: FLUSH_BATCH_SIZE,
			});
			// Not one timer is left spinning on it.
			await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL_MS * 5);
			expect(calls.length).toBeLessThanOrEqual(1_000);
		});

		it("stops splitting on a failure of the server and writes nothing twice", async () => {
			const made = refusing();
			const { store, buffer } = made;
			const inner = store.insertBatch;
			let down = false;
			let committedBeforeDown = 0;
			store.insertBatch = async (batch) => {
				// The server goes away once the split is below four events.
				if (down) throw new Error("connection terminated");
				if (batch.length <= 4 && batch.every((e) => e.name !== BAD)) {
					down = true;
					committedBeforeDown = store.events.length;
					throw new Error("connection terminated");
				}
				return inner(batch);
			};
			const all = Array.from({ length: 16 }, (_, i) =>
				i === 9 ? bad() : event(),
			);
			for (const e of all) buffer.add(e);
			await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL_MS);
			expect(down).toBe(true);
			const written = store.events.map((e) => e.name);
			expect(new Set(written).size).toBe(written.length);
			expect(written.length).toBe(committedBeforeDown);
			expect(buffer.counters().buffered).toBe(16 - written.length);
			expect(buffer.counters().failedFlushes).toBeGreaterThanOrEqual(1);
			// The server comes back and the rest is written, each event once.
			store.insertBatch = inner;
			await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL_MS * 3);
			expect(store.events.map((e) => e.name).sort()).toEqual(
				all
					.filter((e) => e.name !== BAD)
					.map((e) => e.name)
					.sort(),
			);
			expect(buffer.counters()).toMatchObject({
				buffered: 0,
				droppedUnstorable: 1,
			});
		});

		it("drain writes what can be written when one event cannot", async () => {
			const { store, buffer } = refusing();
			for (let i = 0; i < 1_300; i++) buffer.add(i === 700 ? bad() : event());
			await buffer.drain();
			expect(store.events).toHaveLength(1_299);
			expect(buffer.counters()).toMatchObject({
				buffered: 0,
				droppedUnstorable: 1,
			});
		});

		it("never splits a failure that carries no data code", async () => {
			const odd = new Error("57P01 in the message is not a code");
			const { buffer, calls } = setup({ failWith: odd });
			for (let i = 0; i < 8; i++) buffer.add(event());
			await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL_MS * 3);
			expect(calls).toEqual([8, 8, 8]);
			expect(buffer.counters().droppedUnstorable).toBe(0);
		});
	});

	describe("an entry that writes no row (#89, #282)", () => {
		// A server's report of a page the script already sent. The route has
		// counted it as `duplicate_page_view`, and the entry only raises the
		// stored time of the server's reports.
		const matched = (): NewEvent => ({
			siteId: "00000000-0000-4000-8000-000000000000",
			origin: "request",
			latestOnly: true,
			type: "pageview",
			name: null,
			receivedAt: new Date(),
			properties: {},
		});

		function counted(options: { capacity?: number } = {}) {
			const store = fakeStore();
			const notes: [string | null, DropReason][] = [];
			const lines: LogEntry[] = [];
			const buffer = createEventBuffer({
				store,
				logger: { log: (entry) => lines.push(entry) },
				drops: { note: (siteId, reason) => notes.push([siteId, reason]) },
				...(options.capacity === undefined
					? {}
					: { capacity: options.capacity }),
			});
			return { store, buffer, notes, lines };
		}

		it("is refused by a full buffer and never counted as a drop", async () => {
			const { buffer, notes, lines } = counted({ capacity: 2 });
			buffer.add(event());
			buffer.add(event());
			expect(buffer.add(matched())).toBe(false);
			expect(notes).toEqual([]);
			expect(buffer.counters()).toMatchObject({ buffered: 2, droppedFull: 0 });
			// A real event is still counted as before.
			expect(buffer.add(event())).toBe(false);
			expect(notes).toEqual([
				["00000000-0000-4000-8000-000000000000", "buffer_full"],
			]);
			expect(buffer.counters().droppedFull).toBe(1);
			await buffer.drain();
			const dropped = lines.filter((l) => l.event === "event_buffer_dropped");
			expect(dropped.reduce((sum, l) => sum + (l.count ?? 0), 0)).toBe(1);
		});

		it("is let go without a count when the database refuses it alone, and the refusal is still logged with its code", async () => {
			const { store, buffer, notes, lines } = counted();
			const insert = store.insertBatch;
			store.insertBatch = async (batch) => {
				if (batch.some((e) => e.latestOnly === true)) {
					throw new DataRefusedError("23503");
				}
				return insert(batch);
			};
			buffer.add(event());
			buffer.add(matched());
			buffer.add(event());
			await buffer.drain();
			expect(store.events).toHaveLength(2);
			expect(notes).toEqual([]);
			expect(buffer.counters()).toMatchObject({
				buffered: 0,
				droppedUnstorable: 0,
			});
			// Not a drop of the site, but the refusal is not silent. A later
			// refusal of the raise must not look like a healthy buffer.
			const dropped = lines.filter((l) => l.event === "event_buffer_dropped");
			expect(dropped).toHaveLength(1);
			expect(dropped[0]).toMatchObject({
				count: 1,
				reason: "unstorable",
				error_code: "23503",
			});
		});
	});
});

describe("settle (#79)", () => {
	it("writes every event that was waiting, over more than one batch, before it returns", async () => {
		const { store, buffer } = setup();
		for (let i = 0; i < FLUSH_BATCH_SIZE + 20; i++) buffer.add(event());
		await buffer.settle();
		expect(store.events).toHaveLength(FLUSH_BATCH_SIZE + 20);
		expect(buffer.counters().buffered).toBe(0);
	});

	it("does not wait for an event added after it was called", async () => {
		const { store, buffer } = setup();
		buffer.add(event());
		const settled = buffer.settle();
		buffer.add(event());
		await settled;
		expect(store.events.length).toBeGreaterThanOrEqual(1);
	});

	it("returns at once with nothing waiting", async () => {
		const { calls, buffer } = setup();
		await buffer.settle();
		expect(calls).toEqual([]);
	});

	it("rejects when a flush fails, and keeps the events", async () => {
		const { buffer, heal, store } = setup({
			failWith: new Error("connection refused"),
		});
		buffer.add(event());
		await expect(buffer.settle()).rejects.toThrow(
			"The event buffer could not be written.",
		);
		expect(buffer.counters().buffered).toBe(1);
		heal();
		await buffer.settle();
		expect(store.events).toHaveLength(1);
	});

	it("says it is backing off after a failed flush, until the wait is over", async () => {
		const { buffer, heal } = setup({
			failWith: new Error("connection refused"),
		});
		expect(buffer.backingOff()).toBe(false);
		buffer.add(event());
		await buffer.flush();
		expect(buffer.backingOff()).toBe(true);
		heal();
		await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL_MS);
		expect(buffer.backingOff()).toBe(false);
		expect(buffer.counters().buffered).toBe(0);
	});

	it("goes past an event the database refuses alone, which is dropped and counted", async () => {
		const { buffer, store } = setup();
		const insert = store.insertBatch;
		store.insertBatch = async (batch) => {
			if (batch.some((e) => e.name === "bad"))
				throw new DataRefusedError("22021");
			return insert(batch);
		};
		buffer.add(event());
		buffer.add({ ...event(), name: "bad" });
		buffer.add(event());
		await buffer.settle();
		expect(store.events).toHaveLength(2);
		expect(buffer.counters()).toMatchObject({
			buffered: 0,
			droppedUnstorable: 1,
		});
	});
});

describe("waitForWrite (review of #83)", () => {
	it("forces no flush and resolves true once the regular flush wrote every event that was waiting", async () => {
		const { calls, buffer, store } = setup();
		buffer.add(event());
		let done: boolean | null = null;
		void buffer.waitForWrite(FLUSH_INTERVAL_MS + 500).then((value) => {
			done = value;
		});
		await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL_MS - 1);
		expect(calls).toEqual([]);
		expect(done).toBeNull();
		await vi.advanceTimersByTimeAsync(1);
		expect(store.events).toHaveLength(1);
		expect(calls).toEqual([1]);
		expect(done).toBe(true);
	});

	it("resolves true at once with nothing waiting", async () => {
		const { buffer, calls } = setup();
		expect(await buffer.waitForWrite(10)).toBe(true);
		expect(calls).toEqual([]);
	});

	it("resolves false at its limit when the events are still not written, and forces nothing", async () => {
		const { buffer, calls } = setup({
			failWith: new Error("connection refused"),
		});
		buffer.add(event());
		let done: boolean | null = null;
		void buffer.waitForWrite(FLUSH_INTERVAL_MS + 500).then((value) => {
			done = value;
		});
		await vi.advanceTimersByTimeAsync(FLUSH_INTERVAL_MS + 500);
		expect(done).toBe(false);
		// Only the regular flush ran, and it failed.
		expect(calls).toEqual([1]);
	});
});
