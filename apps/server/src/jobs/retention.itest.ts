import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { loadMigrations, runMigrations } from "../db/migrate.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgRevenueStore } from "../store/pg-revenue-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import { insertLegacySite } from "../testing/legacy-site.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { maintenanceJobs } from "./schedules.js";

const scratch = useScratchDatabase();
const now = new Date("2024-03-31T12:00Z");
const before = "2024-02-29T11:59:59.999Z";
const edge = "2024-02-29T12:00Z";
let store: PgEventStore;
beforeAll(async () => {
	await runMigrations({
		pool: scratch().pool,
		directory: resolve(import.meta.dirname, "../../../../db/migrations"),
	});
	store = new PgEventStore(scratch().pool);
	await store.ensurePartitions(new Date("2022-01-01"), new Date("2022-02-01"));
	await store.ensurePartitions(new Date("2023-12-01"), new Date("2024-03-01"));
});

async function site(slug: string, months?: number) {
	const settings = {
		analytics_mode: "extended" as const,
		retention_months: months,
	};
	return (
		await new PgSiteStore(scratch().pool).create({
			slug,
			name: slug,
			timeZone: "America/New_York",
			baseCurrency: "USD",
			hostnames: [`${slug}.test`],
			settings,
		})
	).id;
}

async function run() {
	const job = maintenanceJobs({ store }).find((j) => j.name === "purge");
	if (!job) throw new Error("Missing purge schedule");
	await job.run({ now });
}

it("takes no event write lock when no history needs work", async () => {
	const pool = scratch().pool;
	await site("quiet");
	const writer = await pool.connect();
	try {
		await writer.query("begin");
		await writer.query("lock table events in row exclusive mode");
		await store.purge(new Date("2021-01-01"));
	} finally {
		await writer.query("rollback");
		writer.release();
	}
});
it("drops only expired months and removes exact rows by site even in the default partition", async () => {
	const pool = scratch().pool;
	const short = await site("short", 1);
	const long = await site("long");
	await pool.query("update sites set archived_at=now() where id=$1", [short]);
	await pool.query(
		`insert into events (site_id,received_at,type,name) values
		($1,'2021-12-01','event','default-old'),
		($1,'2022-01-02','event','all-old'),
		($2,'2022-01-02','event','also-old'),
		($1,'2024-01-02','event','only-short'),
		($1,'2023-12-03','event','short-dec'),($2,'2023-12-03','event','long-dec'),
		($1,$3,'event','short-old'),($2,$3,'event','long-new'),
		($1,$4,'event','short-edge'),($1,'2024-03-01','event','default-new')`,
		[short, long, before, edge],
	);
	await run();
	await run();
	expect(
		(await pool.query("select name from events order by name")).rows.map(
			(r) => r.name,
		),
	).toEqual(["default-new", "long-dec", "long-new", "short-edge"]);
	expect(
		(
			await pool.query(
				`select to_regclass('events_2022_01') as old,to_regclass('events_2024_01') as short,to_regclass('events_2024_02') as mixed,to_regclass('events_default') as fallback`,
			)
		).rows[0],
	).toEqual({
		old: null,
		short: null,
		mixed: "events_2024_02",
		fallback: "events_default",
	});
	expect(
		(
			await pool.query("select collecting_since from sites where id=$1", [
				short,
			])
		).rows[0].collecting_since,
	).toEqual(new Date("2021-12-01"));
});

async function session(
	siteId: string,
	at: string,
	user: string,
	number: number,
	pool = scratch().pool,
) {
	const id = randomUUID();
	const visitor = Buffer.alloc(16, number);
	await pool.query(
		`insert into sessions(id,site_id,visitor_id,started_at,last_activity_at,events,pageviews,duration_seconds,bounce) values($1,$2,$3,$4,$4,1,1,0,true)`,
		[id, siteId, visitor, at],
	);
	await pool.query(
		`insert into events (site_id,visitor_id,session_id,received_at,type) values($1,$2,$3,$4,'pageview')`,
		[siteId, visitor, id, at],
	);
	await pool.query(
		"insert into identity_links(session_id,site_id,visitor_id,user_id,linked_at,proof) values($1,$2,$3,$4,$5,'backend')",
		[id, siteId, visitor, user, at],
	);
	await pool.query(
		"insert into user_traits values($1,$2,'name','sample','backend',$3) on conflict do nothing",
		[siteId, user, at],
	);
	await pool.query(
		"insert into shared_visitors values($1,$2,$3) on conflict do nothing",
		[siteId, visitor, at],
	);
	await pool.query(
		"insert into persistent_visitors values($1,gen_random_uuid(),$2,$3,'2024-08-01') on conflict do nothing",
		[siteId, Buffer.alloc(32, number), visitor],
	);
	await pool.query(
		"insert into actor_overrides(site_id,actor_type,actor,kind) values($1,'visitor',$2,'person'),($1,'user',$3,'person') on conflict do nothing",
		[siteId, visitor.toString("hex"), user],
	);
	return id;
}

