import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type pg from "pg";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { createApp } from "../app.js";
import { runMigrations } from "../db/migrate.js";
import { CHANNELS } from "../sources/channels.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgOwnerStore } from "../store/pg-owner-store.js";
import { PgRevenueStore } from "../store/pg-revenue-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import {
	captureLogger,
	get,
	ownerSession,
	serveApp,
	type TestSession,
	testOptions,
} from "../test-helpers.js";
import { useScratchDatabase } from "../testing/scratch.js";
import {
	HOSTILE_CLASSES,
	HOSTILE_FIELDS,
	type HostileField,
	hostileClassesOf,
	hostileUserId,
} from "./hostile.js";
import { siteLinks } from "./links.js";
import { isShowcase } from "./money.js";
import { planSites, WINDOW_DAYS } from "./plan.js";
import { scaleForTarget } from "./scale.js";
import {
	resetDemo,
	type SeedOptions,
	SeedRefusedError,
	seedDemo,
} from "./seed.js";

/**
 * Seeding and resetting on a real database (#19). Each test starts with no
 * sites and no events. The partitions stay, because that is how a second seed
 * after a reset finds them.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");
const END = new Date(Date.UTC(2026, 11, 6));
const DAY = 86_400_000;
/**
 * About 5,000 events, the smallest the command allows, for a test whose
 * statement does not depend on the size. The default dataset is about 31,000
 * events and takes about 4 s a seed alone, and several times that beside
 * other files on a busy machine (#218).
 */
const SMALL = scaleForTarget({ seed: "itest", endDate: END }, 5000);
/**
 * The limit of a test in this file, for each whole seed it makes (#218).
 * Every test here seeds or tries to, so the file sets it for all of them in
 * place of the suite's 30 seconds. Alone at a load average of 16 to 17 a
 * seed of the default dataset took about 4.3 s and a small one 1.4 to 1.8 s.
 * In full runs at a load average of 37 to 80 a default seed took up to about
 * 29 s, where four tests passed 30 s, and a small one took 30.6 s alone at
 * 156. The limit is about three times the worst seen. It is far above the
 * quiet time, because a limit is not a check of speed, and nothing in the
 * repository judges how long a seed takes (#280).
 */
const SEED_TEST_MS = 90_000;
vi.setConfig({ testTimeout: SEED_TEST_MS });

let store: PgEventStore;
let sites: PgSiteStore;
let revenue: PgRevenueStore;

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	store = new PgEventStore(scratch().pool);
	sites = new PgSiteStore(scratch().pool);
	revenue = new PgRevenueStore(scratch().pool);
});

beforeEach(async () => {
	const { pool } = scratch();
	await pool.query("delete from events");
	await pool.query("delete from sessions");
	await pool.query("delete from site_hostnames");
	await pool.query("delete from sites");
});

const options = (extra: Partial<SeedOptions> = {}): SeedOptions => ({
	sites,
	store,
	revenue,
	seed: "itest",
	endDate: END,
	scale: 1,
	force: false,
	...extra,
});

async function realSite(slug: string, hostname = `${slug}.real.test`) {
	return (
		await sites.create({
			slug,
			name: "Real",
			hostnames: [hostname],
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: { analytics_mode: "extended" },
		})
	).id;
}

async function oneRealEvent(
	siteId: string,
	at = new Date("2026-12-01T10:00:00Z"),
) {
	const sessionId = randomUUID();
	const visitorId = Buffer.alloc(16, 9);
	const ids = { sessionId, visitorId };
	await store.insertBatch([
		{
			siteId,
			type: "pageview",
			name: null,
			receivedAt: at,
			properties: {},
			hostname: "real.test",
			path: "/real",
			visitorId,
			sessionId,
			session: {
				id: sessionId,
				siteId,
				visitorId,
				startedAt: at,
				lastActivityAt: at,
				entryPage: "/real",
				exitPage: "/real",
				pageviews: 1,
				events: 1,
			},
		},
	]);
	return ids;
}

