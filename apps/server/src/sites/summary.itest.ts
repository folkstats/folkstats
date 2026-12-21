import { resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { runMigrations } from "../db/migrate.js";
import { createQueryPool, QUERY_POOL_SIZE } from "../db/pool.js";
import type { NewEvent } from "../store/event-store.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgOwnerStore } from "../store/pg-owner-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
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

/**
 * The summary of every site (#118) on a real database, with a fixture worked
 * out by hand. The clock is set by the test.
 *
 *   NOW         2026-06-15T10:30:00Z
 *   window      [2026-06-14T10:30:00Z, NOW)           the last 24 hours
 *   before      [2026-06-13T10:30:00Z, 2026-06-14T10:30:00Z)
 *   first point 2026-06-14T11:00:00Z, hour 0 of 24, and hour 23 is
 *               2026-06-15T10:00:00Z, the hour in progress
 *
 * A visitor id is the 16 bytes of `vid(n)`. The same `vid(1)` visits site
 * Alpha and site Bravo, and the test shows that nothing adds them up.
 *
 * Alpha (stale after 2880 minutes, the default)
 *   10:00 15th  v1 page view            hour 23, window
 *   10:29:59    v1 page view            hour 23, window
 *   09:15       v2 page view            hour 22, window
 *   09:16       v2 custom event         counts a visitor, not a page view
 *   08:00       no visitor id, page view  hour 21, window, no visitor
 *   10:30 14th  v3 page view            exactly the start of the window, in
 *                                       it, and before hour 0, so in no point
 *   11:00 14th  v7 page view            hour 0, window
 *   10:29:59 14th v4 page view          just before the window, in "before"
 *   10:30 13th  v1 page view            exactly the start of "before"
 *   10:29:59 13th v5 page view          before both
 *   10:30 15th  v6 page view            exactly NOW, in neither (not yet)
 *   window   visitors {v1,v2,v3,v7} = 4   page views 2+1+1+1+1 = 6
 *   before   visitors {v4,v1} = 2         page views 2
 *   last event 2026-06-15T10:30:00Z
 * Bravo (stale after 60 minutes)
 *   09:45 15th  v1 page view            hour 23 is 10:00, so this is hour 22
 *   window   visitors 1, page views 1     before 0 and 0
 *   last event 2026-06-15T09:45:00Z, fresh
 * Charlie  no event at all, never
 * Delta    archived, one page view of v9 at 09:00 15th (hour 22)
 * Echo     stale after 60 minutes, one page view of v8 on 2026-06-10, stale
 *
 * Archived sites are left out unless asked for, so the totals are
 *   page views in the window: Alpha 6 + Bravo 1 = 7, with Delta 8
 *   page views before: 2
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
const NOW = new Date("2026-06-15T10:30:00Z");
const HOUR = 3_600_000;

const vid = (n: number) => Buffer.alloc(16, n);
let sites: PgSiteStore;
let store: PgEventStore;
let alpha: Site;
let bravo: Site;
let charlie: Site;
let delta: Site;
let echo: Site;
let port = 0;
let close: () => Promise<void> = async () => {};
let queryPool: ReturnType<typeof createQueryPool>;

const event = (
	site: Site,
	at: string,
	visitor: number | null,
	type: "pageview" | "event" = "pageview",
): NewEvent => ({
	siteId: site.id,
	type,
	name: type === "event" ? "signup" : null,
	receivedAt: new Date(at),
	properties: {},
	hostname: site.hostnames[0] ?? null,
	path: "/",
	params: {},
	hasClickId: false,
	visitorId: visitor === null ? null : vid(visitor),
});

beforeAll(async () => {
	const pool = scratch().pool;
	await runMigrations({ pool, directory });
	session = await ownerSession(owners());
	// The migration makes partitions from the current month on. The fixture
	// lives in June 2026.
	await pool.query(
		"create table events_2026_06 partition of events for values from ('2026-06-01T00:00:00Z') to ('2026-07-01T00:00:00Z')",
	);
	sites = new PgSiteStore(pool);
	queryPool = createQueryPool(scratch().url);
	store = new PgEventStore(queryPool);
	const base = {
		timeZone: "UTC",
		baseCurrency: "USD",
	};
	alpha = await sites.create({
		...base,
		slug: "alpha",
		name: "Alpha",
		hostnames: ["alpha.test", "www.alpha.test"],
		settings: { analytics_mode: "extended" as const },
	});
	bravo = await sites.create({
		...base,
		slug: "bravo",
		name: "Bravo",
		hostnames: ["bravo.test"],
		settings: { analytics_mode: "extended", stale_after_minutes: 60 },
	});
	charlie = await sites.create({
		...base,
		slug: "charlie",
		name: "Charlie",
		hostnames: ["charlie.test"],
		settings: { analytics_mode: "extended" as const },
	});
	delta = await sites.create({
		...base,
		slug: "delta",
		name: "Delta",
		hostnames: ["delta.test"],
		settings: { analytics_mode: "extended" as const },
	});
	echo = await sites.create({
		...base,
		slug: "echo",
		name: "Echo",
		hostnames: ["echo.test"],
		settings: { analytics_mode: "extended", stale_after_minutes: 60 },
	});
	const writer = new PgEventStore(pool);
	await writer.insertBatch([
		event(alpha, "2026-06-15T10:00:00Z", 1),
		event(alpha, "2026-06-15T10:29:59Z", 1),
		event(alpha, "2026-06-15T09:15:00Z", 2),
		event(alpha, "2026-06-15T09:16:00Z", 2, "event"),
		event(alpha, "2026-06-15T08:00:00Z", null),
		event(alpha, "2026-06-14T10:30:00Z", 3),
		event(alpha, "2026-06-14T11:00:00Z", 7),
		event(alpha, "2026-06-14T10:29:59Z", 4),
		event(alpha, "2026-06-13T10:30:00Z", 1),
		event(alpha, "2026-06-13T10:29:59Z", 5),
		event(alpha, "2026-06-15T10:30:00Z", 6),
		event(bravo, "2026-06-15T09:45:00Z", 1),
		event(delta, "2026-06-15T09:00:00Z", 9),
		event(echo, "2026-06-10T12:00:00Z", 8),
	]);
	await sites.update(delta.id, { archived: true });
	const { logger } = captureLogger();
	const app = createApp(
		testOptions({
			owners: owners(),
			dashboardOrigin: "http://127.0.0.1:9",
			store: writer,
			queryStore: store,
			sites,
			logger,
			now: () => NOW,
		}),
	);
	const served = await serveApp(app, logger);
	port = served.port;
	close = served.close;
});
afterAll(async () => {
	await close();
	await queryPool.end();
});

interface Reply {
	status: number;
	text: string;
	// biome-ignore lint/suspicious/noExplicitAny: a test reads whatever came back
	json: any;
}

async function call(method: string, path: string): Promise<Reply> {
	const res = await get(port, path, { method });
	const text = res.body.toString();
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		json = undefined;
	}
	return { status: res.status, text, json };
}

const summary = (query = "") => call("GET", `/v1/sites/summary${query}`);
// biome-ignore lint/suspicious/noExplicitAny: a test reads whatever came back
const slugs = (reply: Reply) => reply.json.sites.map((s: any) => s.slug);
// biome-ignore lint/suspicious/noExplicitAny: a test reads whatever came back
const row = (reply: Reply, slug: string): any =>
	// biome-ignore lint/suspicious/noExplicitAny: a test reads whatever came back
	reply.json.sites.find((s: any) => s.slug === slug);

describe("the numbers", () => {
	it("keeps live net by site, window and reported currency, apart from test money and absent connections", async () => {
		const pool = scratch().pool;
		expect(row(await summary(), "charlie").revenue).toBeNull();
		await pool.query(
			`insert into stripe_webhook_secrets (site_id,livemode,ciphertext,nonce,tag,key_version)
			select id,id=$1::uuid,$3,$4,$5,1 from sites where id in ($1,$2)`,
			[
				bravo.id,
				charlie.id,
				Buffer.alloc(1),
				Buffer.alloc(12),
				Buffer.alloc(16),
			],
		);
		const add = async (
			site: Site,
			id: string,
			type: string,
			hours: number,
			amount: number,
			currency = "USD",
			live = true,
			settled?: [number, string],
		) => {
			await pool.query(
				`insert into revenue_events (site_id,provider,provider_object_id,type,payment_object_id,occurred_at,received_at,
				amount_minor,currency,livemode,settled_amount_minor,settled_currency)
				values ($1,'flow',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
				[
					site.id,
					id,
					type,
					["payment", "renewal"].includes(type) ? null : "pay",
					new Date(NOW.getTime() - hours * 3600000),
					NOW,
					amount,
					currency,
					live,
					settled?.[0],
					settled?.[1],
				],
			);
		};
		await add(alpha, "pay", "payment", 48, 900);
		await add(alpha, "next", "renewal", 24, 800, "EUR", true, [700, "USD"]);
		await add(alpha, "refund", "refund", 12, 200);
		await add(alpha, "refund", "refund_reversed", 8, 200);
		await add(alpha, "partial", "refund", 6, 100);
		await add(alpha, "lost", "dispute", 25, 300);
		await add(alpha, "lost", "dispute_reversed", 4, 300);
		await add(alpha, "open", "dispute", 3, 50);
		await add(alpha, "yen", "payment", 1, 1500, "JPY", true, [1000, "EUR"]);
		await add(alpha, "kwd", "payment", 1, 3456, "KWD");
		await add(alpha, "future", "payment", 0, 999);
		await add(alpha, "test", "payment", 1, 999, "USD", false);
		await add(charlie, "test", "payment", 1, 999, "USD", false);
		await add(echo, "old", "payment", 49, 900);
		await add(delta, "large", "payment", 2, Number.MAX_SAFE_INTEGER);
		await add(delta, "more", "payment", 1, 1);
		const usd = (net_minor: number | null) => ({
			currency: "USD",
			minor_unit_digits: 2,
			net_minor,
		});
		const reply = await summary("?include_archived=true");
		expect(row(reply, "alpha").revenue).toEqual({
			last_24h: [
				usd(850),
				{ currency: "JPY", minor_unit_digits: 0, net_minor: 1500 },
				{ currency: "KWD", minor_unit_digits: 3, net_minor: 3456 },
			],
			previous_24h: [usd(600)],
		});
		for (const slug of ["bravo", "echo"])
			expect(row(reply, slug).revenue).toEqual({
				last_24h: [usd(0)],
				previous_24h: [usd(0)],
			});
		expect(row(reply, "charlie").revenue).toBeNull();
		expect(row(reply, "delta").revenue.last_24h).toEqual([usd(null)]);
		const limited = await summary("?q=bravo");
		expect(limited.json.sites).toEqual([row(reply, "bravo")]);
	});

	it("are worked out by hand for the window and the 24 hours before", async () => {
		const reply = await summary();
		expect(reply.status, reply.text).toBe(200);
		const a = row(reply, "alpha");
		expect(a.last_24h).toEqual({ visitors: 4, pageviews: 6 });
		expect(a.previous_24h).toEqual({ visitors: 2, pageviews: 2 });
		const b = row(reply, "bravo");
		expect(b.last_24h).toEqual({ visitors: 1, pageviews: 1 });
		expect(b.previous_24h).toEqual({ visitors: 0, pageviews: 0 });
		const c = row(reply, "charlie");
		expect(c.last_24h).toEqual({ visitors: 0, pageviews: 0 });
		expect(c.previous_24h).toEqual({ visitors: 0, pageviews: 0 });
	});

	it("answers the window it used", async () => {
		const reply = await summary();
		expect(reply.json.since).toBe("2026-06-14T10:30:00.000Z");
		expect(reply.json.until).toBe("2026-06-15T10:30:00.000Z");
		expect(reply.json.previous_since).toBe("2026-06-13T10:30:00.000Z");
	});

	it("cuts 24 hourly points on whole hours, oldest first, the last one in progress", async () => {
		const reply = await summary();
		const a = row(reply, "alpha");
		expect(a.hourly).toHaveLength(24);
		expect(a.hourly[0].start).toBe("2026-06-14T11:00:00.000Z");
		expect(a.hourly[23].start).toBe("2026-06-15T10:00:00.000Z");
		for (let i = 1; i < 24; i++) {
			expect(
				Date.parse(a.hourly[i].start) - Date.parse(a.hourly[i - 1].start),
			).toBe(HOUR);
		}
		const nonZero = a.hourly
			// biome-ignore lint/suspicious/noExplicitAny: a test reads whatever came back
			.map((p: any, i: number) => [i, p.visitors, p.pageviews])
			// biome-ignore lint/suspicious/noExplicitAny: a test reads whatever came back
			.filter((p: any) => p[1] !== 0 || p[2] !== 0);
		expect(nonZero).toEqual([
			[0, 1, 1],
			[21, 0, 1],
			[22, 1, 1],
			[23, 1, 2],
		]);
		// The event at 10:30 on the 14th is in the window and before hour 0.
		const sum = a.hourly.reduce(
			(n: number, p: { pageviews: number }) => n + p.pageviews,
			0,
		);
		expect(sum).toBe(5);
		expect(a.last_24h.pageviews).toBe(6);
	});

	it("hold the same shape for a site with no event", async () => {
		const c = row(await summary(), "charlie");
		expect(c.hourly).toHaveLength(24);
		expect(c.hourly.every((p: { visitors: number }) => p.visitors === 0)).toBe(
			true,
		);
	});

	it("name the main host name and the pin, and never the site key", async () => {
		const reply = await summary();
		const a = row(reply, "alpha");
		expect(a.hostname).toBe("alpha.test");
		expect(a.pinned).toBe(false);
		expect(a.archived_at).toBeNull();
		expect(reply.text).not.toContain(alpha.siteKey);
	});
});

describe("freshness", () => {
	it("is the site's own, from its own last event and its own threshold", async () => {
		const reply = await summary("?include_archived=true");
		expect(row(reply, "alpha").freshness).toMatchObject({
			state: "fresh",
			as_of: NOW.toISOString(),
			stale_after_minutes: 2880,
			last_event_at: "2026-06-15T10:30:00.000Z",
		});
		expect(row(reply, "bravo").freshness).toMatchObject({
			state: "fresh",
			stale_after_minutes: 60,
			last_event_at: "2026-06-15T09:45:00.000Z",
		});
		expect(row(reply, "echo").freshness).toMatchObject({
			state: "stale",
			last_event_at: "2026-06-10T12:00:00.000Z",
		});
		expect(row(reply, "charlie").freshness).toMatchObject({
			state: "never",
			last_event_at: null,
		});
		expect(row(reply, "charlie").freshness.kinds.browser.state).toBe("never");
	});
});

describe("the totals", () => {
	it("add page views for the two windows and nothing else", async () => {
		const reply = await summary();
		expect(reply.json.totals).toEqual({ pageviews: 7, previous_pageviews: 2 });
	});

	it("follow the sites in the answer, so an archived site counts only when asked for", async () => {
		const reply = await summary("?include_archived=true");
		expect(reply.json.totals).toEqual({ pageviews: 8, previous_pageviews: 2 });
		const narrowed = await summary("?q=bravo");
		expect(narrowed.json.totals).toEqual({
			pageviews: 1,
			previous_pageviews: 0,
		});
	});

	// One person on two sites is two visitor ids in the sum, and nothing
	// follows a person from one site to another. So there is no visitor total
	// anywhere in the answer, whatever it is named.
	it("hold no visitor total across sites, under any name", async () => {
		for (const query of ["", "?include_archived=true", "?q=a"]) {
			const reply = await summary(query);
			const keys: string[] = [];
			const walk = (value: unknown, path: string) => {
				if (Array.isArray(value)) {
					for (const item of value) walk(item, path);
				} else if (typeof value === "object" && value !== null) {
					for (const [key, inner] of Object.entries(value)) {
						keys.push(`${path}/${key}`);
						walk(inner, `${path}/${key}`);
					}
				}
			};
			walk(reply.json, "");
			// A visitor count exists for one site only, under `sites[]`.
			const outside = keys.filter(
				(key) =>
					/visitor|people|unique/i.test(key) && !key.startsWith("/sites/"),
			);
			expect(outside).toEqual([]);
			expect(Object.keys(reply.json.totals)).toEqual([
				"pageviews",
				"previous_pageviews",
			]);
		}
	});
});

describe("which sites, in which order", () => {
	it("leaves archived sites out unless asked for", async () => {
		expect(slugs(await summary())).not.toContain("delta");
		const all = await summary("?include_archived=true");
		expect(slugs(all)).toContain("delta");
		expect(row(all, "delta").archived_at).not.toBeNull();
	});

	it("sorts by visitors, most first, with ties by name", async () => {
		expect(slugs(await summary("?sort=visitors"))).toEqual([
			"alpha",
			"bravo",
			"charlie",
			"echo",
		]);
		expect(slugs(await summary("?sort=visitors&direction=asc"))).toEqual([
			"charlie",
			"echo",
			"bravo",
			"alpha",
		]);
	});

	it("sorts by name, and by last event with a site that never had one last", async () => {
		expect(slugs(await summary("?sort=name&direction=desc"))).toEqual([
			"echo",
			"charlie",
			"bravo",
			"alpha",
		]);
		expect(slugs(await summary("?sort=last_event"))).toEqual([
			"alpha",
			"bravo",
			"echo",
			"charlie",
		]);
		// A site that never had an event is last in either direction.
		expect(slugs(await summary("?sort=last_event&direction=asc"))).toEqual([
			"echo",
			"bravo",
			"alpha",
			"charlie",
		]);
	});

	it("puts pinned sites first in every sort, then the sort", async () => {
		expect((await call("PUT", `/v1/sites/${echo.id}/pin`)).status).toBe(200);
		expect((await call("PUT", `/v1/sites/${charlie.id}/pin`)).status).toBe(200);
		try {
			expect(slugs(await summary("?sort=visitors"))).toEqual([
				"charlie",
				"echo",
				"alpha",
				"bravo",
			]);
			expect(slugs(await summary("?sort=name&direction=desc"))).toEqual([
				"echo",
				"charlie",
				"bravo",
				"alpha",
			]);
			expect(slugs(await summary("?sort=last_event"))).toEqual([
				"echo",
				"charlie",
				"alpha",
				"bravo",
			]);
			expect(row(await summary(), "echo").pinned).toBe(true);
		} finally {
			await call("DELETE", `/v1/sites/${echo.id}/pin`);
			await call("DELETE", `/v1/sites/${charlie.id}/pin`);
		}
		expect(row(await summary(), "echo").pinned).toBe(false);
	});

	it("searches a name or a host name, without regard to case, as plain text", async () => {
		expect(slugs(await summary("?q=BRAV"))).toEqual(["bravo"]);
		expect(slugs(await summary("?q=www.alpha"))).toEqual(["alpha"]);
		expect(slugs(await summary("?q=%25"))).toEqual([]);
		expect(slugs(await summary("?q=nothing-like-this"))).toEqual([]);
	});

	it("answers an empty list with zero totals", async () => {
		const reply = await summary("?q=nothing-like-this");
		expect(reply.status).toBe(200);
		expect(reply.json.sites).toEqual([]);
		expect(reply.json.totals).toEqual({ pageviews: 0, previous_pageviews: 0 });
	});

	it("refuses a sort or a direction that is not on the list, naming the field only", async () => {
		const bad = await summary("?sort=revenue_marker_9f2");
		expect(bad.status).toBe(400);
		expect(bad.json.error.code).toBe("validation_failed");
		expect(bad.text).not.toContain("revenue_marker_9f2");
		expect((await summary("?direction=sideways")).status).toBe(400);
	});
});

describe("the word summary", () => {
	it("is a route and never a site", async () => {
		const reply = await summary();
		expect(reply.json.sites).toBeInstanceOf(Array);
		expect(reply.json.id).toBeUndefined();
		// Nothing under the word reaches a site or a pin.
		for (const [method, path] of [
			["GET", "/v1/sites/summary/pin"],
			["PUT", "/v1/sites/summary/pin"],
			["DELETE", "/v1/sites/summary/pin"],
			["PATCH", "/v1/sites/summary"],
			["POST", "/v1/sites/summary"],
		] as const) {
			const r = await call(method, path);
			expect(r.status, `${method} ${path}`).toBeGreaterThanOrEqual(400);
			expect(r.status, `${method} ${path}`).toBeLessThan(500);
		}
	});

	it("is a slug that still works for a site, which is reached by its id", async () => {
		const made = await sites.create({
			slug: "summary",
			name: "Summary",
			hostnames: ["summary.test"],
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: { analytics_mode: "extended" as const },
		});
		const shown = await call("GET", `/v1/sites/${made.id}`);
		expect(shown.json.slug).toBe("summary");
		const listed = await summary("?q=summary.test");
		expect(listed.json.sites).toHaveLength(1);
		expect(listed.json.sites[0].id).toBe(made.id);
		await sites.update(made.id, { archived: true });
	});
});

describe("the store, given a set of sites", () => {
	it("answers only the sites it is given", async () => {
		const only = await store.siteActivity({ siteIds: [alpha.id], now: NOW });
		expect(only.activities.map((a) => a.siteId)).toEqual([alpha.id]);
		expect(only.activities[0]?.current.pageviews).toBe(6);
		const two = await store.siteActivity({
			siteIds: [bravo.id, echo.id],
			now: NOW,
		});
		expect(two.activities.map((a) => a.siteId).sort()).toEqual(
			[bravo.id, echo.id].sort(),
		);
		// Alpha's events are in no number of either site.
		const pageviews = two.activities.map((a) => a.current.pageviews);
		expect(pageviews.sort()).toEqual([0, 1]);
	});

	it("answers nothing for no sites", async () => {
		const none = await store.siteActivity({ siteIds: [], now: NOW });
		expect(none.activities).toEqual([]);
	});

	it("reads the same numbers whether it is given one site or all of them", async () => {
		const all = await store.siteActivity({
			siteIds: [alpha.id, bravo.id, charlie.id, delta.id, echo.id],
			now: NOW,
		});
		const one = await store.siteActivity({ siteIds: [bravo.id], now: NOW });
		expect(all.activities.find((a) => a.siteId === bravo.id)).toEqual(
			one.activities[0],
		);
	});
});

describe("the time limit and a full pool", () => {
	it("a full query pool refuses with busy and leaves the site routes alone", async () => {
		const held = await Promise.all(
			Array.from({ length: QUERY_POOL_SIZE }, () => queryPool.connect()),
		);
		try {
			const busy = await summary();
			expect(busy.status).toBe(503);
			expect(busy.json.error.code).toBe("busy");
			const listed = await call("GET", "/v1/sites");
			expect(listed.status).toBe(200);
		} finally {
			for (const client of held) client.release();
		}
		expect((await summary()).status).toBe(200);
	});

	it("a read that waits past the time limit is stopped and answers query_timeout", async () => {
		const pool = scratch().pool;
		const slowPool = createQueryPool(scratch().url);
		const slow = new PgEventStore(slowPool, { queryTimeoutMs: 300 });
		const { logger } = captureLogger();
		const served = await serveApp(
			createApp(
				testOptions({
					owners: owners(),
					dashboardOrigin: "http://127.0.0.1:9",
					store: slow,
					sites,
					logger,
					now: () => NOW,
				}),
			),
			logger,
		);
		// Another connection takes the events table and holds it, so the read
		// waits on the lock, and the wait counts against the time limit.
		const locker = new pg.Client({
			connectionString: pool.options.connectionString,
		});
		await locker.connect();
		await locker.query("begin");
		await locker.query("lock table events in access exclusive mode");
		const release = setTimeout(() => {
			locker.query("rollback").catch(() => {});
		}, 2_500);
		try {
			const started = Date.now();
			const res = await get(served.port, "/v1/sites/summary");
			expect(res.status, res.body.toString()).toBe(504);
			expect(JSON.parse(res.body.toString()).error.code).toBe("query_timeout");
			expect(Date.now() - started).toBeLessThan(2_000);
		} finally {
			clearTimeout(release);
			await locker.query("rollback").catch(() => {});
			await locker.end();
			await served.close();
			await slowPool.end();
		}
	});
});

describe("the pin", () => {
	it("sets and clears, and does the same twice", async () => {
		const first = await call("PUT", `/v1/sites/${bravo.id}/pin`);
		expect(first.status).toBe(200);
		expect(first.json).toEqual({ id: bravo.id, pinned: true });
		const second = await call("PUT", `/v1/sites/${bravo.id}/pin`);
		expect(second.json).toEqual({ id: bravo.id, pinned: true });
		const shown = await call("GET", `/v1/sites/${bravo.id}`);
		expect(shown.json.pinned).toBe(true);
		const listed = await call("GET", "/v1/sites");
		// biome-ignore lint/suspicious/noExplicitAny: a test reads whatever came back
		const inList = listed.json.sites.find((s: any) => s.id === bravo.id);
		expect(inList.pinned).toBe(true);
		const cleared = await call("DELETE", `/v1/sites/${bravo.id}/pin`);
		expect(cleared.json).toEqual({ id: bravo.id, pinned: false });
		const again = await call("DELETE", `/v1/sites/${bravo.id}/pin`);
		expect(again.status).toBe(200);
		expect(again.json).toEqual({ id: bravo.id, pinned: false });
		expect((await call("GET", `/v1/sites/${bravo.id}`)).json.pinned).toBe(
			false,
		);
	});

	it("answers 404 for a site that does not exist, and 400 for an id that is not one", async () => {
		const missing = "00000000-0000-4000-8000-000000000000";
		const put = await call("PUT", `/v1/sites/${missing}/pin`);
		expect(put.status).toBe(404);
		expect(put.json.error.code).toBe("not_found");
		expect((await call("DELETE", `/v1/sites/${missing}/pin`)).status).toBe(404);
		expect((await call("PUT", "/v1/sites/not-an-id/pin")).status).toBe(400);
	});

	it("is allowed on an archived site and does not change its updated time", async () => {
		const before = (await call("GET", `/v1/sites/${delta.id}`)).json;
		const put = await call("PUT", `/v1/sites/${delta.id}/pin`);
		expect(put.status).toBe(200);
		const after = (await call("GET", `/v1/sites/${delta.id}`)).json;
		expect(after.pinned).toBe(true);
		expect(after.updated_at).toBe(before.updated_at);
		await call("DELETE", `/v1/sites/${delta.id}/pin`);
	});

	it("is read only on the site: a create or a change that names it is refused", async () => {
		const create = JSON.stringify({
			name: "P",
			slug: "p-site",
			hostnames: ["p.test"],
			pinned: true,
		});
		const made = await get(port, "/v1/sites", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"content-length": String(Buffer.byteLength(create)),
			},
			body: create,
		});
		expect(made.status).toBe(400);
		const patch = JSON.stringify({ pinned: true });
		const changed = await get(port, `/v1/sites/${bravo.id}`, {
			method: "PATCH",
			headers: {
				"content-type": "application/json",
				"content-length": String(Buffer.byteLength(patch)),
			},
			body: patch,
		});
		expect(changed.status).toBe(400);
		expect((await call("GET", `/v1/sites/${bravo.id}`)).json.pinned).toBe(
			false,
		);
	});
});
