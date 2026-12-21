import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
	CHECKOUT_METADATA_KEYS,
	decodeCheckoutRef,
	encodeCheckoutRef,
} from "@folkstats/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { runMigrations } from "./db/migrate.js";
import { PgEventStore } from "./store/pg-event-store.js";
import { PgKeyStore } from "./store/pg-key-store.js";
import { PgOwnerStore } from "./store/pg-owner-store.js";
import { PgRevenueStore } from "./store/pg-revenue-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import type { Site } from "./store/site-store.js";
import {
	requestFromPeer,
	testKey,
	testOptions,
	type WriteThroughSink,
	writeThrough,
} from "./test-helpers.js";
import { useScratchDatabase } from "./testing/scratch.js";
import { createVisitorResolver } from "./visitors.js";

/**
 * The ids of a page (#54) on a real database. `GET /api/event` answers the
 * ids the next event of the same browser gets, and those ids, carried
 * through checkout as one ref and posted back with the money, attribute the
 * payment and its renewals to the session the purchase was made in (#18).
 *
 * Here the money is posted to `POST /v1/revenue`. For the same path from
 * a page through fake Stripe to stored money see checkout-recipes.itest.ts.
 *
 * The clock. Ingest and the ids route follow the real clock, as the
 * identify route does, because a session is made with the time the server
 * received its event, so this file gives the app no clock of its own. Every
 * time a test chooses is read after the session it names started, and no
 * result depends on the date. A session that crosses midnight UTC goes on
 * under yesterday's visitor id, which the route answers.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../db/migrations");

let app: ReturnType<typeof createApp>;
let sink: WriteThroughSink;
let revenueHeaders: Record<string, string>;
let a: Site;
let b: Site;

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	const sites = new PgSiteStore(scratch().pool);
	const base = {
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: { analytics_mode: "extended" as const },
	};
	a = await sites.create({
		...base,
		slug: "a",
		name: "A",
		hostnames: ["shop.test"],
	});
	b = await sites.create({
		...base,
		slug: "b",
		name: "B",
		hostnames: ["other.test"],
	});
	const keys = new PgKeyStore(scratch().pool);
	revenueHeaders = (await testKey(keys, { scopes: ["revenue"] })).headers;
	const store = new PgEventStore(scratch().pool);
	sink = writeThrough(store);
	app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			owners: new PgOwnerStore(scratch().pool),
			keys,
			sites,
			store,
			sink,
			visitors: createVisitorResolver({ store }),
			revenue: new PgRevenueStore(scratch().pool),
		}),
	);
});
afterAll(async () => {
	await sink.settled();
});

/** One browser, a peer address and a user agent of its own. */
function browser(n: number) {
	const peer = `203.0.113.${n}`;
	const agent = `Mozilla/5.0 (ids itest browser ${n}; ${randomUUID()})`;
	const send = async (body: Record<string, unknown>) => {
		const res = await requestFromPeer(app, peer, "/api/event", {
			method: "POST",
			headers: { "content-type": "text/plain", "user-agent": agent },
			body: JSON.stringify(body),
		});
		expect(res.status).toBe(202);
	};
	return {
		pageview: (site: Site, path: string, referrer?: string) =>
			send({
				site: site.siteKey,
				type: "pageview",
				url: `https://${site.hostnames[0]}${path}`,
				...(referrer === undefined ? {} : { referrer }),
			}),
		track: (site: Site, name: string, path: string) =>
			send({
				site: site.siteKey,
				type: "event",
				name,
				url: `https://${site.hostnames[0]}${path}`,
			}),
		ids: async (site: Site) => {
			const res = await requestFromPeer(
				app,
				peer,
				`/api/event?site=${encodeURIComponent(site.siteKey)}`,
				{
					method: "GET",
					headers: {
						"user-agent": agent,
						origin: `https://${site.hostnames[0]}`,
					},
				},
			);
			expect(res.status).toBe(200);
			expect(res.headers.get("cache-control")).toBe("private, no-store");
			return ((await res.json()) as { ids: Ids | null }).ids;
		},
	};
}

interface Ids {
	visitor_id: string;
	session_id: string;
}

/** The ids the stored event on `path` carries. */
async function storedIds(site: Site, path: string): Promise<Ids> {
	await sink.settled();
	const { rows } = await scratch().pool.query<Ids>(
		`select encode(visitor_id, 'hex') as visitor_id, session_id::text as session_id
		from events where site_id = $1 and path = $2`,
		[site.id, path],
	);
	expect(rows).toHaveLength(1);
	return rows[0] as Ids;
}

async function postRevenue(body: Record<string, unknown>) {
	const res = await requestFromPeer(app, "127.0.0.1", "/v1/revenue", {
		method: "POST",
		headers: { "content-type": "application/json", ...revenueHeaders },
		body: JSON.stringify(body),
	});
	return { status: res.status, body: (await res.json()) as unknown };
}

async function attributionOf(objectId: string) {
	const { rows } = await scratch().pool.query(
		`select attribution_state as state, attribution_basis as basis,
			first_session_id::text as first, first_channel as channel
		from revenue_events where provider_object_id = $1`,
		[objectId],
	);
	return rows[0];
}

