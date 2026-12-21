import { randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { CHANNELS } from "../sources/channels.js";
import { useScratchDatabase } from "../testing/scratch.js";
import type { NewEvent, SessionRecord, SessionSource } from "./event-store.js";
import { PgEventStore } from "./pg-event-store.js";
import { PgSiteStore } from "./pg-site-store.js";

/** The salt table and the session table behind the EventStore, on Postgres. */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

let siteId = "";
let otherSiteId = "";

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	const sites = new PgSiteStore(scratch().pool);
	const base = {
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: {} as Record<string, never>,
	};
	siteId = (
		await sites.create({
			...base,
			slug: "one",
			name: "One",
			hostnames: ["one.test"],
		})
	).id;
	otherSiteId = (
		await sites.create({
			...base,
			slug: "two",
			name: "Two",
			hostnames: ["two.test"],
		})
	).id;
});

const at = (iso: string) => new Date(iso);

function session(over: Partial<SessionRecord> = {}): SessionRecord {
	return {
		id: randomUUID(),
		siteId,
		visitorId: randomBytes(16),
		startedAt: at("2026-12-06T10:00:00Z"),
		lastActivityAt: at("2026-12-06T10:00:00Z"),
		entryPage: "/",
		exitPage: "/",
		pageviews: 1,
		events: 1,
		...over,
	};
}

function eventOf(s: SessionRecord, over: Partial<NewEvent> = {}): NewEvent {
	return {
		siteId: s.siteId,
		type: "pageview",
		name: null,
		receivedAt: s.lastActivityAt,
		properties: {},
		visitorId: s.visitorId,
		sessionId: s.id,
		session: s,
		...over,
	};
}

describe("visitor salts", () => {
	it("makes the salt of a day once and gives every caller the same one", async () => {
		const store = new PgEventStore(scratch().pool);
		const second = new PgEventStore(scratch().pool);
		expect(await store.findSalt("2026-12-01")).toBeNull();
		const got = await Promise.all(
			Array.from({ length: 12 }, (_, i) =>
				(i % 2 === 0 ? store : second).getOrCreateSalt(
					"2026-12-01",
					randomBytes(32),
				),
			),
		);
		for (const salt of got) {
			expect(salt).toHaveLength(32);
			expect(salt.equals(got[0] as Buffer)).toBe(true);
		}
		expect((await store.findSalt("2026-12-01"))?.equals(got[0] as Buffer)).toBe(
			true,
		);
		const count = await scratch().pool.query(
			"select count(*)::int as n from visitor_salts where day = '2026-12-01'",
		);
		expect(count.rows[0].n).toBe(1);
		// A later candidate does not replace it.
		const again = await store.getOrCreateSalt("2026-12-01", randomBytes(32));
		expect(again.equals(got[0] as Buffer)).toBe(true);
	});

	it("deletes the salts of days before the one given, and keeps that day", async () => {
		const store = new PgEventStore(scratch().pool);
		for (const day of ["2026-11-01", "2026-11-02", "2026-11-03"]) {
			await store.getOrCreateSalt(day, randomBytes(32));
		}
		const deleted = await store.deleteSaltsBefore("2026-11-03");
		expect(deleted).toBe(2);
		expect(await store.findSalt("2026-11-02")).toBeNull();
		expect(await store.findSalt("2026-11-03")).not.toBeNull();
	});
});

