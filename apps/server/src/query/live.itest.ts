import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { runMigrations } from "../db/migrate.js";
import type { NewEvent } from "../store/event-store.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgOwnerStore } from "../store/pg-owner-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import type { Site } from "../store/site-store.js";
import {
	ownerSession,
	get as plainGet,
	serveApp,
	type TestSession,
	testOptions,
} from "../test-helpers.js";
import { useScratchDatabase } from "../testing/scratch.js";

/**
 * Visitors right now on a real database (#33). The clock is 10:00:00Z and the
 * window is the five minutes up to it, both ends included. Each event below is
 * written by hand with the time it should or should not count at.
 */
const scratch = useScratchDatabase();

/**
 * Since #47 /v1 needs the owner's session. A test-only helper writes an owner
 * and a session row into the scratch database, and `get` sends the session's
 * cookie and CSRF token. Each app reads the same database through `owners()`.
 */
let session: TestSession | undefined;
const owners = () => new PgOwnerStore(scratch().pool);
const get: typeof plainGet = (port, path, options = {}) =>
	plainGet(port, path, {
		...options,
		headers: { ...session?.headers, ...options.headers },
	});
const directory = resolve(import.meta.dirname, "../../../../db/migrations");
const CLOCK = new Date("2026-10-28T10:00:00Z");

let a: Site;
let b: Site;
let empty: Site;
let port = 0;
let close: () => Promise<void> = async () => {};

const visitor = (n: number) => Buffer.alloc(16, n);
function event(
	site: Site,
	at: string,
	visitorN: number | null,
	type: "pageview" | "event" = "pageview",
): NewEvent {
	return {
		siteId: site.id,
		type,
		name: type === "event" ? "signup" : null,
		receivedAt: new Date(at),
		properties: {},
		hostname: "example.test",
		path: "/",
		params: {},
		hasClickId: false,
		visitorId: visitorN === null ? null : visitor(visitorN),
		sessionId: null,
		session: null,
	};
}