describe("the ids of a page", () => {
	it("are the ids the next event of the same browser gets, and nothing before the first page view", async () => {
		const one = browser(11);
		expect(await one.ids(a)).toBeNull();
		await one.pageview(a, "/pricing");
		await sink.settled();
		const ids = await one.ids(a);
		expect(ids).not.toBeNull();
		await one.track(a, "checkout_started", "/checkout");
		expect(await storedIds(a, "/checkout")).toEqual(ids);
		expect(await storedIds(a, "/pricing")).toEqual(ids);
		// Asked again, the same.
		expect(await one.ids(a)).toEqual(ids);
	});

	it("differ for another user agent at another address and for another site, because they are the open session of one address and user agent on one site", async () => {
		const one = browser(21);
		const two = browser(22);
		await one.pageview(a, "/one");
		await two.pageview(a, "/two");
		await one.pageview(b, "/one-on-b");
		await sink.settled();
		const oneOnA = await one.ids(a);
		const twoOnA = await two.ids(a);
		const oneOnB = await one.ids(b);
		expect(oneOnA).toEqual(await storedIds(a, "/one"));
		expect(twoOnA).toEqual(await storedIds(a, "/two"));
		expect(oneOnB).toEqual(await storedIds(b, "/one-on-b"));
		expect(twoOnA?.visitor_id).not.toBe(oneOnA?.visitor_id);
		expect(twoOnA?.session_id).not.toBe(oneOnA?.session_id);
		expect(oneOnB?.visitor_id).not.toBe(oneOnA?.visitor_id);
		expect(oneOnB?.session_id).not.toBe(oneOnA?.session_id);
	});

	it("carried as one ref through a Payment Link, attribute the payment to the session the purchase was made in", async () => {
		const buyer = browser(31);
		await buyer.pageview(a, "/landing", "https://news.ycombinator.com/item");
		await sink.settled();
		const ids = (await buyer.ids(a)) as Ids;
		// The page puts the ref on the link as `client_reference_id`, and the
		// adapter of #36 reads it back from `checkout.session.completed`.
		const ref = encodeCheckoutRef(ids) as string;
		expect(ref).toMatch(/^[A-Za-z0-9_-]{1,200}$/);
		const back = decodeCheckoutRef(ref);
		expect(back).toEqual(ids);
		const objectId = `cs_${randomUUID().replaceAll("-", "")}`;
		const res = await postRevenue({
			site: a.siteKey,
			provider: "stripe",
			provider_object_id: objectId,
			type: "payment",
			occurred_at: new Date().toISOString(),
			amount_minor: 2900,
			currency: "USD",
			livemode: true,
			...back,
		});
		expect(res.status).toBe(200);
		expect(await attributionOf(objectId)).toEqual({
			state: "attributed",
			basis: "session",
			first: ids.session_id,
			channel: expect.any(String),
		});
	});

	it("carried in a subscription's metadata, attribute the first invoice, and the renewal inherits it through the customer", async () => {
		const buyer = browser(41);
		await buyer.pageview(a, "/plans", "https://www.google.com/");
		await sink.settled();
		const ids = (await buyer.ids(a)) as Ids;
		// What `subscription_data.metadata` holds, and what the first invoice
		// carries as `parent.subscription_details.metadata`.
		const metadata = {
			[CHECKOUT_METADATA_KEYS.visitor]: ids.visitor_id,
			[CHECKOUT_METADATA_KEYS.session]: ids.session_id,
		};
		const customer = `cus_${randomUUID().replaceAll("-", "").slice(0, 14)}`;
		const first = `in_${randomUUID().replaceAll("-", "")}`;
		// The money moves after the session started, as a checkout does.
		const now = Date.now();
		expect(
			(
				await postRevenue({
					site: a.siteKey,
					provider: "stripe",
					provider_object_id: first,
					type: "payment",
					occurred_at: new Date(now).toISOString(),
					amount_minor: 1500,
					currency: "USD",
					livemode: true,
					customer_ref: customer,
					visitor_id: metadata.mm_visitor_id,
					session_id: metadata.mm_session_id,
				})
			).status,
		).toBe(200);
		const renewal = `in_${randomUUID().replaceAll("-", "")}`;
		expect(
			(
				await postRevenue({
					site: a.siteKey,
					provider: "stripe",
					provider_object_id: renewal,
					type: "renewal",
					occurred_at: new Date(now + 1000).toISOString(),
					amount_minor: 1500,
					currency: "USD",
					livemode: true,
					customer_ref: customer,
				})
			).status,
		).toBe(200);
		expect(await attributionOf(first)).toMatchObject({
			state: "attributed",
			basis: "session",
			first: ids.session_id,
		});
		expect(await attributionOf(renewal)).toMatchObject({
			state: "attributed",
			basis: "customer",
			first: ids.session_id,
		});
	});

	it("taken from one browser and posted with another's visitor id, attribute nothing", async () => {
		const one = browser(51);
		const two = browser(52);
		await one.pageview(a, "/x");
		await two.pageview(a, "/y");
		await sink.settled();
		const oneIds = (await one.ids(a)) as Ids;
		const twoIds = (await two.ids(a)) as Ids;
		const objectId = `cs_${randomUUID().replaceAll("-", "")}`;
		await postRevenue({
			site: a.siteKey,
			provider: "stripe",
			provider_object_id: objectId,
			type: "payment",
			occurred_at: new Date().toISOString(),
			amount_minor: 900,
			currency: "USD",
			livemode: true,
			visitor_id: twoIds.visitor_id,
			session_id: oneIds.session_id,
		});
		expect(await attributionOf(objectId)).toMatchObject({
			state: "unattributed",
			basis: null,
		});
	});
});
