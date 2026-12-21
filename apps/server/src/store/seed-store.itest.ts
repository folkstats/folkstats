import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { useScratchDatabase } from "../testing/scratch.js";
import type { NewEvent, SessionRecord } from "./event-store.js";
import { PgEventStore } from "./pg-event-store.js";
import { PgSiteStore } from "./pg-site-store.js";
import { PartitionStrayRowsError } from "./seed-store.js";

/**
 * What the demo data commands need from the stores (#19), on a real
 * database. The partition function is the one a later job will use to add
 * months ahead.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
});

const visitor = () => Buffer.alloc(16, 7);

function session(siteId: string, at: Date): SessionRecord {
	return {
		id: randomUUID(),
		siteId,
		visitorId: visitor(),
		startedAt: at,
		lastActivityAt: at,
		entryPage: "/",
		exitPage: "/",
		pageviews: 1,
		events: 1,
	};
}

function pageview(siteId: string, at: Date): NewEvent {
	const s = session(siteId, at);
	return {
		siteId,
		type: "pageview",
		name: null,
		receivedAt: at,
		properties: {},
		hostname: "x.example",
		path: "/",
		visitorId: visitor(),
		sessionId: s.id,
		session: s,
	};
}

async function realSite(slug: string): Promise<string> {
	return (
		await new PgSiteStore(scratch().pool).create({
			slug,
			name: slug,
			hostnames: [`${slug}.example`],
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: {},
		})
	).id;
}

async function demoSite(slug: string): Promise<string> {
	const id = randomUUID();
	await scratch().pool.query(
		"insert into sites (id, slug, name, site_key, time_zone, base_currency, is_demo) values ($1, $2, $2, $3, 'UTC', 'USD', true)",
		[id, slug, `mm_${randomUUID().replaceAll("-", "")}`],
	);
	await scratch().pool.query(
		"insert into site_hostnames (hostname, site_id, position) values ($1, $2, 0), ($3, $2, 1)",
		[`${slug}.example`, id, `www.${slug}.example`],
	);
	return id;
}

const partitionsOf = async () =>
	(
		await scratch().pool.query<{ name: string; bound: string }>(
			`select c.relname as name, pg_get_expr(c.relpartbound, c.oid) as bound
			 from pg_inherits i join pg_class c on c.oid = i.inhrelid
			 where i.inhparent = 'events'::regclass order by 1`,
		)
	).rows;

describe("ensurePartitions", () => {
	it("makes the partitions of months that have none, with the names and bounds of migration 0004", async () => {
		const store = new PgEventStore(scratch().pool);
		const made = await store.ensurePartitions(
			new Date("2019-11-20T00:00:00Z"),
			new Date("2020-02-03T00:00:00Z"),
		);
		expect(made).toEqual(["2019-11", "2019-12", "2020-01", "2020-02"]);
		const found = new Map((await partitionsOf()).map((p) => [p.name, p.bound]));
		expect(found.get("events_2019_12")).toContain("2019-12-01");
		expect(found.get("events_2019_12")).toContain("2020-01-01");
		expect(found.get("events_2020_01")).toMatch(
			/FROM \('2020-01-01 00:00:00\+00'\) TO \('2020-02-01 00:00:00\+00'\)/,
		);
		// An event in each month goes into its own partition and not the default.
		const site = await realSite("part-a");
		await store.insertBatch([
			pageview(site, new Date("2019-11-30T23:59:59.999Z")),
			pageview(site, new Date("2020-02-01T00:00:00.000Z")),
		]);
		const stray = await store.checkPartitions(
			new Date("2020-01-15T00:00:00Z"),
			0,
		);
		expect(stray.defaultPartitionRows).toBe(0);
		const where = await scratch().pool.query(
			"select tableoid::regclass::text as t from events where site_id = $1 order by received_at",
			[site],
		);
		expect(where.rows.map((r) => r.t)).toEqual([
			"events_2019_11",
			"events_2020_02",
		]);
	});

	it("is safe to repeat, and makes nothing for months that exist", async () => {
		const store = new PgEventStore(scratch().pool);
		const first = await store.ensurePartitions(
			new Date("2018-05-01T00:00:00Z"),
			new Date("2018-07-15T00:00:00Z"),
		);
		expect(first).toEqual(["2018-05", "2018-06", "2018-07"]);
		const second = await store.ensurePartitions(
			new Date("2018-05-01T00:00:00Z"),
			new Date("2018-07-15T00:00:00Z"),
		);
		expect(second).toEqual([]);
		// The months migration 0004 made are left alone.
		const now = new Date();
		expect(
			await store.ensurePartitions(now, new Date(now.getTime() + 1000)),
		).toEqual([]);
	});

	it("makes each partition once when two callers ask together", async () => {
		const a = new PgEventStore(scratch().pool);
		const b = new PgEventStore(scratch().pool);
		const span: [Date, Date] = [
			new Date("2017-01-01T00:00:00Z"),
			new Date("2017-04-01T00:00:00Z"),
		];
		const [one, two] = await Promise.all([
			a.ensurePartitions(...span),
			b.ensurePartitions(...span),
		]);
		expect([...one, ...two].sort()).toEqual(["2017-01", "2017-02", "2017-03"]);
	});

	it("refuses, and makes nothing, when the default partition holds a row of a month it would make", async () => {
		const store = new PgEventStore(scratch().pool);
		const site = await realSite("part-b");
		// No partition for 2016-03, so this lands in the default one.
		await store.insertBatch([
			pageview(site, new Date("2016-03-10T10:00:00Z")),
			pageview(site, new Date("2016-03-11T10:00:00Z")),
		]);
		const before = (await partitionsOf()).map((p) => p.name);
		const error = await store
			.ensurePartitions(
				new Date("2016-02-01T00:00:00Z"),
				new Date("2016-04-01T00:00:00Z"),
			)
			.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(PartitionStrayRowsError);
		expect((error as PartitionStrayRowsError).month).toBe("2016-03");
		expect((error as PartitionStrayRowsError).rows).toBe(2);
		expect(String((error as Error).message)).not.toContain("x.example");
		// Nothing was made, not even the month before it, which was fine.
		expect((await partitionsOf()).map((p) => p.name)).toEqual(before);
		await scratch().pool.query("delete from events where site_id = $1", [site]);
		await scratch().pool.query("delete from sessions where site_id = $1", [
			site,
		]);
		expect(
			await store.ensurePartitions(
				new Date("2016-02-01T00:00:00Z"),
				new Date("2016-04-01T00:00:00Z"),
			),
		).toEqual(["2016-02", "2016-03"]);
	});

	it("makes a partition when the default partition holds rows of other months only", async () => {
		const store = new PgEventStore(scratch().pool);
		const site = await realSite("part-c");
		await store.insertBatch([pageview(site, new Date("2015-08-10T10:00:00Z"))]);
		expect(
			await store.ensurePartitions(
				new Date("2015-09-01T00:00:00Z"),
				new Date("2015-09-02T00:00:00Z"),
			),
		).toEqual(["2015-09"]);
	});
});

describe("sitesWithEvents", () => {
	it("names the sites that hold an event or a session, and no other", async () => {
		const store = new PgEventStore(scratch().pool);
		const withEvent = await realSite("has-event");
		const empty = await realSite("has-none");
		await store.ensurePartitions(
			new Date("2014-01-01T00:00:00Z"),
			new Date("2014-01-02T00:00:00Z"),
		);
		await store.insertBatch([
			pageview(withEvent, new Date("2014-01-01T10:00:00Z")),
		]);
		expect(
			await store.sitesWithEvents([withEvent, empty, randomUUID()]),
		).toEqual([withEvent]);
		expect(await store.sitesWithEvents([])).toEqual([]);
		// A custom event with no session still counts.
		const other = await realSite("has-loose-event");
		await store.insertBatch([
			{
				siteId: other,
				type: "event",
				name: "x",
				receivedAt: new Date("2014-01-01T11:00:00Z"),
				properties: {},
			},
		]);
		expect(await store.sitesWithEvents([other])).toEqual([other]);
	});
});

describe("deleteDemoSites", () => {
	it("deletes demo sites with their host names, sessions and events, and leaves a real site byte for byte alone", async () => {
		const store = new PgEventStore(scratch().pool);
		const real = await realSite("keep-me");
		const demoA = await demoSite("demo-a");
		const demoB = await demoSite("demo-b");
		await store.ensurePartitions(
			new Date("2013-06-01T00:00:00Z"),
			new Date("2013-06-03T00:00:00Z"),
		);
		await store.insertBatch([
			pageview(real, new Date("2013-06-01T10:00:00Z")),
			pageview(real, new Date("2013-06-01T11:00:00Z")),
			pageview(demoA, new Date("2013-06-01T12:00:00Z")),
			pageview(demoA, new Date("2013-06-01T13:00:00Z")),
			pageview(demoA, new Date("2013-06-01T14:00:00Z")),
			pageview(demoB, new Date("2013-06-02T12:00:00Z")),
			{
				siteId: demoB,
				type: "event",
				name: "x",
				receivedAt: new Date("2013-06-02T13:00:00Z"),
				properties: {},
			},
		]);
		const snapshot = async () => {
			const { pool } = scratch();
			return JSON.stringify([
				(await pool.query("select * from sites where id = $1", [real])).rows,
				(
					await pool.query(
						"select * from site_hostnames where site_id = $1 order by hostname",
						[real],
					)
				).rows,
				(
					await pool.query(
						"select * from sessions where site_id = $1 order by id",
						[real],
					)
				).rows,
				(
					await pool.query(
						"select * from events where site_id = $1 order by received_at, id",
						[real],
					)
				).rows,
			]);
		};
		const before = await snapshot();
		const removed = await store.deleteDemoSites();
		expect(removed).toEqual({
			sites: 2,
			hostnames: 4,
			sessions: 4,
			events: 5,
			revenueEvents: 0,
		});
		expect(await snapshot()).toBe(before);
		const left = await scratch().pool.query(
			"select id from sites where id = any($1)",
			[[demoA, demoB]],
		);
		expect(left.rows).toEqual([]);
		for (const table of ["events", "sessions", "site_hostnames"]) {
			const rows = await scratch().pool.query(
				`select count(*)::int as n from ${table} where site_id = any($1)`,
				[[demoA, demoB]],
			);
			expect(rows.rows[0].n, table).toBe(0);
		}
		// A second reset finds nothing.
		expect(await store.deleteDemoSites()).toEqual({
			sites: 0,
			hostnames: 0,
			sessions: 0,
			events: 0,
			revenueEvents: 0,
		});
	});

	it("keeps every partition, because it deletes rows and does not drop partitions", async () => {
		const store = new PgEventStore(scratch().pool);
		const demo = await demoSite("demo-c");
		await store.ensurePartitions(
			new Date("2012-04-01T00:00:00Z"),
			new Date("2012-04-02T00:00:00Z"),
		);
		await store.insertBatch([pageview(demo, new Date("2012-04-01T10:00:00Z"))]);
		const before = (await partitionsOf()).map((p) => p.name);
		await store.deleteDemoSites();
		expect((await partitionsOf()).map((p) => p.name)).toEqual(before);
		expect(before).toContain("events_2012_04");
	});

	it("deletes nothing when it fails part way", async () => {
		const store = new PgEventStore(scratch().pool);
		const demo = await demoSite("demo-d");
		await store.ensurePartitions(
			new Date("2011-02-01T00:00:00Z"),
			new Date("2011-02-02T00:00:00Z"),
		);
		await store.insertBatch([pageview(demo, new Date("2011-02-01T10:00:00Z"))]);
		// A row that blocks the delete of the site, so the last step fails and
		// the steps before it have to be undone.
		await scratch().pool.query(
			"create table demo_block (site_id uuid references sites (id))",
		);
		await scratch().pool.query("insert into demo_block values ($1)", [demo]);
		await expect(store.deleteDemoSites()).rejects.toBeDefined();
		await scratch().pool.query("drop table demo_block");
		const counts = await scratch().pool.query(
			"select (select count(*)::int from events where site_id = $1) as e, (select count(*)::int from sessions where site_id = $1) as s, (select count(*)::int from sites where id = $1) as t",
			[demo],
		);
		expect(counts.rows[0]).toEqual({ e: 1, s: 1, t: 1 });
		expect((await store.deleteDemoSites()).sites).toBeGreaterThanOrEqual(1);
	});
});

describe("the demo site mark", () => {
	it("makes a site with the id, the key and the time it is given, marked as demo, and finds a site by slug", async () => {
		const sites = new PgSiteStore(scratch().pool);
		const id = randomUUID();
		const createdAt = new Date("2026-01-02T03:04:05.000Z");
		const made = await sites.createDemo({
			id,
			slug: "demo-made",
			name: "Demo Made",
			siteKey: `mm_${"ab".repeat(16)}`,
			hostnames: ["demo-made.example", "www.demo-made.example"],
			timeZone: "Asia/Tokyo",
			baseCurrency: "JPY",
			createdAt,
		});
		expect(made).toMatchObject({
			id,
			slug: "demo-made",
			siteKey: `mm_${"ab".repeat(16)}`,
			hostnames: ["demo-made.example", "www.demo-made.example"],
			timeZone: "Asia/Tokyo",
			isDemo: true,
			createdAt,
			updatedAt: createdAt,
		});
		// A person chose for the demo data, so the consent check of doctor
		// passes on it (#93).
		expect(made.settings.require_consent).toBe(false);
		expect((await sites.findBySlug("demo-made"))?.id).toBe(id);
		expect(await sites.findBySlug("no-such-site")).toBeNull();
		// An ordinary site is not marked, and its time is the database's.
		const ordinary = await sites.create({
			slug: "ordinary",
			name: "Ordinary",
			hostnames: ["ordinary.example"],
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: {},
		});
		expect(ordinary.isDemo).toBe(false);
		expect(ordinary.createdAt.getFullYear()).toBeGreaterThan(2025);
		expect((await sites.findBySlug("ordinary"))?.isDemo).toBe(false);
	});

	it("refuses a slug or a host name that another site holds, with the usual conflict", async () => {
		const sites = new PgSiteStore(scratch().pool);
		const input = {
			name: "X",
			siteKey: `mm_${"cd".repeat(16)}`,
			timeZone: "UTC",
			baseCurrency: "USD",
			createdAt: new Date("2026-01-01T00:00:00Z"),
		};
		await sites.createDemo({
			...input,
			id: randomUUID(),
			slug: "demo-dup",
			hostnames: ["demo-dup.example"],
		});
		await expect(
			sites.createDemo({
				...input,
				siteKey: `mm_${"ce".repeat(16)}`,
				id: randomUUID(),
				slug: "demo-dup",
				hostnames: ["other.example"],
			}),
		).rejects.toMatchObject({ name: "SiteConflictError", field: "slug" });
		await expect(
			sites.createDemo({
				...input,
				siteKey: `mm_${"cf".repeat(16)}`,
				id: randomUUID(),
				slug: "demo-dup-2",
				hostnames: ["demo-dup.example"],
			}),
		).rejects.toMatchObject({ name: "SiteConflictError", field: "hostnames" });
	});
});