describe("sessions behind the EventStore", () => {
	it("writes the events and the session together, once, with the last state", async () => {
		const store = new PgEventStore(scratch().pool);
		const first = session({ entryPage: "/pricing", exitPage: "/pricing" });
		const second: SessionRecord = {
			...first,
			lastActivityAt: at("2026-12-06T10:03:30Z"),
			exitPage: "/signup",
			pageviews: 2,
			events: 2,
		};
		const result = await store.insertBatch([
			eventOf(first),
			eventOf(second, { receivedAt: second.lastActivityAt }),
		]);
		expect(result.inserted).toBe(2);
		const rows = (
			await scratch().pool.query("select * from sessions where id = $1", [
				first.id,
			])
		).rows;
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			site_id: siteId,
			entry_page: "/pricing",
			exit_page: "/signup",
			pageviews: 2,
			events: 2,
			duration_seconds: 210,
			bounce: false,
		});
		expect(rows[0].visitor_id.equals(first.visitorId)).toBe(true);
		const events = await scratch().pool.query(
			"select visitor_id, session_id from events where session_id = $1",
			[first.id],
		);
		expect(events.rows).toHaveLength(2);
		expect(events.rows[0].visitor_id.equals(first.visitorId)).toBe(true);
	});

	it("updates the row a later batch carries, and calls one page view a bounce", async () => {
		const store = new PgEventStore(scratch().pool);
		const first = session();
		await store.insertBatch([eventOf(first)]);
		const one = (
			await scratch().pool.query("select bounce from sessions where id = $1", [
				first.id,
			])
		).rows[0];
		expect(one.bounce).toBe(true);
		const next: SessionRecord = {
			...first,
			lastActivityAt: at("2026-12-06T10:05:00Z"),
			events: 2,
		};
		await store.insertBatch([eventOf(next, { type: "event", name: "signup" })]);
		const two = (
			await scratch().pool.query(
				"select bounce, events, pageviews from sessions where id = $1",
				[first.id],
			)
		).rows[0];
		expect(two).toEqual({ bounce: false, events: 2, pageviews: 1 });
	});

	it("stores an event without a session as it always did, with null columns", async () => {
		const store = new PgEventStore(scratch().pool);
		await store.insertBatch([
			{
				siteId,
				type: "event",
				name: "plain",
				receivedAt: at("2026-12-06T11:00:00Z"),
				properties: {},
			},
		]);
		const row = (
			await scratch().pool.query(
				"select visitor_id, session_id from events where name = 'plain'",
			)
		).rows[0];
		expect(row).toEqual({ visitor_id: null, session_id: null });
	});

	it("writes nothing when one row of the batch is refused", async () => {
		const store = new PgEventStore(scratch().pool);
		const good = session();
		const bad = session({ pageviews: 5, events: 1 });
		await expect(
			store.insertBatch([eventOf(good, { name: null }), eventOf(bad)]),
		).rejects.toThrow();
		const n = await scratch().pool.query(
			"select (select count(*) from sessions where id = any($1))::int as s, (select count(*) from events where session_id = any($1))::int as e",
			[[good.id, bad.id]],
		);
		expect(n.rows[0]).toEqual({ s: 0, e: 0 });
	});

	it("finds the open session of a visitor on a site, newest first, at the boundary too", async () => {
		const store = new PgEventStore(scratch().pool);
		const id = randomBytes(16);
		const older = session({
			visitorId: id,
			lastActivityAt: at("2026-12-06T12:00:00Z"),
			startedAt: at("2026-12-06T12:00:00Z"),
		});
		const newer = session({
			visitorId: id,
			lastActivityAt: at("2026-12-06T12:20:00Z"),
			startedAt: at("2026-12-06T12:10:00Z"),
		});
		const elsewhere = session({
			siteId: otherSiteId,
			visitorId: id,
			lastActivityAt: at("2026-12-06T12:25:00Z"),
			startedAt: at("2026-12-06T12:25:00Z"),
		});
		await store.insertBatch([
			eventOf(older, { receivedAt: older.lastActivityAt }),
			eventOf(newer, { receivedAt: newer.lastActivityAt }),
			eventOf(elsewhere, { receivedAt: elsewhere.lastActivityAt }),
		]);
		const found = await store.findOpenSession(
			siteId,
			[id],
			at("2026-12-06T11:00:00Z"),
		);
		expect(found?.id).toBe(newer.id);
		expect(found?.siteId).toBe(siteId);
		expect(found?.pageviews).toBe(1);
		expect(found?.entryPage).toBe("/");
		expect(found?.lastActivityAt.toISOString()).toBe(
			"2026-12-06T12:20:00.000Z",
		);
		expect(
			(await store.findOpenSession(siteId, [id], at("2026-12-06T12:20:00Z")))
				?.id,
		).toBe(newer.id);
		expect(
			await store.findOpenSession(siteId, [id], at("2026-12-06T12:20:01Z")),
		).toBeNull();
		expect(
			await store.findOpenSession(
				siteId,
				[randomBytes(16)],
				at("2026-12-06T00:00:00Z"),
			),
		).toBeNull();
		expect(
			await store.findOpenSession(siteId, [], at("2026-12-06T00:00:00Z")),
		).toBeNull();
		const other = await store.findOpenSession(
			otherSiteId,
			[id],
			at("2026-12-06T00:00:00Z"),
		);
		expect(other?.id).toBe(elsewhere.id);
	});

	it("keeps a path with quotes and SQL in it as plain text", async () => {
		const store = new PgEventStore(scratch().pool);
		const path = "/a'b\";drop table sessions;--";
		const s = session({ entryPage: path, exitPage: path });
		await store.insertBatch([eventOf(s)]);
		const row = (
			await scratch().pool.query(
				"select entry_page from sessions where id = $1",
				[s.id],
			)
		).rows[0];
		expect(row.entry_page).toBe(path);
	});
});

