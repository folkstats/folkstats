import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { runMigrations } from "./db/migrate.js";
import { createDropCounter } from "./drops.js";
import { createEventBuffer } from "./event-buffer.js";
import { PgDropStore } from "./store/pg-drop-store.js";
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
 * The drop counters on Postgres (#66). Drops go through the real app, the
 * real counter and the real table, the counts survive a restart of the
 * counter and the app, and the routes read them back.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../db/migrations");
let site: Site;
let other: Site;
const today = () => new Date().toISOString().slice(0, 10);

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	const sites = new PgSiteStore(scratch().pool);
	site = await sites.create({
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: {
			analytics_mode: "extended",
			address_event_burst: 10,
			address_events_per_minute: 60,
		},
		slug: "drops",
		name: "Drops",
		hostnames: ["drops.test"],
	});
	other = await sites.create({
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: {},
		slug: "other",
		name: "Other",
		hostnames: ["other.test"],
	});
});

/** One process of the server: its own counter, limiter and buffer. */
function boot() {
	const { logger, lines } = captureLogger();
	const pool = scratch().pool;
	const store = new PgEventStore(pool);
	const buffer = createEventBuffer({ store, logger });
	const dropStore = new PgDropStore(pool);
	const drops = createDropCounter({ store: dropStore, logger });
	const owners = new PgOwnerStore(pool);
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			logger,
			store,
			sink: buffer,
			sites: new PgSiteStore(pool),
			owners,
			drops,
			dropStore,
		}),
	);
	const send = async (
		body: unknown,
		peer = "198.51.100.1",
		headers: Record<string, string> = {},
	) => {
		const res = await requestFromPeer(app, peer, "/api/event", {
			method: "POST",
			headers: { "content-type": "text/plain", ...headers },
			body: typeof body === "string" ? body : JSON.stringify(body),
		});
		expect(res.status).toBe(202);
		expect(await res.text()).toBe("");
	};
	return { app, buffer, drops, owners, send, lines };
}

const pageview = (s: Site, url: string) => ({
	site: s.siteKey,
	type: "pageview",
	url,
});

describe("the stored drop counts", () => {
	/** Every stored count, with the site written as `site`, `other` or null, sorted. */
	const all = async () => {
		const result = await scratch().pool.query(
			"select site_id, to_char(day, 'YYYY-MM-DD') as day, reason, count::int as count from ingest_drops",
		);
		const name = (id: string | null) =>
			id === null
				? null
				: id === site.id
					? "site"
					: id === other.id
						? "other"
						: id;
		return result.rows
			.map((row) => ({ ...row, site_id: name(row.site_id) }))
			.sort((a, b) =>
				`${a.reason} ${a.site_id}`.localeCompare(`${b.reason} ${b.site_id}`),
			);
	};

	afterAll(async () => {
		await scratch().pool.query("delete from ingest_drops");
	});

	it("are added by site, day and reason, with the install's apart, and survive a restart", async () => {
		const first = boot();
		await first.send(pageview(site, "https://elsewhere.test/"));
		await first.send(pageview(site, "https://elsewhere.test/"));
		await first.send({
			...pageview(site, "https://drops.test/"),
			site: "mm_x",
		});
		await first.send("{nope");
		// From an address of its own, whose burst is 10.
		for (let i = 0; i < 12; i++) {
			await first.send(pageview(site, "https://drops.test/"), "198.51.100.2");
		}
		await first.drops.drain();
		await first.buffer.drain();
		expect(await all()).toEqual([
			{ site_id: "site", day: today(), reason: "address_rate", count: 2 },
			{
				site_id: "site",
				day: today(),
				reason: "hostname_not_allowed",
				count: 2,
			},
			{ site_id: null, day: today(), reason: "not_json", count: 1 },
			{ site_id: null, day: today(), reason: "unknown_site", count: 1 },
		]);
		// A new process, with new buckets, adds to the stored counts.
		const second = boot();
		await second.send(pageview(site, "https://elsewhere.test/"));
		await second.send(pageview(other, "https://elsewhere.test/"));
		await second.send("{nope");
		await second.drops.drain();
		await second.buffer.drain();
		expect(await all()).toEqual([
			{ site_id: "site", day: today(), reason: "address_rate", count: 2 },
			{
				site_id: "other",
				day: today(),
				reason: "hostname_not_allowed",
				count: 1,
			},
			{
				site_id: "site",
				day: today(),
				reason: "hostname_not_allowed",
				count: 3,
			},
			{ site_id: null, day: today(), reason: "not_json", count: 2 },
			{ site_id: null, day: today(), reason: "unknown_site", count: 1 },
		]);
		// The routes read them, each site apart and the install apart.
		const session = await ownerSession(second.owners);
		const read = async (path: string) => {
			const res = await requestFromPeer(second.app, "127.0.0.1", path, {
				headers: session.headers,
			});
			expect(res.status).toBe(200);
			return res.json();
		};
		expect(await read(`/v1/sites/${site.id}/drops`)).toMatchObject({
			site_id: site.id,
			total: 5,
			reasons: [
				{ reason: "hostname_not_allowed", count: 3 },
				{ reason: "address_rate", count: 2 },
			],
		});
		expect(await read(`/v1/sites/${other.id}/drops`)).toMatchObject({
			total: 1,
		});
		expect(await read("/v1/drops")).toMatchObject({
			site_id: null,
			total: 3,
			reasons: [
				{ reason: "not_json", count: 2 },
				{ reason: "unknown_site", count: 1 },
			],
		});
	});

	it("skips the counts of a site that is gone, and keeps the rest of the batch", async () => {
		await scratch().pool.query("delete from ingest_drops");
		const store = new PgDropStore(scratch().pool);
		await store.addDrops([
			{
				siteId: "00000000-0000-4000-8000-000000000099",
				day: "2026-12-01",
				reason: "site_rate",
				count: 3,
			},
			{ siteId: site.id, day: "2026-12-01", reason: "site_rate", count: 4 },
			{ siteId: null, day: "2026-12-01", reason: "site_rate", count: 5 },
			{ siteId: null, day: "2026-12-01", reason: "site_rate", count: 1 },
		]);
		expect(await all()).toEqual([
			{ site_id: null, day: "2026-12-01", reason: "site_rate", count: 6 },
			{ site_id: "site", day: "2026-12-01", reason: "site_rate", count: 4 },
		]);
		expect(
			await store.listDrops({
				siteId: site.id,
				from: "2026-12-01",
				to: "2026-12-01",
			}),
		).toEqual([{ day: "2026-12-01", reason: "site_rate", count: 4 }]);
		expect(
			await store.listDrops({
				siteId: site.id,
				from: "2026-12-02",
				to: "2026-12-31",
			}),
		).toEqual([]);
	});

	it("refuses a reason that is not one word, and a count below one", async () => {
		const pool = scratch().pool;
		await expect(
			pool.query(
				"insert into ingest_drops (site_id, day, reason, count) values (null, '2026-12-01', 'Not a reason', 1)",
			),
		).rejects.toMatchObject({ code: "23514" });
		await expect(
			pool.query(
				"insert into ingest_drops (site_id, day, reason, count) values (null, '2026-12-01', 'site_rate', 0)",
			),
		).rejects.toMatchObject({ code: "23514" });
	});
});