/** Every row the demo commands write, in an order that does not depend on ids the database makes. */
async function dump(pool: pg.Pool) {
	const rows = async (text: string) => (await pool.query(text)).rows;
	return {
		sites: await rows(
			"select id, slug, name, site_key, time_zone, base_currency, settings, archived_at, is_demo, created_at, updated_at from sites order by slug",
		),
		hostnames: await rows(
			"select hostname, site_id, position from site_hostnames order by hostname",
		),
		sessions: await rows("select * from sessions order by id"),
		// `events.id` is made by the database from a sequence, which a reset does
		// not rewind. It is the only column left out. Rows are in insertion order.
		events: await rows(
			"select site_id, received_at, type, name, properties, hostname, path, params, has_click_id, visitor_id, session_id, kind from events order by id",
		),
		// The revenue rows (#14), without the id the database makes, with the
		// checkout session and the attribution the store gave them (#227).
		revenue: await rows(
			"select site_id, provider, provider_object_id, type, payment_object_id, occurred_at, received_at, amount_minor, currency, settled_amount_minor, settled_currency, livemode, customer_ref, subscription_ref, product_ref, user_id, session_id, held_session_id, attribution_state, attribution_basis, attributed_at, first_channel, first_source, first_campaign, first_landing_page, first_session_id, last_channel, last_source, last_campaign, last_landing_page, last_session_id from revenue_events order by site_id, provider_object_id, type",
		),
		customers: await rows(
			"select * from customers order by site_id, customer_ref",
		),
		// The identified users (#78).
		links: await rows("select * from identity_links order by session_id"),
		shared: await rows(
			"select * from shared_visitors order by site_id, visitor_id",
		),
	};
}

const realRows = async (pool: pg.Pool, siteId: string) =>
	JSON.stringify([
		(await pool.query("select * from sites where id = $1", [siteId])).rows,
		(
			await pool.query(
				"select * from site_hostnames where site_id = $1 order by hostname",
				[siteId],
			)
		).rows,
		(
			await pool.query(
				"select * from sessions where site_id = $1 order by id",
				[siteId],
			)
		).rows,
		(
			await pool.query(
				"select * from events where site_id = $1 order by received_at, id",
				[siteId],
			)
		).rows,
		// Its money, its customers and its links (#227).
		...(await Promise.all(
			[
				"select * from revenue_events where site_id = $1 order by provider_object_id, type",
				"select * from customers where site_id = $1 order by customer_ref",
				"select * from identity_links where site_id = $1 order by session_id",
			].map(async (text) => (await pool.query(text, [siteId])).rows),
		)),
	]);

const count = async (text: string, values: unknown[] = []) =>
	Number((await scratch().pool.query(text, values)).rows[0].n);

/**
 * The batch of the determinism test (#218). At the small size the largest
 * site has about 1,100 events, so with the default batch of 2,000 every site
 * would fit in one batch, and what the seed does only from a site's second
 * batch on would go unchecked. At 200 the sites that hold identities take
 * several batches, as five sites do at the default size.
 */
const DETERMINISM_BATCH = 200;

describe("determinism", () => {
	it("writes the same rows for the same seed and end date, and other rows for another seed", async () => {
		const { pool } = scratch();
		const first = await seedDemo(
			options({ scale: SMALL, batchSize: DETERMINISM_BATCH }),
		);
		const one = await dump(pool);
		await resetDemo(store);
		expect(await count("select count(*) as n from sites")).toBe(0);
		const second = await seedDemo(
			options({ scale: SMALL, batchSize: DETERMINISM_BATCH }),
		);
		const two = await dump(pool);
		expect(second).toEqual({ ...first, partitionsMade: [] });
		expect(one.events.length).toBe(first.events);
		expect(one.sessions.length).toBe(first.sessions);
		expect(one.sites.length).toBeGreaterThanOrEqual(20);
		expect(one.revenue.length).toBe(first.revenueEvents);
		expect(one.revenue.length).toBeGreaterThan(20);
		expect(one.links.length).toBe(first.links);
		expect(one.links.length).toBeGreaterThan(20);
		expect(one.shared.length).toBe(1);
		for (const table of [
			"sites",
			"hostnames",
			"sessions",
			"events",
			"revenue",
			"customers",
			"links",
			"shared",
		] as const) {
			expect(
				JSON.stringify(two[table]) === JSON.stringify(one[table]),
				table,
			).toBe(true);
		}
		await resetDemo(store);
		await seedDemo(
			options({
				seed: "another-itest",
				scale: SMALL,
				batchSize: DETERMINISM_BATCH,
			}),
		);
		const three = await dump(pool);
		expect(JSON.stringify(three.sites)).not.toBe(JSON.stringify(one.sites));
		expect(JSON.stringify(three.sessions)).not.toBe(
			JSON.stringify(one.sessions),
		);
		const ids = new Set(one.sessions.map((s) => s.id));
		expect(three.sessions.some((s) => ids.has(s.id))).toBe(false);
		// Three seeds of the small dataset, each with its links (#78), one
		// identify at a time. They took 5.0 s alone at a load average of 22
		// and 9.0 s at 156, where three of the default one took 12.6 s alone
		// and 86.9 s in a full run (#218).
	});
});

