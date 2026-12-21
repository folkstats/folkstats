import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { NotImplementedError } from "./event-store.js";
import { PgEventStore } from "./pg-event-store.js";
import { PgSiteStore } from "./pg-site-store.js";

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

describe("the Postgres EventStore", () => {
	it("inserts a batch and stores the site, the type, the name and the receive time", async () => {
		const { pool } = scratch();
		const store = new PgEventStore(pool);
		const at = new Date("2026-12-06T10:00:00.000Z");

		const result = await store.insertBatch([
			{
				siteId,
				type: "pageview",
				name: null,
				receivedAt: at,
				properties: {},
				hostname: null,
				path: null,
				params: {},
				hasClickId: false,
			},
			{
				siteId,
				type: "event",
				name: "signup",
				receivedAt: at,
				properties: {},
				hostname: null,
				path: null,
				params: {},
				hasClickId: false,
			},
		]);

		expect(result).toEqual({ inserted: 2 });
		const rows = await pool.query(
			"select id, received_at, type, name, site_id from events order by id",
		);
		expect(rows.rows.map((r) => r.type)).toEqual(["pageview", "event"]);
		expect(rows.rows.map((r) => r.name)).toEqual([null, "signup"]);
		expect(rows.rows.map((r) => r.site_id)).toEqual([siteId, siteId]);
		expect(rows.rows[0].received_at).toEqual(at);
		expect(rows.rows[0].id).not.toBe(rows.rows[1].id);
	});

	it("stores the host, the path, the allowed parameters and the click id flag, as bound values", async () => {
		const { pool } = scratch();
		const store = new PgEventStore(pool);
		const nasty = "/x'); drop table events; --";
		await store.insertBatch([
			{
				siteId,
				type: "pageview",
				name: null,
				receivedAt: new Date(),
				properties: {},
				hostname: "shop.test",
				path: nasty,
				params: {
					utm_source: "<script>x</script>",
					ref: "'; drop table events",
				},
				hasClickId: true,
			},
			{
				siteId,
				type: "event",
				name: "address_test",
				receivedAt: new Date(),
				properties: {},
				hostname: null,
				path: null,
				params: {},
				hasClickId: false,
			},
		]);
		const { rows } = await pool.query(
			"select hostname, path, params, has_click_id from events where path = $1 or name = 'address_test' order by id",
			[nasty],
		);
		expect(rows[0]).toEqual({
			hostname: "shop.test",
			path: nasty,
			params: { utm_source: "<script>x</script>", ref: "'; drop table events" },
			has_click_id: true,
		});
		expect(rows[1]).toEqual({
			hostname: null,
			path: null,
			params: {},
			has_click_id: false,
		});
		// The table is still there, and the two rows before this test are too.
		expect(
			(await pool.query("select count(*)::int n from events")).rows[0].n,
		).toBe(4);
	});

	it("refuses an address that breaks the table's own checks", async () => {
		const store = new PgEventStore(scratch().pool);
		const base = {
			siteId,
			type: "pageview",
			name: null,
			receivedAt: new Date(),
			properties: {},
			hostname: "shop.test",
			path: "/p",
			params: {},
			hasClickId: false,
		};
		await expect(store.insertBatch([{ ...base, path: "p" }])).rejects.toThrow();
		await expect(
			store.insertBatch([{ ...base, path: `/${"a".repeat(512)}` }]),
		).rejects.toThrow();
		await expect(
			store.insertBatch([{ ...base, path: null }]),
		).rejects.toThrow();
		await expect(
			store.insertBatch([
				{ ...base, params: [] as unknown as Record<string, string> },
			]),
		).rejects.toThrow();
	});

	it("treats an empty batch as nothing to do", async () => {
		const store = new PgEventStore(scratch().pool);
		expect(await store.insertBatch([])).toEqual({ inserted: 0 });
	});

	it("keeps a hostile event name as plain text", async () => {
		const { pool } = scratch();
		const store = new PgEventStore(pool);
		const nasty = "x'); drop table events; --<script>";
		await store.insertBatch([
			{
				siteId,
				type: "event",
				name: nasty,
				receivedAt: new Date(),
				properties: {},
				hostname: null,
				path: null,
				params: {},
				hasClickId: false,
			},
		]);
		const rows = await pool.query("select name from events where name = $1", [
			nasty,
		]);
		expect(rows.rows).toHaveLength(1);
	});

	it("refuses what the table's own checks refuse", async () => {
		const { pool } = scratch();
		const store = new PgEventStore(pool);
		const at = new Date();
		const bad = [
			{
				siteId,
				type: "click",
				name: null,
				receivedAt: at,
				properties: {},
				hostname: null,
				path: null,
				params: {},
				hasClickId: false,
			},
			{
				siteId,
				type: "pageview",
				name: "named",
				receivedAt: at,
				properties: {},
				hostname: null,
				path: null,
				params: {},
				hasClickId: false,
			},
			{
				siteId,
				type: "event",
				name: null,
				receivedAt: at,
				properties: {},
				hostname: null,
				path: null,
				params: {},
				hasClickId: false,
			},
			{
				siteId,
				type: "event",
				name: "",
				receivedAt: at,
				properties: {},
				hostname: null,
				path: null,
				params: {},
				hasClickId: false,
			},
			{
				siteId,
				type: "event",
				name: "x".repeat(121),
				receivedAt: at,
				properties: {},
				hostname: null,
				path: null,
				params: {},
				hasClickId: false,
			},
			{
				siteId: "00000000-0000-4000-8000-000000000000",
				type: "pageview",
				name: null,
				receivedAt: at,
				properties: {},
				hostname: null,
				path: null,
				params: {},
				hasClickId: false,
			},
		];
		for (const event of bad) {
			await expect(
				store.insertBatch([event]),
				JSON.stringify(event),
			).rejects.toThrow();
		}
	});

	it("keeps the events of two sites apart in a time series", async () => {
		const { pool } = scratch();
		await pool.query("delete from events");
		const store = new PgEventStore(pool);
		const at = new Date(Date.UTC(2026, 11, 6, 10));
		await store.insertBatch([
			{
				siteId,
				type: "pageview",
				name: null,
				receivedAt: at,
				properties: {},
				hostname: null,
				path: null,
				params: {},
				hasClickId: false,
			},
			{
				siteId: otherSiteId,
				type: "pageview",
				name: null,
				receivedAt: at,
				properties: {},
				hostname: null,
				path: null,
				params: {},
				hasClickId: false,
			},
		]);
		const rows = await pool.query(
			"select site_id, count(*)::int as n from events group by site_id",
		);
		expect(rows.rows.map((r) => [r.site_id, r.n]).sort()).toEqual(
			[
				[siteId, 1],
				[otherSiteId, 1],
			].sort(),
		);
	});

	it("stores hostile property keys and values as data and reads them back byte for byte", async () => {
		const { pool } = scratch();
		await pool.query("delete from events");
		const store = new PgEventStore(pool);
		// JSON.parse makes "__proto__" an own key, as a request body does.
		const others = JSON.stringify({
			'quote"key': 'it\'s "quoted"',
			"back\\slash": "C:\\path\\n and \\u0000 text",
			$1: "$1 and $2",
			"'; drop table events; --": "'); drop table events; --",
			"<img src=x onerror=alert(1)>": "<script>alert(1)</script>",
			"emoji \u{1F600} \u00e9": "line\nbreak\ttab",
			n: 1.5,
			flag: false,
			"": "empty key",
		});
		const hostile = JSON.parse(
			`{"__proto__":"polluted",${others.slice(1)}`,
		) as Record<string, string | number | boolean>;
		expect(Object.hasOwn(hostile, "__proto__")).toBe(true);
		const at = new Date(Date.UTC(2026, 11, 6, 10));
		await store.insertBatch([
			{
				siteId,
				type: "event",
				name: "hostile",
				receivedAt: at,
				properties: hostile,
				hostname: null,
				path: null,
				params: {},
				hasClickId: false,
			},
		]);
		const { rows } = await pool.query(
			"select properties, properties::text as raw from events",
		);
		expect(rows).toHaveLength(1);
		const back = rows[0].properties as Record<string, unknown>;
		expect(Object.keys(back).sort()).toEqual(Object.keys(hostile).sort());
		for (const [key, value] of Object.entries(hostile)) {
			expect(Object.getOwnPropertyDescriptor(back, key)?.value, key).toBe(
				value,
			);
		}
		// The table is still there, and one row went in.
		const count = await pool.query("select count(*)::int as n from events");
		expect(count.rows[0].n).toBe(1);
		expect(Object.getPrototypeOf(back)).toBe(Object.prototype);
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	});

	it("stores an empty object for an event with no properties", async () => {
		const { pool } = scratch();
		await pool.query("delete from events");
		await new PgEventStore(pool).insertBatch([
			{
				siteId,
				type: "pageview",
				name: null,
				receivedAt: new Date(Date.UTC(2026, 11, 6, 10)),
				properties: {},
				hostname: null,
				path: null,
				params: {},
				hasClickId: false,
			},
		]);
		const { rows } = await pool.query("select properties from events");
		expect(rows[0].properties).toEqual({});
	});

	it("rejects an operation that is not built yet, and names it", async () => {
		const store = new PgEventStore(scratch().pool);
		const range = { from: new Date(0), to: new Date() };
		await expect(store.delete(range)).rejects.toBeInstanceOf(
			NotImplementedError,
		);
		await expect(store.delete(range)).rejects.toThrow(/delete/);
	});
});

