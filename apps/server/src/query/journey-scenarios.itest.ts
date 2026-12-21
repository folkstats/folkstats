import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { runMigrations } from "../db/migrate.js";
import { createEventBuffer, type EventBuffer } from "../event-buffer.js";
import {
	createIdentityLinker,
	type IdentityLinker,
	type LinkResult,
} from "../identity-links.js";
import { ingest } from "../ingest.js";
import type { NewEvent, SessionRecord } from "../store/event-store.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgOwnerStore } from "../store/pg-owner-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import { PgTrackingPlanStore } from "../store/pg-tracking-plan-store.js";
import type { Site } from "../store/site-store.js";
import {
	captureLogger,
	ownerSession,
	get as plainGet,
	serveApp,
	type TestSession,
	testOptions,
} from "../test-helpers.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { createVisitorResolver, type VisitorResolver } from "../visitors.js";

/**
 * The scenarios of #79 against the journey route (#74). Each one is the
 * scenario of `identity-links.itest.ts` with the same steps: events through
 * `ingest`, the real buffer and the visitor resolver, links through the one
 * internal function. What is read back is each actor's journey, through
 * `POST /v1/sites/{id}/query/journey`, as a client reads it.
 *
 * A journey here is written as the times of the steps of each session, one
 * list for each session, then the names of the server events.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

let a: Site;
let b: Site;
let buffer: EventBuffer;
let resolver: VisitorResolver;
let store: PgEventStore;
let sites: PgSiteStore;
let linker: IdentityLinker;
let accepted: NewEvent[] = [];
let session: TestSession | undefined;
let port = 0;
let close: () => Promise<void> = async () => {};
const { logger } = captureLogger();

const DAY = "2026-12-09";
const at = (time: string) => new Date(`${DAY}T${time}Z`);

function fresh() {
	resolver = createVisitorResolver({ store });
	linker = createIdentityLinker({ store, visitors: resolver, buffer });
}

beforeAll(async () => {
	const pool = scratch().pool;
	await runMigrations({ pool, directory });
	sites = new PgSiteStore(pool);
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
	store = new PgEventStore(pool);
	buffer = createEventBuffer({ store, logger: captureLogger().logger });
	const owners = new PgOwnerStore(pool);
	session = await ownerSession(owners);
	const served = await serveApp(
		createApp(
			testOptions({
				owners,
				dashboardOrigin: "http://127.0.0.1:9",
				store,
				sites,
				planStore: new PgTrackingPlanStore(pool),
				logger,
				// After every scenario's day, so a journey holds all of it.
				now: () => new Date(`${DAY}T23:00:00Z`),
			}),
		),
		logger,
	);
	port = served.port;
	close = served.close;
});
afterAll(async () => {
	await buffer.drain();
	await close();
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

/** The site's backend proves that the request of `event` is `userId`. */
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

interface Journey {
	shared: boolean;
	/** The times of each session's steps, a list for each session. */
	sessions: string[][];
	/** The users of the sessions' links, in order. */
	links: (string | null)[];
	server: string[];
}

/** One actor's journey through the route, every page of it. */
async function journeyOf(
	type: "user" | "visitor",
	actor: string,
	site: Site = a,
): Promise<Journey> {
	await settle();
	const out: Journey = { shared: false, sessions: [], links: [], server: [] };
	let cursor: string | null = null;
	for (let page = 0; page < 20; page++) {
		const payload = JSON.stringify({
			type,
			actor,
			limit: 3,
			...(cursor === null ? {} : { cursor }),
		});
		const res = await plainGet(port, `/v1/sites/${site.id}/query/journey`, {
			method: "POST",
			headers: {
				...session?.headers,
				"content-type": "application/json",
				"content-length": String(Buffer.byteLength(payload)),
			},
			body: payload,
		});
		const json = JSON.parse(res.body.toString());
		expect(res.status, res.body.toString()).toBe(200);
		out.shared = json.shared;
		for (const item of json.items) {
			if (item.kind === "server_event") {
				out.server.push(item.name);
				continue;
			}
			const times = item.steps.map((step: { at: string }) =>
				step.at.slice(11, 19),
			);
			if (item.continued) {
				out.sessions.at(-1)?.push(...times);
			} else {
				out.sessions.push(times);
				out.links.push(item.link?.user ?? null);
			}
		}
		cursor = json.next_cursor;
		if (cursor === null) return out;
	}
	throw new Error("The journey did not end.");
}