describe("the default dataset in the database", () => {
	it("covers 90 days with at least twenty demo sites, one silent and one empty, all seven channels and no stray row", async () => {
		const summary = await seedDemo(options());
		const { pool } = scratch();
		expect(summary.sites).toBeGreaterThanOrEqual(20);
		expect(await count("select count(*) as n from sites where is_demo")).toBe(
			summary.sites,
		);
		expect(
			await count("select count(*) as n from sites where not is_demo"),
		).toBe(0);
		expect(
			await count(
				"select count(distinct (received_at at time zone 'UTC')::date) as n from events",
			),
		).toBe(WINDOW_DAYS);
		const range = (
			await pool.query(
				"select min(received_at) as a, max(received_at) as b from events",
			)
		).rows[0];
		expect(range.a.getTime()).toBeGreaterThanOrEqual(
			END.getTime() - WINDOW_DAYS * DAY,
		);
		expect(range.b.getTime()).toBeLessThan(END.getTime());
		const channels = (
			await pool.query("select distinct channel from sessions order by 1")
		).rows.map((r) => r.channel);
		expect(channels.sort()).toEqual([...CHANNELS].sort());
		expect(
			await count("select count(*) as n from sessions where channel is null"),
		).toBe(0);

		expect(
			await count(
				"select count(*) as n from sites where analytics_mode='extended' and is_demo",
			),
		).toBe(summary.sites);
		// A site with no event, and one with none in the last 14 days.
		const perSite = (
			await pool.query(
				"select s.slug, count(e.id)::int as events, max(e.received_at) as last from sites s left join events e on e.site_id = s.id group by s.slug",
			)
		).rows;
		expect(perSite.filter((r) => r.events === 0)).toHaveLength(1);
		const silent = perSite.filter(
			(r) => r.events > 0 && r.last.getTime() < END.getTime() - 14 * DAY,
		);
		expect(silent).toHaveLength(1);
		expect(summary.emptySites).toBe(1);
		expect(summary.silentSites).toBe(1);

		// Nothing sits in the default partition, and every month has its own.
		const check = await store.checkPartitions(END, 3);
		expect(check.defaultPartitionRows).toBe(0);
		expect(check.missingMonths).toEqual([]);
		expect(await count("select count(*) as n from events_default")).toBe(0);
		expect(summary.events).toBe(
			await count("select count(*) as n from events"),
		);
	});

	it("holds every hostile class in every one of the five fields", async () => {
		await seedDemo(options());
		const { pool } = scratch();
		const values: Record<HostileField, string[]> = {
			referrer_host: (
				await pool.query(
					"select distinct referrer_host as v from sessions where referrer_host is not null",
				)
			).rows.map((r) => r.v),
			path: (
				await pool.query(
					"select distinct path as v from events where path is not null",
				)
			).rows.map((r) => r.v),
			event_name: (
				await pool.query(
					"select distinct name as v from events where name is not null",
				)
			).rows.map((r) => r.v),
			property_value: (
				await pool.query(
					"select distinct p.value as v from events, jsonb_each_text(properties) p",
				)
			).rows.map((r) => r.v),
			utm_campaign: (
				await pool.query(
					"select distinct utm_campaign as v from sessions where utm_campaign is not null",
				)
			).rows.map((r) => r.v),
		};
		for (const field of HOSTILE_FIELDS) {
			const found = new Set(
				values[field].flatMap((v) => hostileClassesOf(field, v)),
			);
			expect([...found].sort(), field).toEqual([...HOSTILE_CLASSES].sort());
		}
		// What was stored is what was meant: the replacement character survived.
		expect(values.event_name.some((v) => v.includes("�"))).toBe(true);
	});

	it("has a funnel that falls, and actors with only server events", async () => {
		await seedDemo(options());
		const visit = await count("select count(*) as n from sessions");
		const pricing = await count(
			"select count(distinct session_id) as n from events where type = 'pageview' and path = '/pricing'",
		);
		const started = await count(
			"select count(distinct session_id) as n from events where name = 'signup_started'",
		);
		const completed = await count(
			"select count(distinct session_id) as n from events where name = 'signup_completed'",
		);
		expect(visit).toBeGreaterThan(pricing);
		expect(pricing).toBeGreaterThan(started);
		expect(started).toBeGreaterThan(completed);
		expect(completed).toBeGreaterThan(0);

		// Stored as server events (#73), with the actor in the user id and an
		// idempotency key of the site for each.
		const server = await count(
			"select count(*) as n from events where origin = 'server'",
		);
		expect(server).toBeGreaterThan(20);
		expect(
			await count(
				"select count(distinct kind) as n from events where origin='server'",
			),
		).toBe(4);
		expect(
			await count(
				'select count(*) as n from sites where settings->\'traffic_rules\' @> \'[{"server_marker":"demo-bot","action":"bot"}]\'',
			),
		).toBe(2);
		expect(
			await count(
				"select count(distinct user_id) as n from events where origin = 'server'",
			),
		).toBeGreaterThanOrEqual(3);
		expect(
			await count(
				"select count(*) as n from events where origin = 'server' and (type <> 'event' or user_id is null or hostname is not null or path is not null or visitor_id is not null or session_id is not null or properties ? 'actor')",
			),
		).toBe(0);
		expect(await count("select count(*) as n from server_event_keys")).toBe(
			server,
		);
		// No page view and no session carries one of their ids.
		expect(
			await count(
				"select count(*) as n from events where origin = 'browser' and (user_id is not null or properties ? 'actor')",
			),
		).toBe(0);
	});
});

