import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "./db/migrate.js";
import { createEventBuffer, type EventBuffer } from "./event-buffer.js";
import { ingest } from "./ingest.js";
import { maintenanceJobs } from "./jobs/schedules.js";
import { PgEventStore } from "./store/pg-event-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import type { Site } from "./store/site-store.js";
import { captureLogger } from "./test-helpers.js";
import { useScratchDatabase } from "./testing/scratch.js";
import { createVisitorResolver, type VisitorResolver } from "./visitors.js";

/**
 * Visitors and sessions end to end through `ingest`, the real buffer and a
 * real database. The clock is the `now` that ingest takes, so a session
 * across midnight costs no waiting.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../db/migrations");

let a: Site;
let b: Site;
let buffer: EventBuffer;
let resolver: VisitorResolver;
let store: PgEventStore;
let sites: PgSiteStore;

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
	resolver = createVisitorResolver({ store });
});
afterAll(async () => {
	await buffer.drain();
});

interface Send {
	site?: Site;
	type?: "pageview" | "event";
	url?: string;
	address?: string;
	agent?: string;
	at: string;
}

async function send(over: Send, who = resolver) {
	const site = over.site ?? a;
	const type = over.type ?? "pageview";
	const body = JSON.stringify({
		site: site.siteKey,
		type,
		...(type === "event" ? { name: "signup" } : {}),
		...(over.url === undefined && type === "pageview"
			? { url: "https://a.test/" }
			: over.url === undefined
				? {}
				: { url: over.url }),
	});
	await ingest(
		new Request("http://x.test/api/event", {
			method: "POST",
			headers: {
				"content-type": "text/plain",
				"user-agent": over.agent ?? "Agent/1",
			},
			body,
		}),
		{ sink: buffer, sites, visitors: who, now: () => new Date(over.at) },
		over.address ?? "198.51.100.1",
	);
}

async function settle() {
	for (let i = 0; i < 50 && buffer.counters().buffered > 0; i++) {
		await buffer.flush();
	}
	expect(buffer.counters().buffered).toBe(0);
}

async function sessionsOf(site: Site) {
	await settle();
	return (
		await scratch().pool.query(
			"select * from sessions where site_id = $1 order by started_at, id",
			[site.id],
		)
	).rows;
}

const reset = async () => {
	await settle();
	await scratch().pool.query("delete from events");
	await scratch().pool.query("delete from sessions");
	await scratch().pool.query("delete from visitor_salts");
	resolver = createVisitorResolver({ store });
};

describe("visitors and sessions on Postgres", () => {
	it("counts a session's events, pages, duration and bounce, and flips the bounce", async () => {
		await reset();
		await send({
			at: "2026-12-06T10:00:00Z",
			url: "https://a.test/pricing?q=1#h",
		});
		let rows = await sessionsOf(a);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			pageviews: 1,
			events: 1,
			entry_page: "/pricing",
			exit_page: "/pricing",
			duration_seconds: 0,
			bounce: true,
		});
		await send({ at: "2026-12-06T10:04:10Z", url: "https://a.test/signup" });
		rows = await sessionsOf(a);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			pageviews: 2,
			events: 2,
			entry_page: "/pricing",
			exit_page: "/signup",
			duration_seconds: 250,
			bounce: false,
		});
		await send({ at: "2026-12-06T10:05:00Z", type: "event" });
		rows = await sessionsOf(a);
		expect(rows[0]).toMatchObject({
			pageviews: 2,
			events: 3,
			exit_page: "/signup",
		});
		const events = await scratch().pool.query(
			"select visitor_id, session_id from events order by id",
		);
		expect(events.rows).toHaveLength(3);
		for (const row of events.rows) {
			expect(row.session_id).toBe(rows[0].id);
			expect(row.visitor_id.equals(rows[0].visitor_id)).toBe(true);
		}
	});

	it("calls a lone custom event a visit that is not a bounce", async () => {
		await reset();
		await send({ at: "2026-12-06T10:00:00Z", type: "event" });
		const rows = await sessionsOf(a);
		expect(rows[0]).toMatchObject({
			pageviews: 0,
			events: 1,
			entry_page: null,
			bounce: false,
		});
	});

	it("keeps a 29 minute gap and a gap of exactly 30 in one session and ends it at 31", async () => {
		await reset();
		await send({ at: "2026-12-06T10:00:00Z" });
		await send({ at: "2026-12-06T10:29:00Z" });
		await send({ at: "2026-12-06T10:59:00Z" });
		expect(await sessionsOf(a)).toHaveLength(1);
		await send({ at: "2026-12-06T11:30:00Z" });
		const rows = await sessionsOf(a);
		expect(rows.map((r) => r.events)).toEqual([3, 1]);
	});

	it("gives two addresses on one agent two visitors and two sessions", async () => {
		await reset();
		await send({ at: "2026-12-06T10:00:00Z", address: "198.51.100.1" });
		await send({ at: "2026-12-06T10:00:01Z", address: "198.51.100.2" });
		const rows = await sessionsOf(a);
		expect(rows).toHaveLength(2);
		expect(rows[0].visitor_id.equals(rows[1].visitor_id)).toBe(false);
	});

	it("gives one person on two sites two unrelated ids and two sessions", async () => {
		await reset();
		await send({ at: "2026-12-06T10:00:00Z", site: a });
		await send({ at: "2026-12-06T10:00:01Z", site: b, url: "https://b.test/" });
		const one = await sessionsOf(a);
		const two = await sessionsOf(b);
		expect(one).toHaveLength(1);
		expect(two).toHaveLength(1);
		expect(one[0].visitor_id.equals(two[0].visitor_id)).toBe(false);
		expect(one[0].id).not.toBe(two[0].id);
	});

	it("carries a session across midnight with yesterday's salt, and the next day's event and the old_salts job delete the salts before yesterday", async () => {
		await reset();
		await send({ at: "2026-12-06T23:50:00Z" });
		await send({ at: "2026-12-07T00:10:00Z", url: "https://a.test/after" });
		const rows = await sessionsOf(a);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ events: 2, exit_page: "/after" });
		const events = (await scratch().pool.query("select visitor_id from events"))
			.rows;
		expect(events[0].visitor_id.equals(events[1].visitor_id)).toBe(true);
		const days = await scratch().pool.query(
			"select day::text as day from visitor_salts order by day",
		);
		expect(days.rows.map((r) => r.day)).toEqual(["2026-12-06", "2026-12-07"]);
		// Two days on, the first event of the day deletes the first salt, in
		// every process and whatever METRICS_JOBS says.
		await send({ at: "2026-12-08T09:00:00Z" });
		const saltDays = async () =>
			(
				await scratch().pool.query(
					"select day::text as day from visitor_salts order by day",
				)
			).rows.map((r) => r.day);
		expect(await saltDays()).toEqual(["2026-12-07", "2026-12-08"]);
		// The old_salts job (#63) deletes one too, for a day with no event.
		await scratch().pool.query(
			"insert into visitor_salts (day, salt) values ('2026-12-01', $1)",
			[randomBytes(32)],
		);
		const job = maintenanceJobs({ store }).find((j) => j.name === "old_salts");
		await job?.run({ now: new Date("2026-12-08T09:00:00Z") });
		expect(await saltDays()).toEqual(["2026-12-07", "2026-12-08"]);
	});

	it("finds a session again after the cache is emptied, and starts a new one after a restart (#79)", async () => {
		await reset();
		await send({ at: "2026-12-06T10:00:00Z", url: "https://a.test/one" });
		await settle();
		resolver.clearSessionCache();
		await send({ at: "2026-12-06T10:10:00Z", url: "https://a.test/two" });
		await settle();
		const rows = await sessionsOf(a);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			events: 2,
			pageviews: 2,
			entry_page: "/one",
			exit_page: "/two",
		});
		// A new resolver on the same database, as after a restart. The process
		// does not know how the stored session ended, so it starts a new one.
		const restarted = createVisitorResolver({ store });
		await send(
			{ at: "2026-12-06T10:20:00Z", url: "https://a.test/three" },
			restarted,
		);
		await settle();
		const after = await sessionsOf(a);
		expect(after).toHaveLength(2);
	});

	it("gives two server instances the same salt, so the same visitor the same id", async () => {
		await reset();
		const other = createVisitorResolver({
			store: new PgEventStore(scratch().pool),
		});
		await Promise.all([
			send({ at: "2026-12-06T10:00:00Z" }, resolver),
			send({ at: "2026-12-06T10:00:00Z" }, other),
		]);
		await settle();
		const salts = await scratch().pool.query(
			"select count(*)::int as n from visitor_salts",
		);
		expect(salts.rows[0].n).toBe(1);
		const ids = await scratch().pool.query(
			"select count(distinct visitor_id)::int as n from events",
		);
		expect(ids.rows[0].n).toBe(1);
	});

	it("stores a path as text and not as SQL", async () => {
		await reset();
		// A path parameter (from the semicolon on) is dropped by the address
		// cleaning (#32), so the hostile text sits before it.
		const path = `/x'%20drop%20table%20sessions--${randomBytes(3).toString("hex")}`;
		await send({
			at: "2026-12-06T10:00:00Z",
			url: `https://a.test${path};jsessionid=dropped?x=1#y`,
		});
		const rows = await sessionsOf(a);
		expect(rows[0].entry_page).toBe(path);
	});
});
