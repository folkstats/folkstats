import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "./db/migrate.js";
import { createEventBuffer, type EventBuffer } from "./event-buffer.js";
import type { LogEntry } from "./log.js";
import type { NewEvent, SessionRecord } from "./store/event-store.js";
import { PgEventStore } from "./store/pg-event-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import { useScratchDatabase } from "./testing/scratch.js";

/**
 * The write buffer on a real database, with events that skip the schema, so
 * the buffer alone has to cope with what the database refuses. The schema
 * keeps these out in the server (see `ingest.itest.ts`), and the buffer must
 * not depend on it.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../db/migrations");
let siteId = "";
let buffer: EventBuffer;
const lines: LogEntry[] = [];

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	siteId = (
		await new PgSiteStore(scratch().pool).create({
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: {} as Record<string, never>,
			slug: "buf",
			name: "Buf",
			hostnames: ["buf.test"],
		})
	).id;
	buffer = createEventBuffer({
		store: new PgEventStore(scratch().pool),
		logger: { log: (entry) => lines.push(entry) },
	});
});
afterAll(async () => {
	await buffer.drain();
});

const event = (name: string, over: Partial<NewEvent> = {}): NewEvent => ({
	siteId,
	type: "event",
	name,
	receivedAt: new Date(),
	properties: {},
	hostname: null,
	path: null,
	params: {},
	hasClickId: false,
	...over,
});

/** Writes what is waiting. Bounded, so a stuck flush fails the test. */
async function settle() {
	for (let i = 0; i < 20 && buffer.counters().buffered > 0; i++) {
		await buffer.flush();
	}
}

const names = async () =>
	(await scratch().pool.query("select name from events order by id")).rows.map(
		(row) => row.name,
	);

describe("the write buffer on Postgres", () => {
	const poisons: [string, Partial<NewEvent>][] = [
		["a NUL in a property value", { properties: { k: "a\u0000b" } }],
		["a lone surrogate in a property value", { properties: { k: "a\ud800b" } }],
		["a NUL in a property key", { properties: { "a\u0000b": 1 } }],
		["a NUL in the name", { name: "a\u0000b" }],
		["a site that does not exist", { siteId: randomUUID() }],
	];

	for (const [label, over] of poisons) {
		it(`stores the events around ${label} and drops that one`, async () => {
			const before = buffer.counters();
			const tag = `t${Math.random().toString(36).slice(2, 8)}`;
			buffer.add(event(`${tag}-1`));
			buffer.add(event(`${tag}-bad`, over));
			buffer.add(event(`${tag}-2`));
			await settle();
			expect(buffer.counters().buffered).toBe(0);
			const stored = (await names()).filter((n) => n?.startsWith(tag));
			expect(stored).toEqual([`${tag}-1`, `${tag}-2`]);
			expect(buffer.counters().droppedUnstorable).toBe(
				before.droppedUnstorable + 1,
			);
		});
	}

	it("logs the drop with a count, a reason and a code, and nothing of the event", async () => {
		await buffer.drain();
		const dropped = lines.filter((l) => l.event === "event_buffer_dropped");
		expect(dropped.length).toBeGreaterThanOrEqual(1);
		for (const line of dropped) {
			expect(line.reason).toBe("unstorable");
			expect(line.error_code).toMatch(/^2[23]/);
		}
		expect(JSON.stringify(lines)).not.toContain("-bad");
	});

	it("writes the session of a batch with the half its events are in", async () => {
		const visitor = Buffer.alloc(16, 7);
		const id = randomUUID();
		const start = Date.now();
		const state = (n: number): SessionRecord => ({
			id,
			siteId,
			visitorId: visitor,
			startedAt: new Date(start),
			lastActivityAt: new Date(start + n * 1000),
			entryPage: "/a",
			exitPage: `/p${n}`,
			pageviews: n,
			events: n,
		});
		const tag = `s${Math.random().toString(36).slice(2, 8)}`;
		for (let n = 1; n <= 4; n++) {
			buffer.add(
				event(`${tag}-${n}`, {
					type: "pageview",
					name: null,
					sessionId: id,
					session: state(n),
					visitorId: visitor,
					// The second page view is the one the database refuses.
					properties: n === 2 ? { k: "a\u0000b" } : {},
				}),
			);
		}
		await settle();
		const session = (
			await scratch().pool.query(
				"select events, pageviews, exit_page, duration_seconds from sessions where id = $1",
				[id],
			)
		).rows;
		// Three events are stored. The session was written by the last one that
		// was, and it is the state after four events, so the dropped one still
		// counts in the session. That is the one place a drop shows.
		expect(session).toEqual([
			{ events: 4, pageviews: 4, exit_page: "/p4", duration_seconds: 4 },
		]);
		const count = await scratch().pool.query(
			"select count(*)::int as n from events where session_id = $1",
			[id],
		);
		expect(count.rows[0].n).toBe(3);
	});

	it("keeps an earlier half from overwriting a later session state", async () => {
		const visitor = Buffer.alloc(16, 9);
		const id = randomUUID();
		const start = Date.now();
		const state = (n: number): SessionRecord => ({
			id,
			siteId,
			visitorId: visitor,
			startedAt: new Date(start),
			lastActivityAt: new Date(start + n * 1000),
			entryPage: "/a",
			exitPage: `/p${n}`,
			pageviews: n,
			events: n,
		});
		// The last event is the refused one, and its half rolls back with its
		// session state, so the row ends at the state of the third.
		for (let n = 1; n <= 4; n++) {
			buffer.add(
				event(`k${n}`, {
					type: "pageview",
					name: null,
					sessionId: id,
					session: state(n),
					visitorId: visitor,
					properties: n === 4 ? { k: "a\ud800b" } : {},
				}),
			);
		}
		await settle();
		const session = (
			await scratch().pool.query(
				"select events, exit_page from sessions where id = $1",
				[id],
			)
		).rows;
		expect(session).toEqual([{ events: 3, exit_page: "/p3" }]);
	});
});
