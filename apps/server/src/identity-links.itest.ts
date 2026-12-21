import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "./db/migrate.js";
import { createEventBuffer, type EventBuffer } from "./event-buffer.js";
import {
	createIdentityLinker,
	type IdentityLinker,
	type LinkResult,
} from "./identity-links.js";
import { ingest } from "./ingest.js";
import type {
	EventActor,
	NewEvent,
	SessionRecord,
} from "./store/event-store.js";
import { PgEventStore } from "./store/pg-event-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import type { Site } from "./store/site-store.js";
import { captureLogger } from "./test-helpers.js";
import { useScratchDatabase } from "./testing/scratch.js";
import { createVisitorResolver, type VisitorResolver } from "./visitors.js";

/**
 * Identity links (#79) end to end: events through `ingest`, the real buffer
 * and the visitor resolver, links through the one internal function, and the
 * actor of every event read back through the store's actor expression.
 *
 * The rules under test, from "The account is the root" in
 * docs/architecture.md. A link covers its own session and nothing else. An
 * identify for another user never changes a link and ends the session. A
 * reset mark ends the session. A visitor id with links to two users is
 * shared, after which nothing more is linked on it. The actor is the event's
 * own user, else its session's user, else its visitor.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../db/migrations");

let a: Site;
let b: Site;
let buffer: EventBuffer;
let resolver: VisitorResolver;
let store: PgEventStore;
let sites: PgSiteStore;
let linker: IdentityLinker;
/** Every event ingest handed to the buffer, in order. */
let accepted: NewEvent[] = [];

const DAY = "2026-12-09";
const at = (time: string) => new Date(`${DAY}T${time}Z`);

function fresh() {
	resolver = createVisitorResolver({ store });
	linker = createIdentityLinker({ store, visitors: resolver, buffer });
}

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	sites = new PgSiteStore(scratch().pool);
	const base = {
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: { analytics_mode: "extended" as const },
	};
	a = await sites.create({
		...base,
		slug: "a",
		name: "A",
		hostnames: ["a.test"],
	});
	b = await sites.create({
		...base,
		slug: "b",
		name: "B",
		hostnames: ["b.test"],
	});
	store = new PgEventStore(scratch().pool);
	buffer = createEventBuffer({ store, logger: captureLogger().logger });
});
afterAll(async () => {
	await buffer.drain();
});
beforeEach(async () => {
	await buffer.drain();
	accepted = [];
	const pool = scratch().pool;
	await pool.query("delete from shared_visitors");
	await pool.query("delete from identity_links");
	await pool.query("delete from events");
	await pool.query("delete from sessions");
	await pool.query("delete from visitor_salts");
	fresh();
});

interface Send {
	time: string;
	site?: Site;
	/** The network a person is behind. Two people behind one share it. */
	address?: string;
	agent?: string;
	reset?: boolean;
	path?: string;
}

/** Sends one page view through ingest and returns the event the buffer got. */
async function send(over: Send): Promise<NewEvent> {
	const site = over.site ?? a;
	const before = accepted.length;
	await ingest(
		new Request("http://x.test/api/event", {
			method: "POST",
			headers: {
				"content-type": "text/plain",
				"user-agent": over.agent ?? "Browser/1",
			},
			body: JSON.stringify({
				site: site.siteKey,
				type: "pageview",
				url: `https://${site.hostnames[0]}${over.path ?? "/"}`,
				...(over.reset === undefined ? {} : { reset: over.reset }),
			}),
		}),
		{
			sink: {
				add(event) {
					accepted.push(event);
					return buffer.add(event);
				},
			},
			sites,
			visitors: resolver,
			now: () => at(over.time),
		},
		over.address ?? "198.51.100.7",
	);
	const event = accepted[before];
	if (event === undefined) throw new Error("ingest accepted no event");
	return event;
}

/** The site's backend proves that the request of `event` is `userId` (#83 builds the routes). */
function identifyAs(
	event: NewEvent,
	userId: string,
	time: string,
): Promise<LinkResult> {
	return linker.linkSession({
		session: event.session as SessionRecord,
		userId,
		proof: "backend",
		at: at(time),
	});
}