describe("identified users (#78)", () => {
	it("links the sessions the generator chose through the store, with hostile ids and one shared visitor id", async () => {
		const summary = await seedDemo(options());
		const { pool } = scratch();
		const stored = (
			await pool.query(
				"select l.session_id, l.site_id, l.user_id, l.linked_at, l.proof, l.visitor_id = s.visitor_id as same_visitor from identity_links l join sessions s on s.id = l.session_id and s.site_id = l.site_id order by l.session_id",
			)
		).rows;
		expect(stored.length).toBe(summary.links);
		expect(summary.sharedVisitors).toBe(1);
		expect(stored.every((row) => row.proof === "backend")).toBe(true);
		expect(stored.every((row) => row.same_visitor === true)).toBe(true);
		// Exactly the links the generator makes for the seed, on two demo sites.
		const planned = planSites({ seed: "itest", endDate: END, scale: 1 });
		// A session keeps its first link, so a later identify on it links nothing.
		const expected = planned
			.flatMap((site) => {
				const seen = new Set<string>();
				return [
					...siteLinks(site, { seed: "itest", endDate: END, scale: 1 }),
				].flatMap((link) => {
					if (seen.has(link.sessionId)) return [];
					seen.add(link.sessionId);
					return [`${link.sessionId} ${site.id} ${link.userId}`];
				});
			})
			.sort();
		expect(
			stored.map((row) => `${row.session_id} ${row.site_id} ${row.user_id}`),
		).toEqual(expected);
		expect(new Set(stored.map((row) => row.site_id)).size).toBe(2);
		// Every hostile class is stored as a user id, as it was meant.
		const users = new Set(stored.map((row) => row.user_id as string));
		for (const cls of HOSTILE_CLASSES) {
			expect(users.has(hostileUserId(cls)), cls).toBe(true);
		}
		// One visitor id is marked as shared. The second user's identify came
		// on its linked session, which keeps its one link, and its later
		// session has no link, so it is a row of its own in the actors list.
		expect(
			(
				await pool.query(
					"select site_id, visitor_id from identity_links group by site_id, visitor_id having count(distinct user_id) > 1",
				)
			).rows,
		).toEqual([]);
		const shared = (await pool.query("select * from shared_visitors")).rows;
		expect(shared).toHaveLength(1);
		const ofShared = (
			await pool.query(
				"select exists (select 1 from identity_links l where l.session_id = s.id) as linked from sessions s where s.site_id = $1 and s.visitor_id = $2 order by s.started_at",
				[shared[0].site_id, shared[0].visitor_id],
			)
		).rows.map((row) => row.linked);
		expect(ofShared).toEqual([true, false]);
		// The browser events carry no user id. Only the link names the user.
		expect(
			await count(
				"select count(*) as n from events where origin = 'browser' and user_id is not null",
			),
		).toBe(0);
	});

	it("writes no link into a site that is not a demo site, even with --force", async () => {
		const slug = (
			planSites({ seed: "itest", endDate: END, scale: 1 }).find(
				(site) => site.identities?.shared,
			) as { slug: string }
		).slug;
		const id = await realSite(slug);
		const summary = await seedDemo(options({ force: true, scale: SMALL }));
		expect(summary.writtenIntoExisting).toBe(1);
		expect(summary.sharedVisitors).toBe(0);
		expect(
			await count(
				"select count(*) as n from identity_links where site_id = $1",
				[id],
			),
		).toBe(0);
		expect(
			await count(
				"select count(*) as n from shared_visitors where site_id = $1",
				[id],
			),
		).toBe(0);
		expect(summary.links).toBe(
			await count("select count(*) as n from identity_links"),
		);
		expect(summary.links).toBeGreaterThan(0);
		// Nor any money, which there names its links and sessions (#227).
		for (const table of ["revenue_events", "customers"]) {
			expect(
				await count(`select count(*) as n from ${table} where site_id = $1`, [
					id,
				]),
				table,
			).toBe(0);
		}
		expect(summary.revenueEvents).toBe(
			await count("select count(*) as n from revenue_events"),
		);
		expect(summary.revenueEvents).toBeGreaterThan(0);
	});
});