it("removes expired links and traits but keeps active accounts, shared visitors and other sites", async () => {
	const pool = scratch().pool;
	const id = await site("accounts", 1);
	const other = await site("other");
	await session(id, before, "expired", 1);
	await session(id, before, "kept", 2);
	await session(id, before, "backend", 3);
	const active = await session(id, edge, "kept", 2);
	const same = await session(other, before, "expired", 1);
	await pool.query(
		"insert into events(site_id,user_id,origin,type,name,received_at) values($1,'backend','server','event','server',$2)",
		[id, edge],
	);
	await run();
	expect(
		(await pool.query("select id from sessions order by id")).rows.map(
			(r) => r.id,
		),
	).toEqual([active, same].sort());
	expect(
		(
			await pool.query("select user_id from identity_links order by 1")
		).rows.map((r) => r.user_id),
	).toEqual(["expired", "kept"]);
	expect(
		(await pool.query("select user_id from user_traits order by 1")).rows.map(
			(r) => r.user_id,
		),
	).toEqual(["backend", "expired", "kept"]);
	expect(
		(
			await pool.query(
				"select actor from actor_overrides where site_id=$1 order by 1",
				[id],
			)
		).rows.map((r) => r.actor),
	).toEqual(["02".repeat(16), "backend", "kept"]);
	for (const table of ["shared_visitors", "persistent_visitors"]) {
		expect(
			(
				await pool.query(`select visitor_id from ${table} where site_id=$1`, [
					id,
				])
			).rows,
		).toEqual([{ visitor_id: Buffer.alloc(16, 2) }]);
	}
});

it("keeps the money and blocks a repeat from restoring the actor", async () => {
	const pool = scratch().pool;
	const id = await site("payments", 1);
	const old = await session(id, before, "payer", 4);
	const revenue = new PgRevenueStore(pool);
	const payment = {
		siteId: id,
		provider: "manual",
		providerObjectId: "first",
		type: "payment" as const,
		paymentObjectId: null,
		occurredAt: now,
		receivedAt: now,
		amountMinor: 400,
		currency: "USD",
		settledAmountMinor: null,
		settledCurrency: null,
		livemode: true,
		customerRef: "buyer",
		subscriptionRef: null,
		productRef: null,
		userId: "payer",
	};
	await revenue.record(payment);
	await pool.query(
		`update revenue_events set held_session_id=$2,first_session_id=$2,last_session_id=$2,first_channel='direct',last_channel='direct',attribution_state='attributed',attribution_basis='user' where site_id=$1`,
		[id, old],
	);
	await pool.query(
		`update customers set first_session_id=$2,last_session_id=$2,first_channel='direct',last_channel='direct',attribution_state='attributed',attribution_basis='user',attributed_at=now(),snapshot_occurred_at=now() where site_id=$1`,
		[id, old],
	);
	await pool.query(
		"insert into stripe_subscription_checkouts(site_id,livemode,subscription_ref,user_id,visitor_id,session_id) values($1,true,'one','payer',$2,$3)",
		[id, "04".repeat(16), old],
	);
	await run();
	const money = async () =>
		(
			await pool.query(
				"select amount_minor,currency,user_id,session_id,held_session_id,first_session_id,last_session_id from revenue_events where site_id=$1",
				[id],
			)
		).rows;
	const expected = [
		{
			amount_minor: "400",
			currency: "USD",
			user_id: null,
			session_id: null,
			held_session_id: null,
			first_session_id: null,
			last_session_id: null,
		},
	];
	expect(await money()).toEqual(expected);
	expect(
		(
			await pool.query(
				"select first_session_id,last_session_id from customers where site_id=$1",
				[id],
			)
		).rows,
	).toEqual([{ first_session_id: null, last_session_id: null }]);
	expect(
		(
			await pool.query(
				"select 1 from stripe_subscription_checkouts where site_id=$1 and (user_id is not null or visitor_id is not null or session_id is not null)",
				[id],
			)
		).rows,
	).toEqual([]);
	const fresh = await session(id, edge, "payer", 5);
	await pool.query("delete from shared_visitors where site_id=$1", [id]);
	const replay = await revenue.record({
		...payment,
		explicitIds: { visitorId: "05".repeat(16), sessionId: fresh },
	});
	expect(replay.checkout).toBeNull();
	expect(await money()).toEqual(expected);
});

