import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { runMigrations } from "./db/migrate.js";
import { createEventBuffer } from "./event-buffer.js";
import type { EventStore } from "./store/event-store.js";
import { PgEventStore } from "./store/pg-event-store.js";
import { PgOwnerStore } from "./store/pg-owner-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import type { Site } from "./store/site-store.js";
import {
	BROWSER_USER_AGENT,
	captureLogger,
	ownerSession,
	requestFromPeer,
	testOptions,
} from "./test-helpers.js";
import { useScratchDatabase } from "./testing/scratch.js";

/**
 * An event the full write buffer refuses (#343), on Postgres, through the
 * real app, the real buffer and the reports. A session is written with the
 * state its stored events carry, so a page the buffer refused must leave no
 * trace in that state: not in its counts, its bounce, its duration, its entry
 * page or its source. Before #343 the resolver changed the session before the
 * buffer was asked, and the next stored event of the session carried a page
 * that has no row.
 *
 * The check of the session invariants (`sessionInvariants`, #185) does not
 * see this. It compares a session's span and its visitor with its events, and
 * never its counts, so it answers zero here before the fix and after.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../db/migrations");

let site: Site;

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	site = await new PgSiteStore(scratch().pool).create({
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: { analytics_mode: "extended" },
		slug: "full",
		name: "Full",
		hostnames: ["full.test"],
	});
});

const dayOf = (at: Date, days = 0) =>
	new Date(at.getTime() + days * 86_400_000).toISOString().slice(0, 10);

describe("a page the full buffer refused (#343)", () => {
	it("is in no session's counts, bounce, duration, entry page or source, and the reports agree with the rows", async () => {
		const { logger } = captureLogger();
		const pool = scratch().pool;
		const pg = new PgEventStore(pool);
		// A database that can be taken away, so the buffer fills.
		let down = true;
		const store: EventStore = Object.create(pg, {
			insertBatch: {
				value: (...args: Parameters<EventStore["insertBatch"]>) =>
					down ? Promise.reject(new Error("down")) : pg.insertBatch(...args),
			},
		});
		const buffer = createEventBuffer({ store, logger, capacity: 1 });
		const owners = new PgOwnerStore(pool);
		const app = createApp(
			testOptions({
				dashboardOrigin: "http://127.0.0.1:9",
				logger,
				store: pg,
				sink: buffer,
				sites: new PgSiteStore(pool),
				owners,
			}),
		);
		const view = async (peer: string, path: string, referrer?: string) => {
			const res = await requestFromPeer(app, peer, "/api/event", {
				method: "POST",
				headers: {
					"content-type": "text/plain",
					"user-agent": BROWSER_USER_AGENT,
				},
				body: JSON.stringify({
					site: site.siteKey,
					type: "pageview",
					url: `https://full.test${path}`,
					...(referrer === undefined ? {} : { referrer }),
				}),
			});
			expect(res.status).toBe(202);
		};
		// Writes what waits. The buffer holds one event, so a test that wants a
		// page stored writes it before the next one is sent.
		const settle = async () => {
			down = false;
			for (let i = 0; i < 10 && buffer.counters().buffered > 0; i++) {
				await buffer.flush();
			}
			expect(buffer.counters().buffered).toBe(0);
		};
		const from = new Date();

		// Another visitor's page fills the buffer of one place.
		await view("198.51.100.9", "/other");
		expect(buffer.counters().buffered).toBe(1);
		// The landing page of a visit from a search engine is refused.
		await view("198.51.100.1", "/landing", "https://search.test/?q=x");
		expect(buffer.counters().droppedFull).toBe(1);
		await settle();
		// A second later the visitor's next page, from a link on the site, is
		// stored. Its session must not start at the refused page.
		await new Promise((done) => setTimeout(done, 1_100));
		await view("198.51.100.1", "/second", "https://full.test/landing");
		await settle();
		// A third visitor: a page stored, one refused, one stored.
		await view("198.51.100.2", "/a");
		await settle();
		down = true;
		await view("198.51.100.3", "/filler");
		expect(buffer.counters().buffered).toBe(1);
		await view("198.51.100.2", "/b");
		expect(buffer.counters().droppedFull).toBe(2);
		await settle();
		await view("198.51.100.2", "/c");
		await settle();

		const rows = await pool.query<{
			pages: string[];
			pageviews: number;
			events: number;
			bounce: boolean;
			duration_seconds: number;
			entry_page: string | null;
			landing_page: string | null;
			referrer_host: string | null;
		}>(
			`select array_agg(e.path order by e.received_at) as pages, s.pageviews,
			        s.events, s.bounce, s.duration_seconds, s.entry_page,
			        s.landing_page, s.referrer_host
			 from sessions s join events e on e.session_id = s.id
			 where s.site_id = $1
			 group by s.id order by min(e.received_at)`,
			[site.id],
		);
		const bySecond = rows.rows.find((row) => row.pages.includes("/second"));
		// The visit is the page that was stored, and only that. Its source is
		// read from that page, a link on the site, and not from the refused
		// page's search engine.
		expect(bySecond).toEqual({
			pages: ["/second"],
			pageviews: 1,
			events: 1,
			bounce: true,
			duration_seconds: 0,
			entry_page: "/second",
			landing_page: "/second",
			referrer_host: "full.test",
		});
		const byC = rows.rows.find((row) => row.pages.includes("/c"));
		expect(byC).toMatchObject({
			pages: ["/a", "/c"],
			pageviews: 2,
			events: 2,
			entry_page: "/a",
		});
		// Every session counts exactly its rows.
		for (const row of rows.rows) {
			expect(row.pageviews, row.pages.join(" ")).toBe(row.pages.length);
			expect(row.events, row.pages.join(" ")).toBe(row.pages.length);
		}

		// The reports read the same thing. Views per session and the bounce
		// rate come from the session rows, the page views from the events.
		const { headers } = await ownerSession(owners);
		const res = await requestFromPeer(
			app,
			"127.0.0.1",
			`/v1/sites/${site.id}/query/totals`,
			{
				method: "POST",
				headers: { ...headers, "content-type": "application/json" },
				body: JSON.stringify({
					range: { from: dayOf(from, -1), to: dayOf(new Date(), 1) },
					metrics: [
						"sessions",
						"pageviews",
						"bounce_rate",
						"views_per_session",
					],
				}),
			},
		);
		expect(res.status, await res.clone().text()).toBe(200);
		const { metrics } = (await res.json()) as {
			metrics: Record<string, number>;
		};
		// Four sessions, /other, /second, /a /c and /filler. Five pages stored.
		expect(metrics.sessions).toBe(4);
		expect(metrics.pageviews).toBe(5);
		expect(metrics.views_per_session).toBeCloseTo(5 / 4);
		expect(metrics.bounce_rate).toBeCloseTo(3 / 4);

		// The check of the session invariants is blind to counts. It answers
		// zero here, as it did before the fix, when the counts were off.
		const invariants = await pg.sessionInvariants({ siteId: site.id });
		expect(invariants).toMatchObject({
			sessions: 4,
			eventVisitorMismatch: 0,
			eventOutsideSession: 0,
			eventWithoutSession: 0,
			sessionWithoutEvents: 0,
		});
	});
});