describe("revenue (#14)", () => {
	it("writes purchases, renewals and one refund into the demo sites, live apart from test", async () => {
		const summary = await seedDemo(options({ scale: SMALL }));
		const of = (type: string) =>
			count("select count(*) as n from revenue_events where type = $1", [type]);
		expect(await of("payment")).toBeGreaterThan(10);
		expect(await of("renewal")).toBeGreaterThan(10);
		expect(await of("refund")).toBe(1);
		expect(summary.revenueEvents).toBe(
			await count("select count(*) as n from revenue_events"),
		);
		expect(
			await count(
				"select count(*) as n from revenue_events r join sites s on s.id = r.site_id where not s.is_demo",
			),
		).toBe(0);
		// The refund's payment is stored, so a read does not flag it.
		const site = (
			await scratch().pool.query(
				"select site_id from revenue_events where type = 'refund'",
			)
		).rows[0].site_id as string;
		const live = await revenue.list(site);
		const refund = live.find((row) => row.type === "refund");
		expect(refund?.paymentKnown).toBe(true);
		expect(live.every((row) => row.livemode)).toBe(true);
		expect(await revenue.list(site, { livemode: false })).toHaveLength(1);
		expect(
			await count(
				"select count(*) as n from customers where provider = 'demo'",
			),
		).toBeGreaterThan(10);
	});

	it("leaves the events, sessions and sites unchanged except for live payment protection (#113)", async () => {
		// The money hook draws from a fork of its own.
		const summary = await seedDemo(options({ revenue: undefined }));
		const without = await dump(scratch().pool);
		await resetDemo(store);
		const withRevenue = await seedDemo(options());
		const after = await dump(scratch().pool);
		expect(summary.revenueEvents).toBe(0);
		expect(withRevenue.revenueEvents).toBeGreaterThan(0);
		// Only live payments and renewals protect checkout and attributed
		// sessions (#113). Keep prior protection from identity links, and
		// compare every column of every row, including the protection flag.
		const paid = new Set<string>();
		for (const r of after.revenue) {
			if (!r.livemode || (r.type !== "payment" && r.type !== "renewal"))
				continue;
			for (const id of [r.session_id, r.first_session_id, r.last_session_id]) {
				if (id !== null) paid.add(`${r.site_id}/${id}`);
			}
		}
		let newlyProtected = 0;
		const expectedSessions = without.sessions.map((session) => {
			if (
				!paid.has(`${session.site_id}/${session.id}`) ||
				session.bot_protected
			)
				return session;
			newlyProtected++;
			return { ...session, bot_protected: true };
		});
		expect(newlyProtected).toBeGreaterThan(0);
		const expected = { ...without, sessions: expectedSessions };
		// The money adds no link and marks no visitor id as shared (#227). It
		// only names users and sessions the seed makes without it.
		for (const table of [
			"sites",
			"hostnames",
			"sessions",
			"events",
			"links",
			"shared",
		] as const) {
			expect(
				JSON.stringify(after[table]) === JSON.stringify(expected[table]),
				table,
			).toBe(true);
		}
		// Two whole seeds of the default dataset, which is the point of the
		// test, so twice SEED_TEST_MS. They took 94.9 s alone at a load average
		// of 156 (#247, #218).
	}, 180_000);
});