it("never assigns an unlinked refund to the active payer in the list or journey", async () => {
	const siteId = await site("refund", 1);
	const pool = scratch().pool;
	await pool.query(
		`insert into events (site_id,user_id,origin,type,name,received_at) values
		($1,'refund-actor','server','event','signup',$2),($1,'paying','server','event','signup',$3)`,
		[siteId, before, edge],
	);
	await pool.query(
		`insert into revenue_events (site_id,provider,provider_object_id,type,payment_object_id,occurred_at,received_at,amount_minor,currency,livemode,user_id) values
		($1,'manual','payment','payment',null,$2,$2,500,'USD',true,'paying'),
		($1,'manual','refund','refund','payment',$2,$2,50,'USD',true,'refund-actor')`,
		[siteId, now],
	);
	await run();
	const common = {
		siteId,
		asOf: new Date("2024-04-02"),
		livemode: true,
		limit: 10,
		after: null,
	};
	const listed = await store.listRevenueRows({
		...common,
		filters: [],
		touch: "last",
		timeZone: "UTC",
		baseCurrency: "USD",
		range: { startDate: "2024-03-01", endDate: "2024-04-02" },
	});
	const journey = await store.journey({
		...common,
		actor: { type: "user", userId: "paying" },
	});
	expect
		.soft(listed.rows.find((row) => row.type === "refund")?.actor)
		.toBeNull();
	expect(
		journey.items.filter((row) => row.kind === "revenue").map((r) => r.type),
	).toEqual(["payment"]);
});

it("trims a boundary session and protects an active actor on a mixed month", async () => {
	const id = await site("boundary", 1);
	const pool = scratch().pool;
	const sid = await session(id, before, "returning", 6);
	await pool.query(
		"update sessions set last_activity_at=$2,events=2,pageviews=2,bounce=false,entry_page='/expired',landing_page='/expired' where id=$1",
		[sid, edge],
	);
	await pool.query(
		"insert into events(site_id,session_id,visitor_id,type,path,hostname,received_at) select site_id,id,visitor_id,'pageview','/kept','boundary.test',$2 from sessions where id=$1",
		[sid, edge],
	);
	await run();
	expect(
		(
			await pool.query(
				"select events,pageviews,started_at,entry_page,landing_page,bounce from sessions where id=$1",
				[sid],
			)
		).rows,
	).toEqual([
		{
			events: 1,
			pageviews: 1,
			started_at: new Date(edge),
			entry_page: "/kept",
			landing_page: null,
			bounce: true,
		},
	]);
	expect(
		(
			await pool.query(
				"select user_id from identity_links where session_id=$1",
				[sid],
			)
		).rows,
	).toEqual([{ user_id: "returning" }]);
});

it("fails closed on a malformed stored window and leaves all data in place", async () => {
	const id = await site("invalid", 1);
	const pool = scratch().pool;
	await pool.query(
		"insert into events(site_id,type,received_at) values($1,'pageview','2017-01-01')",
		[id],
	);
	try {
		for (const retention_months of [0, null, "24", 1.5, 121]) {
			await pool.query("update sites set settings=$2 where id=$1", [
				id,
				{ retention_months },
			]);
			await expect(run()).rejects.toThrow();
		}
		expect(
			(await pool.query("select 1 from events where site_id=$1", [id])).rows,
		).toHaveLength(1);
	} finally {
		await pool.query("update sites set settings='{}' where id=$1", [id]);
	}
});