async function settle() {
	for (let i = 0; i < 50 && buffer.counters().buffered > 0; i++) {
		await buffer.flush();
	}
	expect(buffer.counters().buffered).toBe(0);
}

/** The actor of every event of a site, in the order the events were received. */
async function actors(site: Site = a): Promise<EventActor[]> {
	await settle();
	return store.eventActors({
		siteId: site.id,
		from: at("00:00:00"),
		to: new Date(at("00:00:00").getTime() + 86_400_000),
	});
}

/** What an actor is, as one comparable word. */
const who = (row: EventActor) =>
	row.actor === null
		? "none"
		: row.actor.type === "user"
			? `user:${row.actor.userId}`
			: `visitor:${row.actor.visitorId.toString("hex")}`;

/** The actor of each event, by the time it was received. */
async function actorsByTime(site: Site = a) {
	return Object.fromEntries(
		(await actors(site)).map((row) => [
			row.receivedAt.toISOString().slice(11, 19),
			who(row),
		]),
	);
}

const visitorOf = (event: NewEvent) =>
	`visitor:${(event.visitorId as Buffer).toString("hex")}`;

async function sharedMarks(site: Site = a) {
	return (
		await scratch().pool.query(
			"select visitor_id from shared_visitors where site_id = $1",
			[site.id],
		)
	).rows.map((row) => (row.visitor_id as Buffer).toString("hex"));
}