describe("attributed demo money (#227)", () => {
	let port = 0;
	let close: () => Promise<void> = async () => {};
	let session: TestSession | undefined;
	beforeAll(async () => {
		const owners = new PgOwnerStore(scratch().pool);
		session = await ownerSession(owners);
		const { logger } = captureLogger();
		const served = await serveApp(
			createApp(
				testOptions({
					owners,
					dashboardOrigin: "http://127.0.0.1:9",
					store,
					sites,
					logger,
					now: () => END,
				}),
			),
			logger,
		);
		port = served.port;
		close = served.close;
	});
	afterAll(async () => {
		await close();
	});

	// biome-ignore lint/suspicious/noExplicitAny: a test reads whatever came back
	async function post(path: string, body: unknown): Promise<any> {
		const payload = JSON.stringify(body);
		const res = await get(port, path, {
			method: "POST",
			headers: {
				...session?.headers,
				"content-type": "application/json",
				"content-length": String(Buffer.byteLength(payload)),
			},
			body: payload,
		});
		expect(res.status, res.body.toString()).toBe(200);
		return JSON.parse(res.body.toString());
	}

	it("resolves through the store's own rules to every state, by user and by session, and the routes reconcile", async () => {
		const summary = await seedDemo(options());
		const { pool } = scratch();
		const live = (
			await pool.query(
				"select r.*, s.is_demo from revenue_events r join sites s on s.id = r.site_id where r.livemode",
			)
		).rows;
		const where = (pick: (row: (typeof live)[number]) => boolean) =>
			live.filter(pick);
		const attributed = (basis: string) =>
			where(
				(r) =>
					r.attribution_state === "attributed" && r.attribution_basis === basis,
			);
		// Live money on several channels, resolved through a user's linked
		// sessions and through a checkout session alone.
		expect(attributed("user").length).toBeGreaterThanOrEqual(3);
		expect(attributed("session").length).toBeGreaterThanOrEqual(5);
		expect(
			new Set(
				where((r) => r.attribution_state === "attributed").map(
					(r) => r.first_channel,
				),
			).size,
		).toBeGreaterThanOrEqual(3);
		// Every checkout session counted, and no payment by session names a user.
		for (const row of attributed("session")) {
			expect(row.user_id).toBeNull();
			expect(row.session_id).not.toBeNull();
			expect(row.first_session_id).toBe(row.session_id);
		}
		// Renewals inherit from their customer, and a refund and both halves of
		// a dispute that was won copy their payment.
		expect(
			where(
				(r) =>
					r.type === "renewal" &&
					r.attribution_state === "attributed" &&
					r.attribution_basis === "customer",
			).length,
		).toBeGreaterThan(3);
		for (const type of ["refund", "dispute", "dispute_reversed"]) {
			const rows = where((r) => r.type === type);
			expect(rows, type).toHaveLength(1);
			expect(rows[0].attribution_state, type).toBe("attributed");
			expect(rows[0].attribution_basis, type).toBe("payment");
		}
		// Money in each of the three unexplained states.
		for (const state of ["before_install", "no_web_session", "unattributed"]) {
			expect(
				where((r) => r.attribution_state === state).length,
				state,
			).toBeGreaterThan(0);
		}
		// The summary counts what the store answered.
		expect(summary.revenueStates).toEqual({
			attributed: await count(
				"select count(*) as n from revenue_events where attribution_state = 'attributed'",
			),
			before_install: await count(
				"select count(*) as n from revenue_events where attribution_state = 'before_install'",
			),
			no_web_session: await count(
				"select count(*) as n from revenue_events where attribution_state = 'no_web_session'",
			),
			unattributed: await count(
				"select count(*) as n from revenue_events where attribution_state = 'unattributed'",
			),
		});

		// The product's late resolution, run again now over every demo site
		// with nothing written, would change no row.
		for (const site of await sites.list({
			sort: "created_at",
			direction: "asc",
			includeArchived: true,
			limit: 100,
		})) {
			const again = await revenue.recompute({
				siteId: site.id,
				apply: false,
				lookbackDays: site.settings.attribution_lookback_days,
				at: END,
				deadlineMs: 6_000,
			});
			expect(again.changed, site.slug).toBe(0);
		}

		// The busiest site holds every state. Its breakdown, paged two rows at a
		// time, and the three unexplained rows add up to its totals.
		const showcase = planSites({ seed: "itest", endDate: END, scale: 1 }).find(
			isShowcase,
		) as { id: string };
		const range = {
			from: new Date(END.getTime() - (WINDOW_DAYS + 1) * DAY)
				.toISOString()
				.slice(0, 10),
			to: END.toISOString().slice(0, 10),
		};
		const totals = await post(`/v1/sites/${showcase.id}/query/revenue/totals`, {
			range,
		});
		expect(totals.currencies.length).toBe(2);
		const rows: {
			purchases: number;
			new_customers: number;
			currencies: Record<string, number | string>[];
		}[] = [];
		let unexplained: typeof rows = [];
		for (let offset = 0; ; offset += 2) {
			const page = await post(
				`/v1/sites/${showcase.id}/query/revenue/breakdown`,
				{ range, dimension: "channel", limit: 2, offset },
			);
			rows.push(...page.rows);
			unexplained = page.unexplained;
			if (!page.has_more) break;
		}
		expect(rows.length).toBeGreaterThanOrEqual(2);
		const all = [...rows, ...unexplained];
		expect(all.reduce((n, row) => n + row.purchases, 0)).toBe(totals.purchases);
		expect(all.reduce((n, row) => n + row.new_customers, 0)).toBe(
			totals.new_customers,
		);
		for (const entry of totals.currencies) {
			for (const field of [
				"gross_revenue",
				"refunds",
				"refunds_reversed",
				"disputes",
				"disputes_won",
				"net_revenue",
			]) {
				const sum = all.reduce(
					(n, row) =>
						n +
						Number(
							row.currencies.find((c) => c.currency === entry.currency)?.[
								field
							] ?? 0,
						),
					0,
				);
				expect(sum, `${entry.currency} ${field}`).toBe(entry[field]);
			}
		}
		for (const state of unexplained) {
			expect(state.purchases, JSON.stringify(state)).toBeGreaterThan(0);
		}
	});
});