describe("the Postgres EventStore all-sites page view count", () => {
	it("counts page views, from inclusive to exclusive", async () => {
		const { pool } = scratch();
		await pool.query("delete from events");
		const store = new PgEventStore(pool);
		const at = (minute: number) => new Date(Date.UTC(2026, 11, 6, 10, minute));
		await store.insertBatch([
			{
				siteId,
				type: "pageview",
				name: null,
				receivedAt: at(0),
				properties: {},
				hostname: null,
				path: null,
				params: {},
				hasClickId: false,
			},
			{
				siteId,
				type: "pageview",
				name: null,
				receivedAt: at(5),
				properties: {},
				hostname: null,
				path: null,
				params: {},
				hasClickId: false,
			},
			{
				siteId,
				type: "pageview",
				name: null,
				receivedAt: at(10),
				properties: {},
				hostname: null,
				path: null,
				params: {},
				hasClickId: false,
			},
			{
				siteId,
				type: "event",
				name: "signup",
				receivedAt: at(5),
				properties: {},
				hostname: null,
				path: null,
				params: {},
				hasClickId: false,
			},
		]);
		const counted = await scratch().pool.query(
			"select count(*)::int as n from events where type = 'pageview' and received_at >= $1 and received_at < $2",
			[at(0), at(10)],
		);
		expect(counted.rows[0].n).toBe(2);
	});
});