it("does not restore an actor from a newer customer snapshot during recompute", async () => {
	const id = await site("late", 1);
	const pool = scratch().pool;
	const fresh = await session(id, edge, "active-buyer", 8);
	await pool.query(
		"insert into events(site_id,user_id,origin,type,name,received_at) values($1,'expired-buyer','server','event','signup',$2)",
		[id, before],
	);
	const revenue = new PgRevenueStore(pool);
	await revenue.record({
		siteId: id,
		provider: "manual",
		providerObjectId: "late",
		type: "payment",
		paymentObjectId: null,
		occurredAt: now,
		receivedAt: now,
		amountMinor: 400,
		currency: "EUR",
		settledAmountMinor: null,
		settledCurrency: null,
		livemode: false,
		customerRef: "shared",
		subscriptionRef: null,
		productRef: null,
		userId: "expired-buyer",
	});
	await run();
	await pool.query(
		`update customers set first_session_id=$2,last_session_id=$2,first_channel='direct',last_channel='direct',attribution_state='attributed',attribution_basis='user',attributed_at=now(),snapshot_occurred_at=$3 where site_id=$1`,
		[id, fresh, edge],
	);
	await revenue.recompute({
		siteId: id,
		apply: true,
		lookbackDays: 30,
		at: now,
		deadlineMs: 5000,
	});
	expect(
		(
			await pool.query(
				"select user_id,first_session_id,last_session_id from revenue_events where site_id=$1",
				[id],
			)
		).rows,
	).toEqual([{ user_id: null, first_session_id: null, last_session_id: null }]);
});

it("rolls a blocked partition drop back with the other deletions", async () => {
	const pool = scratch().pool;
	const id = await site("blocked", 1);
	await store.ensurePartitions(new Date("2020-05-01"), new Date("2020-06-01"));
	await pool.query(
		"insert into events(site_id,type,received_at) values($1,'pageview','2020-05-12'),($1,'pageview','2020-04-04')",
		[id],
	);
	await pool.query(
		"insert into user_traits values($1,'blocked','name','sample','backend',$2)",
		[id, before],
	);
	const traits = () =>
		pool.query("select 1 from user_traits where site_id=$1", [id]);
	const reader = await pool.connect();
	try {
		await reader.query("begin");
		await reader.query("select 1 from events_2020_05");
		await expect(run()).rejects.toMatchObject({ code: "55P03" });
		expect((await traits()).rowCount).toBe(1);
		expect(
			(await pool.query("select 1 from events where site_id=$1", [id])).rows,
		).toHaveLength(2);
	} finally {
		await reader.query("rollback");
		reader.release();
	}
	await run();
	expect((await traits()).rowCount).toBe(0);
	expect(
		(await pool.query("select 1 from events where site_id=$1", [id])).rows,
	).toHaveLength(0);
});

it("expires orphan traits, decisions and sharing records without any event", async () => {
	const id = await site("orphans", 1);
	const pool = scratch().pool;
	await pool.query(
		"insert into user_traits values($1,'alone','name','sample','backend',$2)",
		[id, before],
	);
	await pool.query(
		"insert into actor_overrides(site_id,actor_type,actor,kind,decided_at) values($1,'visitor',$2,'person',$3),($1,'user','inactive','person',$3)",
		[id, "09".repeat(16), before],
	);
	await pool.query("insert into shared_visitors values($1,$2,$3)", [
		id,
		Buffer.alloc(16, 10),
		before,
	]);
	await run();
	for (const table of ["user_traits", "shared_visitors", "actor_overrides"]) {
		expect
			.soft(
				(await pool.query(`select 1 from ${table} where site_id=$1`, [id]))
					.rows,
			)
			.toEqual([]);
	}
});

it("clears every session link on an expired checkout-only payment and discards stale checkout orphans", async () => {
	const siteId = await site("checkout-only", 1);
	const pool = scratch().pool;
	const old = await session(siteId, before, "former", 11);
	const active = await session(siteId, edge, "active", 12);
	await pool.query(
		`insert into revenue_events(site_id,provider,provider_object_id,type,occurred_at,received_at,amount_minor,currency,livemode,session_id,first_session_id,last_session_id,first_channel,last_channel,attribution_state,attribution_basis,attributed_at)
		values($1,'manual','checkout','payment',$2,$2,425,'EUR',true,$3,$4,$3,'direct','direct','attributed','session',$2)`,
		[siteId, now, old, active],
	);
	await pool.query(
		`insert into stripe_subscription_checkouts(site_id,livemode,subscription_ref,user_id,visitor_id,session_id,created_at)
		values($1,false,'orphan','unseen',$2,gen_random_uuid(),$3)`,
		[siteId, "aa".repeat(16), before],
	);
	await run();
	expect
		.soft(
			(
				await pool.query(
					"select amount_minor,user_id,session_id,first_session_id,last_session_id,actor_unlinked from revenue_events where site_id=$1",
					[siteId],
				)
			).rows,
		)
		.toEqual([
			{
				amount_minor: "425",
				user_id: null,
				session_id: null,
				first_session_id: null,
				last_session_id: null,
				actor_unlinked: true,
			},
		]);
	expect(
		(
			await pool.query(
				"select 1 from stripe_subscription_checkouts where site_id=$1",
				[siteId],
			)
		).rows,
	).toEqual([]);
	const listed = await store.listRevenueRows({
		siteId,
		asOf: new Date("2024-04-02"),
		livemode: true,
		limit: 10,
		after: null,
		filters: [],
		touch: "last",
		timeZone: "UTC",
		baseCurrency: "EUR",
		range: { startDate: "2024-03-01", endDate: "2024-04-02" },
	});
	expect(listed.rows).toMatchObject([{ actor: null, amountMinor: 425 }]);
});