describe("partitions", () => {
	it("makes the partitions of past months, and a second seed after a reset finds them made", async () => {
		const early = new Date(Date.UTC(2025, 2, 15));
		// The smallest dataset the command allows. The months it covers do not
		// depend on the size (#247).
		const scale = scaleForTarget({ seed: "itest", endDate: early }, 5000);
		const first = await seedDemo(options({ endDate: early, scale }));
		// 90 days before 2025-03-15 is 2024-12-15.
		expect(first.partitionsMade).toEqual([
			"2024-12",
			"2025-01",
			"2025-02",
			"2025-03",
		]);
		const check = await store.checkPartitions(early, 0);
		expect(check).toEqual({ missingMonths: [], defaultPartitionRows: 0 });
		expect(await count("select count(*) as n from events_default")).toBe(0);
		await resetDemo(store);
		const second = await seedDemo(options({ endDate: early, scale }));
		expect(second.partitionsMade).toEqual([]);
		expect(second.events).toBe(first.events);
		expect(await count("select count(*) as n from events_default")).toBe(0);
	});

	it("refuses before it creates anything when the default partition holds rows of a month it needs", async () => {
		const id = await realSite("stray-owner");
		await oneRealEvent(id, new Date("2024-10-20T10:00:00Z"));
		expect(await count("select count(*) as n from events_default")).toBe(1);
		await expect(
			seedDemo(options({ endDate: new Date(Date.UTC(2024, 11, 1)) })),
		).rejects.toThrow(/default partition/);
		expect(await count("select count(*) as n from sites where is_demo")).toBe(
			0,
		);
	});
});

