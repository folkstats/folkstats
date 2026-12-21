import { randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "./app.js";
import { runMigrations } from "./db/migrate.js";
import { createEventBuffer, type EventBuffer } from "./event-buffer.js";
import { maintenanceJobs } from "./jobs/schedules.js";
import { PgEventStore } from "./store/pg-event-store.js";
import { PgKeyStore } from "./store/pg-key-store.js";
import { actorHasher } from "./store/pg-objections.js";
import { PgOwnerStore } from "./store/pg-owner-store.js";
import { PgRevenueStore } from "./store/pg-revenue-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import { PgStripeLinkStore } from "./store/pg-stripe-link-store.js";
import type { Site } from "./store/site-store.js";
import {
	captureLogger,
	ownerSession,
	requestFromPeer,
	type TestSession,
	testKey,
	testOptions,
} from "./test-helpers.js";
import { useScratchDatabase } from "./testing/scratch.js";
import { createVisitorResolver } from "./visitors.js";

const scratch = useScratchDatabase();
let revenue: PgRevenueStore, stripeLinks: PgStripeLinkStore;
let app: ReturnType<typeof createApp>,
	store: PgEventStore,
	sites: PgSiteStore,
	keys: PgKeyStore,
	owner: TestSession,
	buffer: EventBuffer;
const drops: string[] = [];
beforeAll(async () => {
	const { pool } = scratch();
	await runMigrations({
		pool,
		directory: resolve(import.meta.dirname, "../../../db/migrations"),
	});
	store = new PgEventStore(pool);
	await store.ensurePartitions(new Date("2022-01-01"), new Date("2022-03-01"));
	sites = new PgSiteStore(pool);
	keys = new PgKeyStore(pool);
	const owners = new PgOwnerStore(pool);
	owner = await ownerSession(owners);
	const logger = captureLogger().logger;
	buffer = createEventBuffer({ store, logger });
	revenue = new PgRevenueStore(pool);
	stripeLinks = new PgStripeLinkStore(pool);
	app = createApp(
		testOptions({
			store,
			revenue,
			stripeLinks,
			logger,
			sites,
			owners,
			keys,
			sink: buffer,
			dashboardOrigin: "http://127.0.0.1:9",
			visitors: createVisitorResolver({ store }),
			drops: { note: (_site, reason) => drops.push(reason) },
		}),
	);
});
afterAll(() => buffer.drain());
function site(mode: "privacy" | "extended" | "persistent" = "extended") {
	const slug = "store-" + randomUUID().slice(0, 8);
	return sites.create({
		name: slug,
		slug,
		baseCurrency: "EUR",
		timeZone: "UTC",
		hostnames: [slug + ".test"],
		settings:
			mode === "persistent"
				? {
						analytics_mode: "extended",
						identity_mode: "persistent",
						require_consent: true,
						retention_months: 1,
					}
				: { analytics_mode: mode },
	});
}
async function post(
	path: string,
	body: unknown,
	headers: Record<string, string> = owner.headers,
) {
	const text = JSON.stringify(body);
	return requestFromPeer(app, "203.0.113.8", path, {
		method: "POST",
		headers: {
			...headers,
			"content-type": "application/json",
			"content-length": String(Buffer.byteLength(text)),
		},
		body: text,
	});
}
const action = (
	s: Site,
	op: "delete" | "exclude",
	actor: string,
	type = "user",
	headers: Record<string, string> = owner.headers,
	confirm = true,
) =>
	post(
		"/v1/sites/" + s.id + "/actors/" + op,
		{ type, actor, confirm },
		headers,
	);
const server = (s: Site, user_id: string) =>
	post("/v1/events", {
		events: [
			{
				type: "event",
				name: "signup",
				site: s.siteKey,
				user_id,
				idempotency_key: randomUUID(),
			},
		],
	});
async function visit(s: Site, visitor: Buffer, user?: string) {
	const id = randomUUID();
	const pool = scratch().pool;
	await pool.query(
		"insert into sessions(id,site_id,visitor_id,started_at,last_activity_at,events,pageviews,duration_seconds,bounce) values($1,$2,$3,'2022-01-01','2022-01-01',1,1,0,true)",
		[id, s.id, visitor],
	);
	await pool.query(
		"insert into events (site_id,visitor_id,session_id,received_at,type) values($1,$2,$3,'2022-01-01','pageview')",
		[s.id, visitor, id],
	);
	if (user) {
		await pool.query(
			"insert into identity_links(session_id,site_id,visitor_id,user_id,linked_at,proof) values($1,$2,$3,$4,'2022-01-01','backend')",
			[id, s.id, visitor, user],
		);
		await pool.query(
			"insert into user_traits values($1,$2,'name','sample','backend','2022-01-01') on conflict do nothing",
			[s.id, user],
		);
	}
	return id;
}
const count = async (s: Site, table = "events") =>
	Number(
		(
			await scratch().pool.query(
				"select count(*) from " + table + " where site_id=$1",
				[s.id],
			)
		).rows[0].count,
	);

it("deletes only the requested account across partitions, preserves accounting and prevents replay of retired sessions", async () => {
	const s = await site(),
		other = await site(),
		v = randomBytes(16),
		user = randomUUID();
	const id = await visit(s, v, user);
	await visit(s, v, "another");
	await visit(s, v);
	await visit(other, v, user);
	const pool = scratch().pool;
	await pool.query(
		"insert into events(site_id,user_id,origin,name,received_at,type) values($1,$2,'server','signup','2022-02-02','event')",
		[s.id, user],
	);
	await pool.query(
		"insert into revenue_events(site_id,provider,provider_object_id,type,occurred_at,received_at,amount_minor,currency,livemode,user_id,session_id) values($1,'manual','one','payment',now(),now(),350,'EUR',false,$2,$3)",
		[s.id, user, id],
	);
	const result = await action(s, "delete", user);
	expect.soft(result.status).toBe(200);
	expect(await count(s)).toBe(2);
	expect(await count(other)).toBe(1);
	for (const table of ["identity_links", "user_traits"])
		expect(await count(s, table)).toBe(1);
	const journey = await post("/v1/sites/" + s.id + "/query/journey", {
		type: "user",
		actor: user,
	});
	expect(await journey.json()).toMatchObject({ items: [], traits: [] });
	expect(
		(
			await pool.query(
				"select amount_minor::int,currency,user_id,session_id,actor_unlinked from revenue_events where site_id=$1",
				[s.id],
			)
		).rows,
	).toEqual([
		{
			amount_minor: 350,
			currency: "EUR",
			user_id: null,
			session_id: null,
			actor_unlinked: true,
		},
	]);
	await store.insertBatch([
		{
			siteId: s.id,
			sessionId: id,
			visitorId: v,
			type: "pageview",
			name: null,
			properties: {},
			receivedAt: new Date(),
		},
	]);
	expect(await count(s)).toBe(2);
	expect((await action(s, "delete", v.toString("hex"), "visitor")).status).toBe(
		200,
	);
	expect(await count(s)).toBe(1);
	expect(await count(s, "identity_links")).toBe(1);
	expect((await server(s, user)).status).toBe(202);
	expect(await count(s)).toBe(2);
});
it("counts excluded server events and identifies without taking their ids or traits", async () => {
	const s = await site(),
		other = await site(),
		user = randomUUID();
	const response = await action(s, "exclude", user);
	expect.soft(response.status).toBe(200);
	const event = await server(s, user);
	expect(event.status).toBe(202);
	expect(await event.json()).toMatchObject({ accepted: 0, dropped: 1 });
	expect(await count(s, "server_event_keys")).toBe(0);
	expect(drops.at(-1)).toBe("actor_excluded");
	expect((await server(other, user)).status).toBe(202);
	expect(await count(other)).toBe(1);
	const identify = await post("/v1/identify", {
		site: s.siteKey,
		user_id: user,
		address: "203.0.113.8",
		user_agent: "Sample/1",
		traits: { name: "sample" },
	});
	expect(identify.status).toBe(200);
	expect(await identify.json()).toMatchObject({ outcome: "excluded" });
	expect(await count(s, "user_traits")).toBe(0);
});
it("keeps legacy history pending while honoring individual exclusion and deletion", async () => {
	const legacy = await site(),
		current = await site();
	const { pool } = scratch();
	await pool.query(
		"update sites set settings=settings-'retention_months' where id=$1",
		[legacy.id],
	);
	const target = randomUUID();
	await visit(legacy, randomBytes(16), target);
	const kept = await visit(legacy, randomBytes(16), randomUUID());
	await visit(current, randomBytes(16), target);
	const purge = maintenanceJobs({ store }).find((job) => job.name === "purge");
	if (!purge) throw new Error("Missing purge schedule");
	const run = () => purge.run({ now: new Date("2025-01-01T00:00Z") });
	await run();
	expect(await count(current)).toBe(0);
	for (const table of ["events", "sessions", "identity_links", "user_traits"])
		expect(await count(legacy, table)).toBe(2);

	expect((await action(legacy, "exclude", target)).status).toBe(200);
	expect(await count(legacy)).toBe(2);
	expect((await action(legacy, "delete", target)).status).toBe(200);
	await run();
	expect((await sites.get(legacy.id))?.settings.retention_months).toBeNull();
	const before = drops.length;
	const retry = await server(legacy, target);
	expect(retry.status).toBe(202);
	expect(await retry.json()).toMatchObject({ accepted: 0, dropped: 1 });
	expect(drops.slice(before)).toEqual(["actor_excluded"]);
	for (const table of ["events", "sessions", "identity_links", "user_traits"])
		expect(await count(legacy, table)).toBe(1);
	expect(
		(
			await pool.query("select session_id from events where site_id=$1", [
				legacy.id,
			])
		).rows,
	).toEqual([{ session_id: kept }]);
});

it("keeps persistent objections effective after deletion, purge and retries without issuing another ID", async () => {
	const s = await site("persistent"),
		origin = "https://" + s.hostnames[0];
	const send = async (cookie = "") =>
		post(
			"/api/event",
			{
				site: s.siteKey,
				persistence: randomUUID(),
				type: "pageview",
				url: origin + "/",
				consent: true,
			},
			{
				origin,
				"sec-fetch-site": "same-origin",
				"user-agent": "Test/1",
				cookie,
			},
		);
	const pair = (await send()).headers.get("set-cookie")?.split(";")[0];
	expect(!!pair).toBe(true);
	await buffer.settle();
	const { pool } = scratch();
	const actor = (
		await pool.query(
			"select encode(visitor_id,'hex') as id from persistent_visitors where site_id=$1",
			[s.id],
		)
	).rows[0].id;
	const canRead = async () => {
		const result = await requestFromPeer(
			app,
			"203.0.113.8",
			`/api/event?site=${s.siteKey}&consent=1`,
			{
				headers: {
					origin,
					"sec-fetch-site": "same-origin",
					cookie: pair ?? "",
					"user-agent": "Test/1",
				},
			},
		);
		expect(result.status).toBe(200);
		return !!((await result.json()) as { ids: unknown }).ids;
	};
	expect(await canRead()).toBe(true);
	expect.soft((await action(s, "exclude", actor, "visitor")).status).toBe(200);
	expect(await canRead()).toBe(false);
	const drop = async () => {
		const before = drops.length;
		const r = await send(pair);
		expect(r.status).toBe(202);
		expect(!!r.headers.get("set-cookie")).toBe(false);
		expect(drops.slice(before)).toEqual(["actor_excluded"]);
		await buffer.settle();
	};
	await drop();
	expect(await count(s)).toBe(1);
	await pool.query(
		"update sessions set started_at='2022-02-01',last_activity_at='2022-02-01' where site_id=$1",
		[s.id],
	);
	await pool.query(
		"update events set received_at='2022-02-01' where site_id=$1",
		[s.id],
	);
	await store.purge(new Date());
	await drop();
	expect((await action(s, "delete", actor, "visitor")).status).toBe(200);
	await drop();
	expect(await count(s)).toBe(0);
});
it("uses manage within one Extended site, requires positive confirmation and audits no target", async () => {
	const s = await site(),
		other = await site(),
		privacy = await site("privacy"),
		target = randomUUID();
	const manage = await testKey(keys, { scopes: ["manage"], siteId: s.id });
	const read = await testKey(keys, { scopes: ["read"], siteId: s.id });
	for (const op of ["delete", "exclude"] as const) {
		expect((await action(s, op, target, "user", read.headers)).status).toBe(
			403,
		);
		expect(
			(await action(other, op, target, "user", manage.headers)).status,
		).toBe(404);
		expect(
			(await action(s, op, target, "user", manage.headers, false)).status,
		).toBe(400);
		expect((await action(privacy, op, target)).status).toBe(403);
		expect(
			(await action(s, op, target, "user", { cookie: owner.cookie })).status,
		).toBe(403);
	}
	expect(
		(await action(s, "exclude", randomBytes(16).toString("hex"), "visitor"))
			.status,
	).toBe(400);
	expect(
		(await action(s, "exclude", target, "user", manage.headers)).status,
	).toBe(200);
	const reader = new PgEventStore(scratch().pool);
	reader.configureObjections(actorHasher(randomBytes(32).toString("hex")));
	await expect(reader.userExcluded(s.id, target)).rejects.toThrow(
		"objection key",
	);
	expect((await action(s, "delete", target)).status).toBe(200);
	const audit = (
		await scratch().pool.query(
			"select * from actor_audit where site_id=$1 order by action",
			[s.id],
		)
	).rows;
	expect(audit).toEqual(
		["delete", "exclude"].map((action) => ({
			site_id: s.id,
			action,
			actor_type: "user",
			key_id: action === "exclude" ? manage.id : null,
			performed_at: expect.any(Date),
		})),
	);
	expect(JSON.stringify(audit).includes(target)).toBe(false);
});
it("denies future payment attribution and pending checkout links without losing money", async () => {
	const s = await site(),
		user = randomUUID(),
		visitor = randomBytes(16);
	const id = await visit(s, visitor, user);
	expect((await action(s, "exclude", user)).status).toBe(200);
	expect(await store.sessionExcluded(s.id, id)).toBe(true);
	const now = new Date(),
		explicitIds = { sessionId: id, visitorId: visitor.toString("hex") };
	const payment = {
		siteId: s.id,
		provider: "manual",
		providerObjectId: "sample",
		type: "payment" as const,
		paymentObjectId: null,
		occurredAt: now,
		receivedAt: now,
		amountMinor: 400,
		currency: "EUR",
		settledAmountMinor: null,
		settledCurrency: null,
		livemode: true,
		customerRef: null,
		subscriptionRef: null,
		productRef: null,
		userId: user,
		explicitIds,
	};
	await revenue.record(payment);
	expect(
		(
			await scratch().pool.query(
				"select amount_minor::int,user_id,session_id,actor_unlinked from revenue_events where site_id=$1",
				[s.id],
			)
		).rows,
	).toEqual([
		{
			amount_minor: 400,
			user_id: null,
			session_id: null,
			actor_unlinked: true,
		},
	]);
	await stripeLinks.putSubscriptionCheckout(
		s.id,
		true,
		"sample",
		{ userId: user, explicitIds },
		now,
	);
	expect(
		await stripeLinks.getSubscriptionCheckout(s.id, true, "sample"),
	).toEqual({ userId: null, explicitIds: null });
});
