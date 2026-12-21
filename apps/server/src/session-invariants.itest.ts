import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "./db/migrate.js";
import { siteBatches } from "./demo/dataset.js";
import { planSites } from "./demo/plan.js";
import { createEventBuffer, type EventBuffer } from "./event-buffer.js";
import { ingest } from "./ingest.js";
import type { EventStore, NewEvent } from "./store/event-store.js";
import { PgEventStore } from "./store/pg-event-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import type { Site } from "./store/site-store.js";
import { captureLogger } from "./test-helpers.js";
import { useScratchDatabase } from "./testing/scratch.js";
import { createVisitorResolver, type VisitorResolver } from "./visitors.js";

/**
 * The three things the count of visitors by a session dimension rests on
 * (#158, `visitorsFromSessions` in `store/pg-query.ts`), held on the write
 * path: through `ingest`, the visitor resolver, the real buffer and a real
 * Postgres. That statement reads session rows in place of events, and it is
 * the same answer only while, for every stored row,
 *
 *   1. an event carries the visitor id of its session,
 *   2. an event's time lies from its session's start to its last activity,
 *   3. a session row and its events exist together: an event that names a
 *      session has that row, and a session row has at least one event.
 *
 * Each test drives the write path into a corner and then counts the rows
 * that break each one. The count is always over every row of the database.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../db/migrations");

let a: Site;
let buffer: EventBuffer;
let resolver: VisitorResolver;
let store: PgEventStore;
let sites: PgSiteStore;

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	sites = new PgSiteStore(scratch().pool);
	a = await sites.create({
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: { analytics_mode: "extended" as const },
		slug: "a",
		name: "A",
		hostnames: ["a.test"],
	});
	store = new PgEventStore(scratch().pool);
	buffer = createEventBuffer({ store, logger: captureLogger().logger });
	resolver = createVisitorResolver({ store });
});
afterAll(async () => {
	await buffer.drain();
});

interface Send {
	type?: "pageview" | "event";
	url?: string;
	address?: string;
	at: string;
}

async function send(over: Send, who = resolver, sink = buffer) {
	const type = over.type ?? "pageview";
	const body = JSON.stringify({
		site: a.siteKey,
		type,
		...(type === "event" ? { name: "signup" } : {}),
		...(type === "pageview" ? { url: over.url ?? "https://a.test/" } : {}),
	});
	await ingest(
		new Request("http://x.test/api/event", {
			method: "POST",
			headers: { "content-type": "text/plain", "user-agent": "Agent/1" },
			body,
		}),
		{ sink, sites, visitors: who, now: () => new Date(over.at) },
		over.address ?? "198.51.100.1",
	);
}

async function settle(which = buffer) {
	for (let i = 0; i < 50 && which.counters().buffered > 0; i++) {
		await which.flush();
	}
	expect(which.counters().buffered).toBe(0);
}

const reset = async () => {
	await settle();
	await scratch().pool.query("delete from events");
	await scratch().pool.query("delete from sessions");
	await scratch().pool.query("delete from visitor_salts");
	resolver = createVisitorResolver({ store });
};

/** How many stored rows break each of the three things. All zero is the pass. */
async function broken() {
	const found = await scratch().pool.query<{
		another_visitor: number;
		outside_its_session: number;
		no_session_row: number;
		session_with_no_event: number;
		events: number;
		sessions: number;
	}>(`
		select
			(select count(*)::int from events e join sessions s on s.id = e.session_id
			 where e.visitor_id is distinct from s.visitor_id) as another_visitor,
			(select count(*)::int from events e join sessions s on s.id = e.session_id
			 where e.received_at < s.started_at or e.received_at > s.last_activity_at) as outside_its_session,
			(select count(*)::int from events e
			 where e.session_id is not null
				and not exists (select 1 from sessions s where s.id = e.session_id and s.site_id = e.site_id)) as no_session_row,
			(select count(*)::int from sessions s
			 where not exists (select 1 from events e where e.session_id = s.id and e.site_id = s.site_id)) as session_with_no_event,
			(select count(*)::int from events) as events,
			(select count(*)::int from sessions) as sessions`);
	const { events, sessions, ...counts } = found.rows[0] as NonNullable<
		(typeof found.rows)[0]
	>;
	return { counts, events, sessions };
}

const HOLDS = {
	another_visitor: 0,
	outside_its_session: 0,
	no_session_row: 0,
	session_with_no_event: 0,
};