describe("the refusal to seed over real data", () => {
	const firstSlug = () =>
		(
			planSites({ seed: "itest", endDate: END, scale: 1 })[0] as {
				slug: string;
			}
		).slug;

	it("refuses a site that is not a demo site and holds events, and writes nothing", async () => {
		const id = await realSite(firstSlug());
		await oneRealEvent(id);
		const before = await realRows(scratch().pool, id);
		const error = await seedDemo(options()).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(SeedRefusedError);
		expect((error as SeedRefusedError).reasons.join(" ")).toContain(
			firstSlug(),
		);
		expect(String((error as Error).message)).toMatch(/--force/);
		expect(await count("select count(*) as n from sites where is_demo")).toBe(
			0,
		);
		expect(await count("select count(*) as n from sites")).toBe(1);
		expect(await count("select count(*) as n from events")).toBe(1);
		expect(await realRows(scratch().pool, id)).toBe(before);
	});

	it("refuses a slug that a site which is not a demo site holds, even with no events", async () => {
		await realSite(firstSlug());
		await expect(seedDemo(options())).rejects.toBeInstanceOf(SeedRefusedError);
		expect(await count("select count(*) as n from sites where is_demo")).toBe(
			0,
		);
	});

	it("refuses a host name that another site holds, and --force does not change that", async () => {
		const wanted = (
			planSites({ seed: "itest", endDate: END, scale: 1 })[3] as {
				hostnames: string[];
			}
		).hostnames[0] as string;
		await realSite("unrelated-real-site", wanted);
		for (const force of [false, true]) {
			const error = await seedDemo(options({ force })).catch((e: unknown) => e);
			expect(error).toBeInstanceOf(SeedRefusedError);
			expect((error as SeedRefusedError).reasons.join(" ")).toContain(wanted);
			expect((error as SeedRefusedError).reasons.join(" ")).not.toContain(
				"unrelated-real-site",
			);
		}
		expect(await count("select count(*) as n from sites where is_demo")).toBe(
			0,
		);
		expect(await count("select count(*) as n from events")).toBe(0);
	});

	it("refuses to seed again over demo sites that are still there, and says to reset", async () => {
		await seedDemo(options({ scale: SMALL }));
		const events = await count("select count(*) as n from events");
		const error = await seedDemo(options({ scale: SMALL })).catch(
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(SeedRefusedError);
		expect(String((error as Error).message)).toMatch(/reset/);
		expect(await count("select count(*) as n from events")).toBe(events);
	});

	it("refuses a Privacy slug even under --force #405", async () => {
		await sites.create({
			slug: firstSlug(),
			name: "Fresh",
			hostnames: ["fresh.example"],
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: {},
		});
		await expect(
			seedDemo(options({ force: true, scale: SMALL })),
		).rejects.toThrow(/Privacy/);
		expect(await count("select count(*) as n from sites")).toBe(1);
		expect(await count("select count(*) as n from events")).toBe(0);
	});

	it("writes into the site that holds the slug when --force is given, and marks nothing as demo", async () => {
		const id = await realSite(firstSlug());
		await oneRealEvent(id);
		const summary = await seedDemo(options({ force: true, scale: SMALL }));
		expect(summary.writtenIntoExisting).toBe(1);
		expect(await count("select count(*) as n from sites where is_demo")).toBe(
			summary.sites - 1,
		);
		expect((await sites.findBySlug(firstSlug()))?.isDemo).toBe(false);
		expect(
			await count("select count(*) as n from events where site_id = $1", [id]),
		).toBeGreaterThan(1);
		// A reset leaves what was written into a site that is not a demo site.
		const kept = await count(
			"select count(*) as n from events where site_id = $1",
			[id],
		);
		// No demo money is written into a site that is not a demo site (#14).
		expect(
			await count(
				"select count(*) as n from revenue_events where site_id = $1",
				[id],
			),
		).toBe(0);
		await resetDemo(store);
		expect(
			await count("select count(*) as n from events where site_id = $1", [id]),
		).toBe(kept);
	});
});

describe("reset", () => {
	it("removes the demo rows and says how many, and a real site is byte for byte the same", async () => {
		const id = await realSite("my-real-site");
		const real = await oneRealEvent(id);
		await oneRealEvent(id, new Date("2026-12-02T10:00:00Z"));
		// The site's own money, its customer and a link, which the demo
		// commands never touch (#227).
		const paidAt = new Date("2026-12-01T10:05:00Z");
		await store.linkSession({
			siteId: id,
			sessionId: real.sessionId,
			visitorId: real.visitorId,
			userId: "real-user",
			proof: "backend",
			at: paidAt,
		});
		await revenue.record({
			siteId: id,
			provider: "demo",
			providerObjectId: "in_real_1",
			type: "payment",
			paymentObjectId: null,
			occurredAt: paidAt,
			receivedAt: paidAt,
			amountMinor: 4900,
			currency: "USD",
			settledAmountMinor: null,
			settledCurrency: null,
			livemode: true,
			customerRef: "cus_real_1",
			subscriptionRef: null,
			productRef: null,
			userId: "real-user",
		});
		const before = await realRows(scratch().pool, id);
		expect(before).toContain("in_real_1");
		expect(before).toContain("cus_real_1");
		expect(before).toContain("real-user");
		const summary = await seedDemo(options({ scale: SMALL }));
		expect(await realRows(scratch().pool, id)).toBe(before);
		const removed = await resetDemo(store);
		expect(removed).toMatchObject({
			sites: summary.sites,
			sessions: summary.sessions,
			events: summary.events,
			revenueEvents: summary.revenueEvents,
		});
		// Only the real site's money, customer and link are left.
		const demoLeft = async (table: string) =>
			count(
				`select count(*) as n from ${table} t where not exists (select 1 from sites s where s.id = t.site_id and not s.is_demo)`,
			);
		for (const table of [
			"revenue_events",
			"customers",
			"identity_links",
			"shared_visitors",
		]) {
			expect(await demoLeft(table), table).toBe(0);
		}
		expect(await count("select count(*) as n from revenue_events")).toBe(1);
		expect(await count("select count(*) as n from customers")).toBe(1);
		// The links go with their sessions, and the shared mark with its site.
		expect(await count("select count(*) as n from identity_links")).toBe(1);
		expect(await count("select count(*) as n from shared_visitors")).toBe(0);
		expect(removed.hostnames).toBeGreaterThanOrEqual(summary.sites * 2);
		expect(await realRows(scratch().pool, id)).toBe(before);
		expect(await count("select count(*) as n from sites")).toBe(1);
		expect(await count("select count(*) as n from events")).toBe(2);
		expect(await count("select count(*) as n from sessions")).toBe(2);
		expect(await resetDemo(store)).toEqual({
			sites: 0,
			hostnames: 0,
			sessions: 0,
			events: 0,
			revenueEvents: 0,
		});
	});
});

describe("the scale", () => {
	it("makes the chosen number of events within three percent", async () => {
		const target = 9000;
		const scale = scaleForTarget({ seed: "itest", endDate: END }, target);
		const summary = await seedDemo(options({ scale }));
		expect(Math.abs(summary.events - target) / target).toBeLessThan(0.03);
		expect(await count("select count(*) as n from events")).toBe(
			summary.events,
		);
	});

	it("writes in batches of a bounded size", async () => {
		const sizes: number[] = [];
		const spy = Object.create(store) as PgEventStore;
		spy.insertBatch = async (batch) => {
			sizes.push(batch.length);
			return await store.insertBatch(batch);
		};
		// Server events (#73) take the store's server path, in the same rounds.
		const serverSizes: number[] = [];
		spy.insertServerEvents = async (batch, now) => {
			serverSizes.push(batch.length);
			return await store.insertServerEvents(batch, now);
		};
		const summary = await seedDemo(
			options({ store: spy, batchSize: 40, scale: SMALL }),
		);
		expect(sizes.length).toBeGreaterThan(50);
		expect(Math.max(...sizes)).toBeLessThanOrEqual(40 + 80);
		expect(serverSizes.length).toBeGreaterThan(0);
		expect([...sizes, ...serverSizes].reduce((a, b) => a + b, 0)).toBe(
			summary.events,
		);
	});
});