it("expires orphan records individually without erasing a fresh trait, decision or payment", async () => {
	const id = await site("mixed-orphans", 1);
	const pool = scratch().pool;
	// Without a stored session, a backend identify can still add a trait.
	await pool.query(
		`insert into user_traits values
		($1,'alone','name','old','backend',$2),($1,'alone','plan','new','backend',$3),
		($1,'former','plan','gone','backend',$3)`,
		[id, before, edge],
	);
	await pool.query(
		`insert into actor_overrides(site_id,actor_type,actor,kind,decided_at) values
		($1,'user','alone','person',$3),($1,'visitor',$4,'person',$3),
		($1,'visitor',$5,'person',$2),($1,'user','former','person',$3)`,
		[id, before, edge, "07".repeat(16), "08".repeat(16)],
	);
	await pool.query("insert into shared_visitors values($1,$2,$3),($1,$4,$5)", [
		id,
		Buffer.alloc(16, 7),
		before,
		Buffer.alloc(16, 8),
		edge,
	]);
	await pool.query(
		"insert into persistent_visitors values($1,gen_random_uuid(),$2,$3,'2024-08-01')",
		[id, Buffer.alloc(32, 7), Buffer.alloc(16, 7)],
	);
	await pool.query(
		`insert into revenue_events(site_id,provider,provider_object_id,type,occurred_at,received_at,amount_minor,currency,livemode,user_id) values
		($1,'manual','old','payment',$2,$2,100,'EUR',true,'alone'),
		($1,'manual','new','payment',$3,$3,200,'EUR',true,'alone'),
		($1,'manual','last','payment',$3,$3,300,'EUR',false,'former')`,
		[id, before, edge],
	);
	await pool.query(
		`insert into stripe_subscription_checkouts(site_id,livemode,subscription_ref,user_id,visitor_id,session_id,created_at)
		values($1,true,'recent','alone',$2,gen_random_uuid(),$3)`,
		[id, "07".repeat(16), edge],
	);
	// A user losing their last server event still loses the whole association.
	await pool.query(
		"insert into events(site_id,user_id,origin,type,name,received_at) values($1,'former','server','event','signup',$2)",
		[id, before],
	);
	await run();
	await run();
	const rows = async (text: string) => (await pool.query(text, [id])).rows;
	expect
		.soft(await rows("select user_id,key from user_traits where site_id=$1"))
		.toEqual([{ user_id: "alone", key: "plan" }]);
	expect
		.soft(
			await rows(
				"select actor from actor_overrides where site_id=$1 order by actor",
			),
		)
		.toEqual([{ actor: "07".repeat(16) }, { actor: "alone" }]);
	expect
		.soft(await rows("select visitor_id from shared_visitors where site_id=$1"))
		.toEqual([{ visitor_id: Buffer.alloc(16, 8) }]);
	expect
		.soft(
			await rows("select visitor_id from persistent_visitors where site_id=$1"),
		)
		.toEqual([{ visitor_id: Buffer.alloc(16, 7) }]);
	expect
		.soft(
			await rows(
				"select user_id,visitor_id from stripe_subscription_checkouts where site_id=$1",
			),
		)
		.toEqual([{ user_id: "alone", visitor_id: "07".repeat(16) }]);
	expect(
		await rows(
			"select amount_minor::int,user_id,actor_unlinked from revenue_events where site_id=$1 order by amount_minor",
		),
	).toEqual([
		{ amount_minor: 100, user_id: null, actor_unlinked: true },
		{ amount_minor: 200, user_id: "alone", actor_unlinked: false },
		{ amount_minor: 300, user_id: null, actor_unlinked: true },
	]);
});