describe("what the count of visitors from sessions rests on", () => {
	it("holds for ordinary traffic: several visitors, a later event of a session, a session across midnight", async () => {
		await reset();
		for (const address of ["198.51.100.1", "198.51.100.2", "198.51.100.3"]) {
			await send({ at: "2026-12-06T23:40:00Z", address });
			await send({ at: "2026-12-06T23:50:00Z", address, type: "event" });
		}
		await settle();
		// Past midnight the salt changes. The session goes on under the id it
		// started with, and its events carry that id.
		await send({ at: "2026-12-07T00:10:00Z", url: "https://a.test/after" });
		await send({ at: "2026-12-07T00:39:59Z", type: "event" });
		// The same person an hour later is a new session under today's id.
		await send({ at: "2026-12-07T02:00:00Z" });
		await settle();
		const { counts, events, sessions } = await broken();
		expect(counts).toEqual(HOLDS);
		expect(events).toBe(9);
		expect(sessions).toBe(4);
		// A session's later event moves its last activity to at least its time.
		const long = await scratch().pool.query(
			`select s.started_at, s.last_activity_at, s.events, max(e.received_at) as latest, count(*)::int as stored,
			        count(distinct e.visitor_id)::int as ids
			 from sessions s join events e on e.session_id = s.id
			 group by s.id order by s.events desc limit 1`,
		);
		expect(long.rows[0]).toMatchObject({ events: 4, stored: 4, ids: 1 });
		expect(long.rows[0].latest.toISOString()).toBe("2026-12-07T00:39:59.000Z");
		expect(long.rows[0].last_activity_at.toISOString()).toBe(
			"2026-12-07T00:39:59.000Z",
		);
	});

	it("holds when the clock steps back: an event received before its session's start moves the start", async () => {
		await reset();
		await send({ at: "2026-12-06T10:00:05Z" });
		// The server's clock was set back by ten seconds between two events.
		await send({ at: "2026-12-06T09:59:55Z", url: "https://a.test/two" });
		await send({ at: "2026-12-06T10:00:01Z", type: "event" });
		await settle();
		const { counts, events, sessions } = await broken();
		expect(sessions).toBe(1);
		expect(events).toBe(3);
		expect(counts).toEqual(HOLDS);
		const row = (
			await scratch().pool.query(
				"select started_at, last_activity_at, duration_seconds from sessions",
			)
		).rows[0];
		expect(row.started_at.toISOString()).toBe("2026-12-06T09:59:55.000Z");
		expect(row.last_activity_at.toISOString()).toBe("2026-12-06T10:00:05.000Z");
		expect(row.duration_seconds).toBe(10);
	});

	it("holds when a session is read from the table while its newer events wait in the buffer", async () => {
		// The open session is not in memory (the cache was full, or cleared), so
		// the next event reads the row. Two events of the session are still in
		// the buffer and are written just after that read. The event then
		// carries a state that knows less than the row does, and the row must
		// still come to cover the event's time.
		await reset();
		await send({ at: "2026-12-06T10:00:00Z" });
		await settle();
		await send({ at: "2026-12-06T10:01:00Z", url: "https://a.test/two" });
		await send({ at: "2026-12-06T10:02:00Z", url: "https://a.test/three" });
		expect(buffer.counters().buffered).toBe(2);
		resolver.clearSessionCache();
		const readsThenFlushes: EventStore = Object.create(store, {
			findOpenSession: {
				value: async (
					...args: Parameters<EventStore["findOpenSession"]>
				): ReturnType<EventStore["findOpenSession"]> => {
					const found = await store.findOpenSession(...args);
					await settle();
					return found;
				},
			},
		});
		// The same process, so the session is not new to it (#79).
		const late = createVisitorResolver({
			store: readsThenFlushes,
			startedAt: new Date("2026-12-06T10:00:00Z"),
		});
		await send(
			{ at: "2026-12-06T10:03:00Z", url: "https://a.test/four" },
			late,
		);
		await settle();
		const { counts, events, sessions } = await broken();
		expect(sessions).toBe(1);
		expect(events).toBe(4);
		expect(counts).toEqual(HOLDS);
		const row = (
			await scratch().pool.query(
				"select last_activity_at, duration_seconds, events, exit_page from sessions",
			)
		).rows[0];
		expect(row.last_activity_at.toISOString()).toBe("2026-12-06T10:03:00.000Z");
		expect(row.duration_seconds).toBe(180);
		// The counts and the pages stay those of the state that knew more.
		expect(row).toMatchObject({ events: 3, exit_page: "/three" });
	});

	it("holds after a batch is split around events the database refuses", async () => {
		// The schema keeps such an event out of ingest, so these are given to the
		// buffer with the session state the resolver made for them. Three
		// sessions. In the first the refused event is in the middle, in the
		// second it is the only one, in the third it is the first of two.
		await reset();
		const poison = { k: "a\u0000b" };
		let n = 0;
		const add = async (
			address: string,
			at: string,
			properties: NewEvent["properties"],
		) => {
			const { visitorId, session } = await resolver.identify({
				siteId: a.id,
				socketAddress: address,
				headers: new Headers({ "user-agent": "Agent/1" }),
				type: "event",
				url: null,
				at: new Date(at),
			});
			buffer.add({
				siteId: a.id,
				type: "event",
				name: `e${n++}`,
				receivedAt: new Date(at),
				properties,
				hostname: null,
				path: null,
				params: {},
				hasClickId: false,
				visitorId,
				sessionId: session.id,
				session,
			});
		};
		const before = buffer.counters().droppedUnstorable;
		await add("198.51.100.1", "2026-12-06T10:00:00Z", {});
		await add("198.51.100.1", "2026-12-06T10:01:00Z", poison);
		await add("198.51.100.1", "2026-12-06T10:02:00Z", {});
		await add("198.51.100.2", "2026-12-06T10:00:30Z", poison);
		await add("198.51.100.3", "2026-12-06T10:00:40Z", poison);
		await add("198.51.100.3", "2026-12-06T10:05:00Z", {});
		// Filler, so the batch is split more than once.
		for (let i = 0; i < 9; i++) {
			await add(`203.0.113.${i + 1}`, "2026-12-06T10:03:00Z", {});
		}
		await settle();
		expect(buffer.counters().droppedUnstorable).toBe(before + 3);
		const { counts, events, sessions } = await broken();
		expect(counts).toEqual(HOLDS);
		// 15 events were given, 3 were refused. The session whose only event was
		// refused has no row.
		expect(events).toBe(12);
		expect(sessions).toBe(11);
	});

	it("holds when the buffer is full and drops events of a session", async () => {
		await reset();
		const small = createEventBuffer({
			store,
			logger: captureLogger().logger,
			capacity: 2,
		});
		// Five events of one session at once. The buffer keeps two and drops
		// three, and the session in memory counts only the two it kept (#343).
		for (let i = 0; i < 5; i++) {
			await send(
				{ at: `2026-12-06T10:0${i}:00Z`, url: `https://a.test/p${i}` },
				resolver,
				small,
			);
		}
		expect(small.counters().droppedFull).toBe(3);
		await settle(small);
		// A later event of the same session is stored, with a state that counts
		// what was stored and nothing that was dropped.
		await send({ at: "2026-12-06T10:09:00Z" }, resolver, small);
		await settle(small);
		const { counts, events, sessions } = await broken();
		expect(counts).toEqual(HOLDS);
		expect(events).toBe(3);
		expect(sessions).toBe(1);
		const row = (
			await scratch().pool.query("select pageviews, events from sessions")
		).rows[0];
		expect(row).toEqual({ pageviews: 3, events: 3 });
		await small.drain();
	});

	it("holds for the demo data, which is written through the store and not through ingest", async () => {
		await reset();
		const options = {
			seed: "invariants",
			endDate: new Date("2026-11-01T00:00:00Z"),
			scale: 0.05,
		};
		const plan = planSites(options)
			.filter((site) => site.kind === "active")
			.sort((x, y) => y.sessionsPerDay - x.sessionsPerDay)[0];
		if (plan === undefined) throw new Error("The plan has no active site.");
		const rows = [...siteBatches(plan, options, a.id)].flat();
		await store.ensurePartitions(
			new Date("2026-08-01T00:00:00Z"),
			options.endDate,
		);
		for (let i = 0; i < rows.length; i += 500) {
			await store.insertBatch(rows.slice(i, i + 500));
		}
		const { counts, events, sessions } = await broken();
		expect(counts).toEqual(HOLDS);
		expect(events).toBe(rows.length);
		expect(events).toBeGreaterThan(300);
		expect(sessions).toBeGreaterThan(100);
	});

	it("counts a row that breaks each one, so a zero above is a real zero", async () => {
		// The count itself is a check, and a check that cannot fail is not one.
		// Four rows are written straight into the tables, one for each thing.
		await reset();
		const pool = scratch().pool;
		const session = (id: number, at: string) =>
			pool.query(
				`insert into sessions (id, site_id, visitor_id, started_at, last_activity_at, pageviews, events, duration_seconds, bounce)
				 values ($1::uuid, $2::uuid, decode(repeat('ab', 16), 'hex'), $3::timestamptz, $3::timestamptz, 1, 1, 0, true)`,
				[`00000000-0000-4000-8000-00000000000${id}`, a.id, at],
			);
		const event = (id: number | null, at: string, visitor: string) =>
			pool.query(
				`insert into events (received_at, type, site_id, visitor_id, session_id)
				 values ($1::timestamptz, 'pageview', $2::uuid, decode(repeat($3::text, 16), 'hex'), $4::uuid)`,
				[
					at,
					a.id,
					visitor,
					id === null ? null : `00000000-0000-4000-8000-00000000000${id}`,
				],
			);
		// 1. An event under another visitor id than its session's.
		await session(1, "2026-12-06T10:00:00Z");
		await event(1, "2026-12-06T10:00:00Z", "cd");
		// 2. An event after its session's last activity.
		await session(2, "2026-12-06T10:00:00Z");
		await event(2, "2026-12-06T10:00:01Z", "ab");
		// 3. An event that names a session with no row, and a session with no event.
		await event(3, "2026-12-06T10:00:00Z", "ab");
		await session(4, "2026-12-06T10:00:00Z");
		// And an event with no session, which breaks nothing.
		await event(null, "2026-12-06T10:00:00Z", "ab");
		expect((await broken()).counts).toEqual({
			another_visitor: 1,
			outside_its_session: 1,
			no_session_row: 1,
			session_with_no_event: 1,
		});
		await pool.query("delete from events");
		await pool.query("delete from sessions");
	});
});