const hexOf = (event: NewEvent) => (event.visitorId as Buffer).toString("hex");

describe("the scenarios of #79, read as journeys", () => {
	it("gives two people behind one network who both sign in two separate journeys, and the visitor id after them its own, shared", async () => {
		const a1 = await send({ time: "10:00:00" });
		const a2 = await send({ time: "10:05:00", path: "/account" });
		expect((await identifyAs(a2, "user-a", "10:05:01")).outcome).toBe("linked");
		const b1 = await send({ time: "11:00:00" });
		const b2 = await send({ time: "11:02:00", path: "/account" });
		expect(b1.sessionId).not.toBe(a1.sessionId);
		expect((await identifyAs(b2, "user-b", "11:02:01")).outcome).toBe("shared");
		await send({ time: "11:03:00" });
		await send({ time: "11:04:00" });
		expect(await journeyOf("user", "user-a")).toEqual({
			shared: false,
			sessions: [["10:00:00", "10:05:00"]],
			links: ["user-a"],
			server: [],
		});
		expect(await journeyOf("user", "user-b")).toEqual({
			shared: false,
			sessions: [["11:00:00", "11:02:00"]],
			links: ["user-b"],
			server: [],
		});
		expect(await journeyOf("visitor", hexOf(a1))).toEqual({
			shared: true,
			sessions: [["11:03:00", "11:04:00"]],
			links: [null],
			server: [],
		});
	});

	it("keeps user A's session when user B signs in in the same browser, and gives B nothing", async () => {
		await send({ time: "10:00:00" });
		const e2 = await send({ time: "10:01:00" });
		await identifyAs(e2, "user-a", "10:01:01");
		await send({ time: "10:02:00" });
		const e4 = await send({ time: "10:03:00" });
		expect((await identifyAs(e4, "user-b", "10:03:01")).outcome).toBe("shared");
		await send({ time: "10:04:00" });
		await send({ time: "10:05:00" });
		expect((await journeyOf("user", "user-a")).sessions).toEqual([
			["10:00:00", "10:01:00", "10:02:00", "10:03:00"],
		]);
		expect((await journeyOf("user", "user-b")).sessions).toEqual([]);
		const shared = await journeyOf("visitor", hexOf(e4));
		expect(shared.shared).toBe(true);
		expect(shared.sessions).toEqual([["10:04:00", "10:05:00"]]);
	});

	it("puts nothing after a reset in the journey of the user before it, on a shared computer", async () => {
		await send({ time: "10:00:00" });
		const e2 = await send({ time: "10:01:00" });
		await identifyAs(e2, "user-a", "10:01:01");
		await send({ time: "10:02:00" });
		await send({ time: "10:03:00", reset: true });
		await send({ time: "10:04:00" });
		const e6 = await send({ time: "10:05:00" });
		await identifyAs(e6, "user-b", "10:05:01");
		const e7 = await send({ time: "10:06:00" });
		expect((await journeyOf("user", "user-a")).sessions).toEqual([
			["10:00:00", "10:01:00", "10:02:00"],
		]);
		expect((await journeyOf("user", "user-b")).sessions).toEqual([
			["10:03:00", "10:04:00", "10:05:00"],
		]);
		expect(await journeyOf("visitor", hexOf(e7))).toMatchObject({
			shared: true,
			sessions: [["10:06:00"]],
		});
	});

	it("makes one person on two devices one journey through the user id, with a server event in place", async () => {
		const phone = { address: "198.51.100.20", agent: "Phone/1" };
		const laptop = { address: "203.0.113.30", agent: "Laptop/1" };
		const p1 = await send({ time: "10:00:00", ...phone });
		const l1 = await send({ time: "10:10:00", ...laptop });
		await identifyAs(p1, "user-a", "10:00:01");
		await identifyAs(l1, "user-a", "10:10:01");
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
		expect(await journeyOf("user", "user-a")).toEqual({
			shared: false,
			sessions: [
				["10:00:00", "10:11:00"],
				["10:10:00", "10:12:00"],
			],
			links: ["user-a", "user-a"],
			server: ["renewed"],
		});
		// Each device's visitor id has nothing of its own.
		expect((await journeyOf("visitor", hexOf(p1))).sessions).toEqual([]);
		expect((await journeyOf("visitor", hexOf(l1))).sessions).toEqual([]);
	});

	it("merges nothing for a visitor id that carries fifty user ids", async () => {
		let first: NewEvent | undefined;
		for (let i = 0; i < 50; i++) {
			const second = String(i).padStart(2, "0");
			const event = await send({ time: `10:00:${second}` });
			first ??= event;
			await identifyAs(event, `user-${i}`, `10:00:${second}`);
		}
		await send({ time: "10:01:00" });
		expect((await journeyOf("user", "user-0")).sessions).toEqual([
			["10:00:00", "10:00:01"],
		]);
		for (const i of [1, 2, 49]) {
			expect((await journeyOf("user", `user-${i}`)).sessions).toEqual([]);
		}
		const shared = await journeyOf("visitor", hexOf(first as NewEvent));
		expect(shared.shared).toBe(true);
		// Every step of the visitor id but the two of user-0's session.
		expect(shared.sessions.flat()).toHaveLength(49);
		expect(shared.sessions.flat()).not.toContain("10:00:00");
	});

	it("leaves anonymous sessions from earlier and later the same day out of the user's journey", async () => {
		const early = await send({ time: "09:00:00" });
		const signedIn = await send({ time: "10:00:00" });
		await identifyAs(signedIn, "user-a", "10:00:01");
		await send({ time: "11:00:00" });
		expect((await journeyOf("user", "user-a")).sessions).toEqual([
			["10:00:00"],
		]);
		expect(await journeyOf("visitor", hexOf(early))).toEqual({
			shared: false,
			sessions: [["09:00:00"], ["11:00:00"]],
			links: [null, null],
			server: [],
		});
	});

	it("keeps sites apart, also when the link table holds a row that names another site's session", async () => {
		const onA = await send({ time: "10:00:00" });
		await identifyAs(onA, "user-a", "10:00:01");
		const onB = await send({ time: "10:01:00", site: b });
		await identifyAs(onB, "user-a", "10:01:01");
		const other = await send({ time: "10:03:00", site: b, agent: "Other/1" });
		await settle();
		expect((await journeyOf("user", "user-a", a)).sessions).toEqual([
			["10:00:00"],
		]);
		expect((await journeyOf("user", "user-a", b)).sessions).toEqual([
			["10:01:00"],
		]);
		const pool = scratch().pool;
		// Without the foreign key, as a table changed by hand could be, a row
		// names site A and a session of site B.
		await pool.query(
			"alter table identity_links drop constraint identity_links_session_site_fkey",
		);
		try {
			await pool.query(
				"insert into identity_links (site_id, session_id, visitor_id, user_id, linked_at, proof) values ($1, $2, $3, 'user-x', $4, 'backend')",
				[a.id, other.sessionId, other.visitorId, at("10:03:01")],
			);
			// Site A has no such session, and on site B it is still anonymous.
			expect((await journeyOf("user", "user-x", a)).sessions).toEqual([]);
			expect((await journeyOf("user", "user-x", b)).sessions).toEqual([]);
			expect((await journeyOf("visitor", hexOf(other), b)).sessions).toEqual([
				["10:03:00"],
			]);
		} finally {
			await pool.query("delete from identity_links where user_id = 'user-x'");
			await pool.query(
				"alter table identity_links add constraint identity_links_session_site_fkey foreign key (session_id, site_id) references sessions (id, site_id) on delete cascade",
			);
		}
	});
});