describe("identity links on Postgres", () => {
	it("makes two people behind one network who both sign in two actors, with nothing of one under the other after the second identify", async () => {
		// The first person, signed in as user-a, then gone for over 30 minutes.
		const a1 = await send({ time: "10:00:00" });
		const a2 = await send({ time: "10:05:00", path: "/account" });
		expect((await identifyAs(a2, "user-a", "10:05:01")).outcome).toBe("linked");
		// The second person, on the same network and the same browser version.
		const b1 = await send({ time: "11:00:00" });
		const b2 = await send({ time: "11:02:00", path: "/account" });
		expect(b1.sessionId).not.toBe(a1.sessionId);
		const second = await identifyAs(b2, "user-b", "11:02:01");
		expect(second).toMatchObject({ outcome: "shared", linked: true });
		// Both keep browsing on the shared visitor id.
		const after1 = await send({ time: "11:03:00" });
		const after2 = await send({ time: "11:04:00" });
		expect(after1.sessionId).not.toBe(b2.sessionId);
		expect(await actorsByTime()).toEqual({
			"10:00:00": "user:user-a",
			"10:05:00": "user:user-a",
			"11:00:00": "user:user-b",
			"11:02:00": "user:user-b",
			"11:03:00": visitorOf(after1),
			"11:04:00": visitorOf(after2),
		});
		expect(await sharedMarks()).toEqual([
			(a1.visitorId as Buffer).toString("hex"),
		]);
	});

	it("keeps user A's session when user B signs in in the same browser, and links nothing after", async () => {
		await send({ time: "10:00:00" });
		const e2 = await send({ time: "10:01:00" });
		expect((await identifyAs(e2, "user-a", "10:01:01")).outcome).toBe("linked");
		await send({ time: "10:02:00" });
		const e4 = await send({ time: "10:03:00" });
		const second = await identifyAs(e4, "user-b", "10:03:01");
		expect(second).toMatchObject({
			outcome: "shared",
			linked: false,
			session: null,
		});
		const e5 = await send({ time: "10:04:00" });
		const e6 = await send({ time: "10:05:00" });
		expect(e5.sessionId).not.toBe(e4.sessionId);
		expect(e6.sessionId).toBe(e5.sessionId);
		const seen = await actorsByTime();
		expect(seen).toEqual({
			"10:00:00": "user:user-a",
			"10:01:00": "user:user-a",
			"10:02:00": "user:user-a",
			"10:03:00": "user:user-a",
			"10:04:00": visitorOf(e5),
			"10:05:00": visitorOf(e6),
		});
		expect(Object.values(seen)).not.toContain("user:user-b");
	});

	it("puts no event after a reset under the user before it, on a shared computer", async () => {
		await send({ time: "10:00:00" });
		const e2 = await send({ time: "10:01:00" });
		await identifyAs(e2, "user-a", "10:01:01");
		await send({ time: "10:02:00" });
		// The first person signs out, and the site calls reset().
		const e4 = await send({ time: "10:03:00", reset: true });
		const e5 = await send({ time: "10:04:00" });
		const before = await actorsByTime();
		for (const time of ["10:03:00", "10:04:00"]) {
			expect(before[time], time).toBe(visitorOf(e4));
		}
		expect(e4.sessionId).not.toBe(e2.sessionId);
		expect(e5.sessionId).toBe(e4.sessionId);
		// The second person signs in on the same computer.
		const e6 = await send({ time: "10:05:00" });
		expect(await identifyAs(e6, "user-b", "10:05:01")).toMatchObject({
			outcome: "shared",
			linked: true,
		});
		const e7 = await send({ time: "10:06:00" });
		expect(await actorsByTime()).toEqual({
			"10:00:00": "user:user-a",
			"10:01:00": "user:user-a",
			"10:02:00": "user:user-a",
			"10:03:00": "user:user-b",
			"10:04:00": "user:user-b",
			"10:05:00": "user:user-b",
			"10:06:00": visitorOf(e7),
		});
	});

	it("makes one person on two devices one actor through the user id", async () => {
		const phone = { address: "198.51.100.20", agent: "Phone/1" };
		const laptop = { address: "203.0.113.30", agent: "Laptop/1" };
		const p1 = await send({ time: "10:00:00", ...phone });
		const l1 = await send({ time: "10:10:00", ...laptop });
		expect(p1.visitorId?.equals(l1.visitorId as Buffer)).toBe(false);
		expect((await identifyAs(p1, "user-a", "10:00:01")).outcome).toBe("linked");
		expect((await identifyAs(l1, "user-a", "10:10:01")).outcome).toBe("linked");
		await send({ time: "10:11:00", ...phone });
		await send({ time: "10:12:00", ...laptop });
		await store.insertServerEvents(
			[
				{
					siteId: a.id,
					type: "event",
					name: "renewed",
					receivedAt: at("10:13:00"),
					properties: {},
					userId: "user-a",
					idempotencyKey: "renewal-1",
				},
			],
			at("10:13:00"),
		);
		const seen = await actorsByTime();
		expect(Object.keys(seen)).toHaveLength(5);
		expect(new Set(Object.values(seen))).toEqual(new Set(["user:user-a"]));
		expect(await sharedMarks()).toEqual([]);
	});

	it("merges nothing for a visitor id that carries fifty user ids, and the mark stays", async () => {
		const outcomes: LinkResult[] = [];
		for (let i = 0; i < 50; i++) {
			const second = String(i).padStart(2, "0");
			const event = await send({ time: `10:00:${second}` });
			outcomes.push(await identifyAs(event, `user-${i}`, `10:00:${second}`));
		}
		expect(outcomes[0]?.outcome).toBe("linked");
		expect(outcomes[1]).toMatchObject({ outcome: "shared", linked: false });
		for (const result of outcomes.slice(2)) {
			expect(result).toMatchObject({
				outcome: "refused",
				reason: "shared_visitor",
			});
		}
		expect(linker.counters()).toMatchObject({
			linked: 1,
			shared: 1,
			refusedShared: 48,
		});
		const late = await send({ time: "10:01:00" });
		const seen = Object.values(await actorsByTime());
		const users = new Set(seen.filter((actor) => actor.startsWith("user:")));
		expect(users).toEqual(new Set(["user:user-0"]));
		// Only the two events of the first session are under user-0.
		expect(seen.filter((actor) => actor === "user:user-0")).toHaveLength(2);
		expect(await sharedMarks()).toEqual([
			(late.visitorId as Buffer).toString("hex"),
		]);
		const links = await scratch().pool.query(
			"select count(*)::int as n from identity_links",
		);
		expect(links.rows[0].n).toBe(1);
	});

	it("leaves anonymous sessions from earlier and later the same day anonymous", async () => {
		const early = await send({ time: "09:00:00" });
		const signedIn = await send({ time: "10:00:00" });
		expect(signedIn.sessionId).not.toBe(early.sessionId);
		await identifyAs(signedIn, "user-a", "10:00:01");
		const late = await send({ time: "11:00:00" });
		expect(late.sessionId).not.toBe(signedIn.sessionId);
		expect(await actorsByTime()).toEqual({
			"09:00:00": visitorOf(early),
			"10:00:00": "user:user-a",
			"11:00:00": visitorOf(late),
		});
	});

	it("gives a server event its own user, a linked event its link's user, and any other event its visitor", async () => {
		const linked = await send({ time: "10:00:00" });
		await identifyAs(linked, "user-a", "10:00:01");
		const other = await send({ time: "10:01:00", agent: "Other/1" });
		await store.insertServerEvents(
			[
				{
					siteId: a.id,
					type: "event",
					name: "paid",
					receivedAt: at("10:02:00"),
					properties: {},
					userId: "user-z",
					idempotencyKey: "paid-1",
				},
			],
			at("10:02:00"),
		);
		const rows = await actors();
		expect(rows.map((row) => [row.origin, who(row)])).toEqual([
			["browser", "user:user-a"],
			["browser", visitorOf(other)],
			["server", "user:user-z"],
		]);
	});

	it("stores the session, the user, the time and the proof, and one user a session at most", async () => {
		const event = await send({ time: "10:00:00" });
		await linker.linkSession({
			session: event.session as SessionRecord,
			userId: "user-a",
			proof: "browser_proof",
			at: at("10:00:02"),
		});
		const rows = (
			await scratch().pool.query(
				"select site_id, session_id, visitor_id, user_id, linked_at, proof from identity_links",
			)
		).rows;
		expect(rows).toEqual([
			{
				site_id: a.id,
				session_id: event.sessionId,
				visitor_id: event.visitorId,
				user_id: "user-a",
				linked_at: at("10:00:02"),
				proof: "browser_proof",
			},
		]);
		await expect(
			scratch().pool.query(
				"insert into identity_links (site_id, session_id, visitor_id, user_id, linked_at, proof) values ($1, $2, $3, 'user-b', now(), 'backend')",
				[a.id, event.sessionId, event.visitorId],
			),
		).rejects.toMatchObject({ code: "23505" });
		expect((await identifyAs(event, "user-a", "10:00:03")).outcome).toBe(
			"already_linked",
		);
	});

	it("writes a link only for a stored session, with the events before it, and keeps it over a restart", async () => {
		const event = await send({ time: "10:00:00" });
		// The event is still in the buffer. The link waits for it to be written.
		expect(buffer.counters().buffered).toBeGreaterThan(0);
		expect((await identifyAs(event, "user-a", "10:00:01")).outcome).toBe(
			"linked",
		);
		const stored = await scratch().pool.query(
			"select l.user_id from identity_links l join sessions s on s.id = l.session_id",
		);
		expect(stored.rows).toEqual([{ user_id: "user-a" }]);
		// A link that names no stored session is refused by the table.
		await expect(
			scratch().pool.query(
				"insert into identity_links (site_id, session_id, visitor_id, user_id, linked_at, proof) values ($1, $2, $3, 'user-b', now(), 'backend')",
				[a.id, randomUUID(), event.visitorId],
			),
		).rejects.toMatchObject({ code: "23503" });
		// A session that is not the visitor's open one is not linked.
		const ghost: SessionRecord = {
			...(event.session as SessionRecord),
			id: randomUUID(),
		};
		expect(
			await linker.linkSession({
				session: ghost,
				userId: "user-a",
				proof: "backend",
				at: at("10:00:02"),
			}),
		).toMatchObject({ outcome: "refused", reason: "session_ended" });
		// A restart. The link stays, and the session is not taken up again by
		// the next event, which starts a session of its own.
		await buffer.drain();
		fresh();
		const next = await send({ time: "10:05:00" });
		expect(next.sessionId).not.toBe(event.sessionId);
		expect(await actorsByTime()).toEqual({
			"10:00:00": "user:user-a",
			"10:05:00": visitorOf(next),
		});
	});

	it("links in the store no session it does not hold, nor one it holds under another visitor id", async () => {
		const event = await send({ time: "10:00:00" });
		await settle();
		for (const [sessionId, visitorId] of [
			[randomUUID(), event.visitorId as Buffer],
			[event.sessionId as string, Buffer.alloc(16, 7)],
		] as const) {
			expect(
				await store.linkSession({
					siteId: a.id,
					sessionId,
					visitorId,
					userId: "user-a",
					proof: "backend",
					at: at("10:00:01"),
				}),
			).toEqual({ outcome: "refused", reason: "session_not_stored" });
		}
		expect(Object.values(await actorsByTime())).toEqual([visitorOf(event)]);
	});

	it("refuses a user id that cannot be stored, and links nothing", async () => {
		const event = await send({ time: "10:00:00" });
		for (const userId of ["", "x".repeat(257), "a\u0000b", "a\nb", "\ud800"]) {
			expect(await identifyAs(event, userId, "10:00:01")).toMatchObject({
				outcome: "refused",
				reason: "invalid_user_id",
			});
		}
		expect(Object.values(await actorsByTime())).toEqual([visitorOf(event)]);
	});

	it("decides two identifies of one visitor at once one after the other", async () => {
		const event = await send({ time: "10:00:00" });
		const results = await Promise.all([
			identifyAs(event, "user-a", "10:00:01"),
			identifyAs(event, "user-b", "10:00:01"),
		]);
		expect(results.map((result) => result.outcome).sort()).toEqual([
			"linked",
			"shared",
		]);
		expect(await sharedMarks()).toHaveLength(1);
	});

	it("keeps sites apart, for the actor and for the shared mark", async () => {
		const onA = await send({ time: "10:00:00" });
		await identifyAs(onA, "user-a", "10:00:01");
		const second = await send({ time: "10:01:00" });
		await identifyAs(second, "user-b", "10:01:01");
		expect(await sharedMarks(a)).toHaveLength(1);
		// The same network and browser on site b is another visitor, with no mark.
		const onB = await send({ time: "10:02:00", site: b });
		expect((await identifyAs(onB, "user-a", "10:02:01")).outcome).toBe(
			"linked",
		);
		expect(await sharedMarks(b)).toEqual([]);
		// The table refuses a link that names another site than its session's.
		const other = await send({ time: "10:03:00", site: b, agent: "Other/1" });
		await settle();
		await expect(
			scratch().pool.query(
				"insert into identity_links (site_id, session_id, visitor_id, user_id, linked_at, proof) values ($1, $2, $3, 'user-x', now(), 'backend')",
				[a.id, other.sessionId, other.visitorId],
			),
		).rejects.toMatchObject({ code: "23503" });
	});

	it("reads a link on its own site only, also when the table holds one that names another site", async () => {
		const other = await send({ time: "10:03:00", site: b, agent: "Other/1" });
		await settle();
		const pool = scratch().pool;
		// Without the foreign key, as a table changed by hand could be.
		await pool.query(
			"alter table identity_links drop constraint identity_links_session_site_fkey",
		);
		try {
			await pool.query(
				"insert into identity_links (site_id, session_id, visitor_id, user_id, linked_at, proof) values ($1, $2, $3, 'user-x', now(), 'backend')",
				[a.id, other.sessionId, other.visitorId],
			);
			// The actor expression does not read it.
			expect((await actorsByTime(b))["10:03:00"]).toBe(visitorOf(other));
			// And the session is not taken for a linked one. It goes on from the table.
			resolver.clearSessionCache();
			const next = await send({ time: "10:04:00", site: b, agent: "Other/1" });
			expect(next.sessionId).toBe(other.sessionId);
		} finally {
			await pool.query("delete from identity_links");
			await pool.query(
				"alter table identity_links add constraint identity_links_session_site_fkey foreign key (session_id, site_id) references sessions (id, site_id) on delete cascade",
			);
		}
	});
});