describe("retention upgrade #102", () => {
	const upgrade = useScratchDatabase();
	it("keeps pre-0063 sites pending through purges until their own window is set", async () => {
		const { pool } = upgrade();
		const migrations = loadMigrations(
			resolve(import.meta.dirname, "../../../../db/migrations"),
		);
		for (const file of migrations.filter((m) => m.number < 63))
			await pool.query(file.sql);
		const pending = await insertLegacySite(pool, "pending");
		const archived = await insertLegacySite(pool, "archive");
		await pool.query(
			"update sites set archived_at=now(), analytics_mode='extended' where id=$1",
			[archived.id],
		);
		const events = new PgEventStore(pool);
		await events.ensurePartitions(
			new Date("2021-01-01"),
			new Date("2021-04-01"),
		);
		await pool.query(
			`insert into events(site_id,received_at,type,name) values
			($1,'2021-01-01','event','alone'),($1,'2021-02-01','event','mixed'),
			($1,'2019-06-01','event','default'),($1,'2022-03-31 12:00Z','event','edge'),
			($2,'-infinity','event','earliest'),($2,'2021-03-01','event','live')`,
			[archived.id, pending.id],
		);
		await session(archived.id, "2021-02-01", "payer", 12, pool);
		await pool.query(
			"insert into user_traits values($1,'orphan','name','sample','backend','2021-02-01')",
			[archived.id],
		);
		await pool.query(
			`insert into revenue_events(site_id,provider,provider_object_id,type,occurred_at,received_at,amount_minor,currency,livemode,user_id)
			values($1,'manual','old','payment','2021-01-02','2021-01-02',100,'EUR',true,'payer')`,
			[archived.id],
		);
		for (const file of migrations.filter((m) => m.number >= 63))
			await pool.query(file.sql);
		const sites = new PgSiteStore(pool);
		// First purge with every site pending, then a different site's
		// shorter deadline makes both named and default partitions eligible.
		await events.purge(now);
		const unrelated = await sites.update(archived.id, {
			settings: { strict: true },
		});
		expect.soft(unrelated?.settings.retention_months).toBeNull();
		const fresh = await sites.create({
			name: "New",
			slug: "new",
			timeZone: "UTC",
			baseCurrency: "USD",
			hostnames: ["new.test"],
			settings: {},
		});
		await pool.query(
			"insert into events(site_id,received_at,type,name) values($1,'2021-02-01','event','remove'),($1,'2019-06-01','event','remove-too')",
			[fresh.id],
		);
		const names = async () =>
			(
				await pool.query(
					"select name from events where name is not null order by name",
				)
			).rows.map((row) => row.name);
		const partitions = async () =>
			(
				await pool.query(
					"select to_regclass('events_2021_01') as alone, to_regclass('events_2021_02') as mixed, to_regclass('events_2021_03') as live",
				)
			).rows[0];
		const metadata = async () =>
			(
				await pool.query(`select
					(select count(*)::int from sessions) as sessions,
					(select count(*)::int from identity_links) as links,
					(select count(*)::int from user_traits) as traits,
					(select count(*)::int from actor_overrides) as decisions,
					(select count(*)::int from persistent_visitors) as credentials,
					(select count(*)::int from shared_visitors) as markers,
					(select actor_unlinked from revenue_events) as unlinked`)
			).rows[0];
		await events.purge(now);
		await events.purge(now);
		expect
			.soft(await names())
			.toEqual(["alone", "default", "earliest", "edge", "live", "mixed"]);
		expect.soft(await partitions()).toEqual({
			alone: "events_2021_01",
			mixed: "events_2021_02",
			live: "events_2021_03",
		});
		expect.soft(await metadata()).toEqual({
			sessions: 1,
			links: 1,
			traits: 2,
			decisions: 2,
			credentials: 1,
			markers: 1,
			unlinked: false,
		});
		expect
			.soft(
				(
					await pool.query("select collecting_since from sites where id=$1", [
						archived.id,
					])
				).rows[0].collecting_since,
			)
			.toBeNull();
		await sites.update(archived.id, { settings: { retention_months: 24 } });
		await events.purge(now);
		await events.purge(now);
		expect(await names()).toEqual(["earliest", "edge", "live"]);
		expect(await partitions()).toEqual({
			alone: null,
			mixed: null,
			live: "events_2021_03",
		});
		expect(await metadata()).toEqual({
			sessions: 0,
			links: 0,
			traits: 0,
			decisions: 0,
			credentials: 0,
			markers: 0,
			unlinked: true,
		});
	});
});