beforeAll(async () => {
	const pool = scratch().pool;
	await runMigrations({ pool, directory });
	session = await ownerSession(owners());
	await pool.query(
		"create table events_2026_10 partition of events for values from ('2026-10-01T00:00:00Z') to ('2026-11-01T00:00:00Z')",
	);
	const sites = new PgSiteStore(pool);
	const store = new PgEventStore(pool);
	const base = {
		baseCurrency: "USD",
		settings: {} as Record<string, never>,
		timeZone: "UTC",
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
	empty = await sites.create({
		...base,
		slug: "e",
		name: "E",
		hostnames: ["e.test"],
	});
	await store.insertBatch([
		// Inside. Visitor 1 has two events and counts once.
		event(a, "2026-10-28T09:59:59Z", 1),
		event(a, "2026-10-28T09:58:00Z", 1, "event"),
		// Exactly five minutes before the clock. Counts, the start is included.
		event(a, "2026-10-28T09:55:00Z", 2),
		// One second before that. Does not count.
		event(a, "2026-10-28T09:54:59Z", 3),
		// Exactly the clock. Counts, the end is included.
		event(a, "2026-10-28T10:00:00Z", 4),
		// After the clock. Does not count.
		event(a, "2026-10-28T10:00:01Z", 5),
		// An event with no visitor id is not counted.
		event(a, "2026-10-28T09:59:00Z", null),
		// Site B has recent events of its own, and one for the same visitor id
		// as a visitor of A. Neither may reach A.
		event(b, "2026-10-28T09:59:00Z", 1),
		event(b, "2026-10-28T09:59:00Z", 90),
		event(b, "2026-10-28T09:59:30Z", 91),
	]);
	const served = await serveApp(
		createApp(
			testOptions({
				owners: owners(),
				dashboardOrigin: "http://127.0.0.1:9",
				store,
				sites,
				now: () => CLOCK,
			}),
		),
	);
	port = served.port;
	close = served.close;
});
afterAll(async () => {
	await close();
});

async function live(site: Site, suffix = "") {
	const res = await get(port, `/v1/sites/${site.id}/query/live${suffix}`);
	return { status: res.status, json: JSON.parse(res.body.toString()) };
}

describe("visitors right now, on rows", () => {
	it("keeps country totals empty on a quiet site", async () => {
		expect((await live(empty, "?countries=true")).json.countries).toEqual([]);
	});

	it.each(["privacy", "extended"] as const)(
		"counts each %s visitor once, at the latest matching session",
		async (mode) => {
			const pool = scratch().pool;
			const site = await new PgSiteStore(pool).create({
				slug: mode,
				name: mode,
				baseCurrency: "USD",
				hostnames: [`${mode}.test`],
				timeZone: "UTC",
				settings: { analytics_mode: mode },
			});
			function located(
				n: number,
				age: number,
				country: string | null,
				kind: "bot" | "person" = "person",
				owner = site,
			) {
				const at = new Date(CLOCK.getTime() - age);
				const id = randomUUID();
				return {
					...event(owner, at.toISOString(), n),
					sessionId: id,
					session: {
						id,
						siteId: owner.id,
						visitorId: visitor(n),
						startedAt: at,
						lastActivityAt: at,
						entryPage: "/",
						exitPage: "/",
						events: 1,
						pageviews: 1,
						country,
						kind,
					},
				};
			}
			const foreign = located(6, 310000, "US", "person", b);
			const wrongVisitor = located(20, 310000, "IN");
			await new PgEventStore(pool).insertBatch([
				located(1, 15001, "US"),
				located(1, 15000, "SE"),
				located(1, -1, "NO"),
				located(2, 15001, "SE"),
				// A tied event time is resolved by the database event number.
				located(3, 0, "FR"),
				located(3, 0, "GB"),
				located(4, 0, "unknown"),
				located(5, 300000, null),
				foreign,
				{
					...event(site, CLOCK.toISOString(), 6),
					sessionId: foreign.sessionId,
				},
				wrongVisitor,
				{
					...event(site, CLOCK.toISOString(), 7),
					sessionId: wrongVisitor.sessionId,
				},
				located(8, 0, "AA"),
				event(site, CLOCK.toISOString(), null),
				located(9, 500, "FI", "bot"),
				located(2, 100, "FI", "bot"),
			]);
			const people = await live(site, "?countries=true");
			expect(people.status).toBe(200);
			expect(people.json.visitors).toBe((await live(site)).json.visitors);
			expect(people.json.countries).toEqual([
				{ country: null, visitors: 5, recent: 4 },
				{ country: "SE", visitors: 2, recent: 1 },
				{ country: "GB", visitors: 1, recent: 1 },
			]);
			expect(
				(await live(site, "?countries=true&kinds=bot")).json.countries,
			).toEqual([{ country: "FI", visitors: 2, recent: 2 }]);
			const all = await live(site, "?countries=true&kinds=person,bot");
			expect(all.json.visitors).toBe(9);
			expect(all.json.countries).toEqual([
				{ country: null, visitors: 5, recent: 4 },
				{ country: "FI", visitors: 2, recent: 2 },
				{ country: "GB", visitors: 1, recent: 1 },
				{ country: "SE", visitors: 1, recent: 1 },
			]);
		},
	);

	it("counts distinct visitor ids from five minutes before the clock up to it, both ends included", async () => {
		const res = await live(a);
		expect(res.status).toBe(200);
		// Visitors 1, 2 and 4. Not 3 (one second too old), not 5 (after the
		// clock), not the event with no visitor id.
		expect(res.json.visitors).toBe(3);
		expect(res.json.since).toBe("2026-10-28T09:55:00.000Z");
		expect(res.json.until).toBe("2026-10-28T10:00:00.000Z");
	});

	it("never counts another site's events, not even for the same visitor id", async () => {
		const res = await live(b);
		// Visitors 1, 90 and 91 of B, and A's events do not add to it.
		expect(res.json.visitors).toBe(3);
		const none = await live(empty);
		expect(none.json.visitors).toBe(0);
		expect(none.json.freshness.state).toBe("never");
	});

	it("reports the freshness of the site, from its latest event", async () => {
		const res = await live(a);
		expect(res.json.freshness.last_event_at).toBe("2026-10-28T10:00:01.000Z");
		expect(res.json.freshness.as_of).toBe("2026-10-28T10:00:00.000Z");
	});
});