describe("the source of a session behind the EventStore (#43)", () => {
	const source = (over: Partial<SessionSource> = {}): SessionSource => ({
		channel: "search",
		source: "Google",
		referrerHost: "www.google.com",
		utmSource: "google",
		utmMedium: "organic",
		utmCampaign: "c",
		utmTerm: "t",
		utmContent: "x",
		landingPage: "/pricing",
		rulesVersion: 1,
		...over,
	});

	it("writes the label with the session and reads it back", async () => {
		const store = new PgEventStore(scratch().pool);
		const s = session({ source: source() });
		await store.insertBatch([eventOf(s)]);
		const found = await store.findOpenSession(
			siteId,
			[s.visitorId],
			at("2026-12-06T09:00:00Z"),
		);
		expect(found?.source).toEqual(source());
	});

	it("reads a session written with no label as null", async () => {
		const store = new PgEventStore(scratch().pool);
		const s = session();
		await store.insertBatch([eventOf(s)]);
		const found = await store.findOpenSession(
			siteId,
			[s.visitorId],
			at("2026-12-06T09:00:00Z"),
		);
		expect(found?.source).toBeNull();
	});

	it("never changes a label that is stored, whatever a later write carries", async () => {
		const store = new PgEventStore(scratch().pool);
		const first = session({
			country: "DK",
			source: source(),
			agent: {
				device: "desktop",
				browser: "Chrome",
				browserMajor: 138,
				os: "Windows",
				osMajor: 10,
			},
		});
		await store.insertBatch([eventOf(first)]);
		const later: SessionRecord = {
			...first,
			country: "US",
			lastActivityAt: at("2026-12-06T10:05:00Z"),
			pageviews: 2,
			events: 2,
			agent: {
				device: "mobile",
				browser: "Safari",
				browserMajor: 17,
				os: "iOS",
				osMajor: 17,
			},
			source: source({
				channel: "paid",
				source: "x",
				landingPage: "/other",
				rulesVersion: 9,
			}),
		};
		await store.insertBatch([
			eventOf(later, { receivedAt: later.lastActivityAt }),
		]);
		const row = (
			await scratch().pool.query(
				"select country, channel, source, landing_page, rules_version, device,browser,browser_major,os,os_major,events from sessions where id = $1",
				[first.id],
			)
		).rows[0];
		expect(row).toEqual({
			country: "DK",
			channel: "search",
			source: "Google",
			landing_page: "/pricing",
			rules_version: 1,
			device: "desktop",
			browser: "Chrome",
			browser_major: 138,
			os: "Windows",
			os_major: 10,
			events: 2,
		});
	});

	it("accepts each of the seven channels and refuses any other", async () => {
		const run = (channel: string) =>
			scratch().pool.query(
				"insert into sessions (id, site_id, visitor_id, started_at, last_activity_at, pageviews, events, duration_seconds, bounce, channel, rules_version) values ($1, $2, $3, now(), now(), 1, 1, 0, true, $4, 1)",
				[randomUUID(), siteId, randomBytes(16), channel],
			);
		for (const channel of CHANNELS) await run(channel);
		await expect(run("Search")).rejects.toThrow(/sessions_channel_known/);
		await expect(run("")).rejects.toThrow(/sessions_channel_known/);
	});

	it("refuses a channel with no rules version, and values over their caps", async () => {
		const insert = (columns: string, values: unknown[]) =>
			scratch().pool.query(
				`insert into sessions (id, site_id, visitor_id, started_at, last_activity_at, pageviews, events, duration_seconds, bounce, ${columns}) values ($1, $2, $3, now(), now(), 1, 1, 0, true, ${values.map((_v, i) => `$${i + 4}`).join(", ")})`,
				[randomUUID(), siteId, randomBytes(16), ...values],
			);
		await expect(insert("channel", ["direct"])).rejects.toThrow(
			/sessions_labelled_together/,
		);
		await expect(insert("rules_version", [1])).rejects.toThrow(
			/sessions_labelled_together/,
		);
		const labelled = "channel, rules_version, ";
		await expect(
			insert(`${labelled}utm_term`, ["direct", 1, "x".repeat(101)]),
		).rejects.toThrow(/sessions_utm_term_length/);
		await expect(
			insert(`${labelled}referrer_host`, ["direct", 1, "x".repeat(254)]),
		).rejects.toThrow(/sessions_referrer_host_length/);
		await expect(
			insert(`${labelled}landing_page`, ["direct", 1, `/${"x".repeat(512)}`]),
		).rejects.toThrow(/sessions_landing_page_length/);
		await insert(`${labelled}referrer_host, landing_page, utm_term`, [
			"direct",
			1,
			"x".repeat(253),
			`/${"x".repeat(511)}`,
			"x".repeat(100),
		]);
	});
});