describe("the review of #66: days Postgres cannot take", () => {
	it("answers 400, not 500, for a day outside the years the routes take", async () => {
		const pool = scratch().pool;
		const owners = new PgOwnerStore(pool);
		const app = createApp(
			testOptions({
				dashboardOrigin: "http://127.0.0.1:9",
				logger: captureLogger().logger,
				sites: new PgSiteStore(pool),
				owners,
				dropStore: new PgDropStore(pool),
			}),
		);
		const session = await ownerSession(owners);
		const statuses: Record<string, number> = {};
		for (const query of [
			"from=0000-01-01&to=0000-01-31",
			"to=0000-01-15",
			"to=2000-01-10",
		]) {
			const res = await requestFromPeer(
				app,
				"127.0.0.1",
				`/v1/drops?${query}`,
				{
					headers: session.headers,
				},
			);
			statuses[query] = res.status;
		}
		expect(statuses).toEqual({
			"from=0000-01-01&to=0000-01-31": 400,
			"to=0000-01-15": 400,
			"to=2000-01-10": 200,
		});
	});
});

describe("a property named __proto__ (#176)", () => {
	it("is removed from the stored event, which keeps the rest, and counted for the site as property_key_reserved", async () => {
		const pool = scratch().pool;
		await pool.query("delete from ingest_drops");
		const before = await pool.query(
			"select coalesce(max(id), 0)::text as id from events",
		);
		const process = boot();
		// The text a tracker or a hand-written request sends. The key is an
		// own key once the server parses it.
		const body = `{"site":"${site.siteKey}","type":"event","name":"proto_check","url":"https://drops.test/","properties":{"__proto__":{"polluted":1},"plan":"pro"}}`;
		// As a person's browser, because an event with no user agent is a
		// declared bot and is never stored (#57).
		const browser = { "user-agent": BROWSER_USER_AGENT };
		await process.send(body, "198.51.100.9", browser);
		await process.send(
			`{"site":"${site.siteKey}","type":"pageview","url":"https://drops.test/","properties":{"__proto__":"x"}}`,
			"198.51.100.9",
			browser,
		);
		await process.drops.drain();
		await process.buffer.drain();
		const stored = await pool.query(
			"select type, name, properties, properties ? '__proto__' as has_key from events where site_id = $1 and id > $2::bigint order by id",
			[site.id, before.rows[0].id],
		);
		expect(stored.rows).toEqual([
			{
				type: "event",
				name: "proto_check",
				properties: { plan: "pro" },
				has_key: false,
			},
			{ type: "pageview", name: null, properties: {}, has_key: false },
		]);
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
		const counted = await pool.query(
			"select site_id, reason, count::int as count from ingest_drops",
		);
		expect(counted.rows).toEqual([
			{ site_id: site.id, reason: "property_key_reserved", count: 2 },
		]);
		const session = await ownerSession(process.owners);
		const res = await requestFromPeer(
			process.app,
			"127.0.0.1",
			`/v1/sites/${site.id}/drops`,
			{ headers: session.headers },
		);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			total: 2,
			reasons: [{ reason: "property_key_reserved", count: 2 }],
		});
	});
});
