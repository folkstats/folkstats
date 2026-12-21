import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { beforeAll, expect, it } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { PgEventStore } from "./pg-event-store.js";
import { PgHistoryStore } from "./pg-history-store.js";
import { PgRevenueStore } from "./pg-revenue-store.js";
import { PgSiteStore } from "./pg-site-store.js";

const scratch = useScratchDatabase();
const zone = "Europe/Oslo";
const day = "2026-03-29";
const plan = "a".repeat(64);
const base = {
	source: "old.test",
	api: "v2",
	zone,
	from: day,
	to: "2026-03-30",
	cutoff: "2026-03-31",
	plan,
};
const page = { report: "page", day };
const slice = { ...page, coverage: "complete", rows: 1, imports: "excluded" };
const traffic = { visitors: 2, pageviews: 4, visits: 3 };
const row = { ...traffic, labels: ["/fern"] };
const chunk = { ...page, index: 0, rows: [row] };
let store: PgHistoryStore;
async function site() {
	const slug = `archive-${randomUUID().slice(0, 8)}`;
	return (
		await new PgSiteStore(scratch().pool).create({
			name: slug,
			slug,
			hostnames: [`${slug}.test`],
			timeZone: zone,
			baseCurrency: "USD",
			settings: {},
		})
	).id;
}
beforeAll(async () => {
	await runMigrations({
		pool: scratch().pool,
		directory: resolve(import.meta.dirname, "../../../../db/migrations"),
	});
	store = new PgHistoryStore(scratch().pool);
});

it("tracks one revision of exact reports without changing native activity", async () => {
	const id = await site();
	const native = new PgEventStore(scratch().pool);
	const query = {
		siteId: id,
		since: new Date("2026-01-01"),
		until: new Date("2026-08-01"),
	};
	const before = await native.liveVisitors(query);
	const nativeRows = async () =>
		(
			await scratch().pool.query(
				`
 select collecting_since,
 (select count(*) from events) as events,
 (select count(*) from sessions) as sessions,
 (select count(*) from identity_links) as links,
 (select count(*) from site_latest_events) as latest,
 (select count(*) from revenue_events) as payments,
 (select jsonb_agg(j) from jobs j) as jobs
 from sites where id=$1`,
				[id],
			)
		).rows[0];
	const initial = await nativeRows();
	const views = [
		{
			...chunk,
			report: "total",
			day: null,
			rows: [{ ...traffic, labels: [] }],
		},
		{ ...chunk, report: "day", rows: [{ ...traffic, labels: [] }] },
		chunk,
		{
			...chunk,
			report: "page_source",
			rows: [{ ...traffic, labels: ["/fern", "Search"] }],
		},
		{
			...chunk,
			report: "page_destination",
			rows: [{ visitors: 1, events: 2, labels: ["/fern", "shop.test/item"] }],
		},
	];
	const revision = await store.begin(id, {
		...base,
		slices: [
			...views.map((v) => ({ ...slice, report: v.report, day: v.day })),
			{ ...slice, report: "country", coverage: "empty", rows: 0 },
			{ ...slice, report: "page_device", coverage: "missing", rows: 0 },
		],
	});
	for (const v of views)
		expect(await store.stage(id, revision, v)).toBe("stored");
	expect(await store.active(id)).toBeNull();
	expect(await store.read(id, revision, page)).toMatchObject({
		rows: [row],
		coverage: "complete",
	});
	await store.activate(id, revision, plan);
	expect(await store.active(id)).toMatchObject({
		...base,
		id: revision,
		version: 1,
	});
	for (const v of views)
		expect(
			(await store.read(id, revision, { report: v.report, day: v.day })).rows,
		).toEqual(v.rows);
	for (const [report, coverage] of [
		["country", "empty"],
		["page_device", "missing"],
		["page_country", "missing"],
	] as const) {
		expect(await store.read(id, revision, { day, report })).toMatchObject({
			coverage,
			rows: [],
		});
	}
	expect(await native.liveVisitors(query)).toEqual(before);
	expect(await nativeRows()).toEqual(initial);
	const measured = await scratch().pool.query(
		`select sum(pg_total_relation_size(oid))::int as bytes from pg_class where relkind='r' and relname like 'history_%'`,
	);
	expect(measured.rows[0].bytes).toBeGreaterThan(0);
	console.log(
		"history fixture, five rows and seven slices, bytes",
		measured.rows[0].bytes,
	);
	// The earliest money falls inside the imported period but before native collection.
	await scratch().pool.query(
		"update sites set collecting_since='2026-04-01' where id=$1",
		[id],
	);
	const payment = await new PgRevenueStore(scratch().pool).record({
		siteId: id,
		provider: "manual",
		providerObjectId: "first",
		type: "payment",
		paymentObjectId: null,
		occurredAt: new Date(day),
		receivedAt: new Date("2026-04-02"),
		amountMinor: 400,
		currency: "USD",
		settledAmountMinor: null,
		settledCurrency: null,
		livemode: true,
		customerRef: null,
		subscriptionRef: null,
		productRef: null,
		userId: "buyer",
	});
	expect(payment.attribution?.state).toBe("before_install");
});

it("retries whole chunks, rejects changes, duplicates and partial activation", async () => {
	const id = await site();
	const rev = await store.begin(id, {
		...base,
		slices: [{ ...slice, rows: 501 }],
	});
	const many = {
		...chunk,
		rows: Array.from({ length: 500 }, (_, i) => ({
			...row,
			labels: [`/p/${i}`],
		})),
	};
	expect(await store.stage(id, rev, many)).toBe("stored");
	expect((await store.read(id, rev, page)).coverage).toBe("partial");
	expect(await store.stage(id, rev, many)).toBe("duplicate");
	await expect(
		store.stage(id, rev, { ...many, rows: many.rows.toReversed() }),
	).rejects.toThrow("conflict");
	await expect(store.activate(id, rev, plan)).rejects.toThrow("incomplete");
	await expect(
		store.stage(id, rev, { ...chunk, index: 1, rows: [many.rows[4]] }),
	).rejects.toThrow("conflict");
	expect(await store.active(id)).toBeNull();
	await store.stage(id, rev, { ...chunk, index: 1 });
	await expect(store.activate(id, rev, "b".repeat(64))).rejects.toThrow(
		"conflict",
	);
	await store.activate(id, rev, plan);
	expect(await store.stage(id, rev, many)).toBe("duplicate");
	expect((await store.read(id, rev, page, 1)).rows).toEqual([row]);
	await expect(store.read(id, rev, page, 2)).rejects.toThrow("invalid");
	const partial = await store.begin(id, {
		...base,
		slices: [{ ...slice, coverage: "partial" }],
	});
	await store.stage(id, partial, chunk);
	expect((await store.read(id, partial, page)).coverage).toBe("partial");
	await expect(store.activate(id, partial, plan)).rejects.toThrow("incomplete");
	expect((await store.active(id))?.id).toBe(rev);
});

it("keeps revisions site-local, replaces a slice, rolls back and removes only inactive revisions", async () => {
	const id = await site(),
		other = await site();
	async function populate(siteId: string) {
		const rev = await store.begin(siteId, { ...base, slices: [slice] });
		await store.stage(siteId, rev, chunk);
		await store.activate(siteId, rev, plan);
		return rev;
	}
	const old = await populate(id),
		second = await populate(other);
	await expect(store.read(other, old, page)).rejects.toThrow("missing");
	await expect(store.stage(other, old, chunk)).rejects.toThrow("missing");
	await expect(store.remove(other, old)).rejects.toThrow("missing");
	const next = await store.begin(id, {
		...base,
		slices: [{ ...slice, rows: 0, coverage: "empty" }],
	});
	await expect(store.rollback(id, old, next)).rejects.toThrow("conflict");
	await store.activate(id, next, plan);
	await expect(store.rollback(id, old, null)).rejects.toThrow("conflict");
	await store.activate(id, next, plan);
	expect((await store.active(id))?.id).toBe(next);
	expect((await store.read(id, next, page)).rows).toEqual([]);
	await expect(store.remove(id, next)).rejects.toThrow("conflict");
	await expect(store.rollback(id, next, second)).rejects.toThrow("missing");
	await store.rollback(id, next, old);
	expect((await store.active(id))?.id).toBe(old);
	await store.remove(id, next);
	await expect(store.read(id, next, page)).rejects.toThrow("missing");
	await store.rollback(id, old, null);
	expect(await store.active(id)).toBeNull();
	expect((await store.active(other))?.id).toBe(second);
	await scratch().pool.query("delete from sites where id=$1", [other]);
	expect(
		(
			await scratch().pool.query(
				`select id from history_datasets where site_id=$1
 union all select dataset_id from history_slices where site_id=$1
 union all select dataset_id from history_chunks where site_id=$1
 union all select dataset_id from history_values where site_id=$1
 union all select dataset_id from history_active where site_id=$1`,
				[other],
			)
		).rows,
	).toEqual([]);
});

it("serializes concurrent activation and rejects a stale revision even after rollback", async () => {
	const id = await site();
	const staged = async () => {
		const rev = await store.begin(id, { ...base, slices: [slice] });
		await store.stage(id, rev, chunk);
		return rev;
	};
	const [a, b] = await Promise.all([staged(), staged()]);
	const results = await Promise.allSettled(
		[a, b].map((rev) => store.activate(id, rev, plan)),
	);
	expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
	const current = (await store.active(id))?.id;
	expect([a, b]).toContain(current);
	if (!current) throw new Error("Missing active dataset");
	await store.rollback(id, current, null);
	await expect(store.activate(id, current === a ? b : a, plan)).rejects.toThrow(
		"conflict",
	);
});

it("refuses archived sites and hides historical days after reporting-zone changes", async () => {
	const id = await site();
	const rev = await store.begin(id, { ...base, slices: [slice] });
	await store.stage(id, rev, chunk);
	await store.activate(id, rev, plan);
	await scratch().pool.query("update sites set time_zone='UTC' where id=$1", [
		id,
	]);
	expect(await store.active(id)).toBeNull();
	await expect(store.read(id, rev, page)).rejects.toThrow("zone");
	await expect(store.begin(id, { ...base, slices: [slice] })).rejects.toThrow(
		"zone",
	);
	await store.rollback(id, rev, null);
	const fresh = await store.begin(id, {
		...base,
		zone: "UTC",
		slices: [slice],
	});
	await store.stage(id, fresh, chunk);
	await store.activate(id, fresh, plan);
	await expect(store.rollback(id, fresh, rev)).rejects.toThrow("zone");
	expect((await store.active(id))?.id).toBe(fresh);
	await store.remove(id, rev);
	await scratch().pool.query("update sites set archived_at=now() where id=$1", [
		id,
	]);
	await expect(
		store.begin(id, { ...base, zone: "UTC", slices: [slice] }),
	).rejects.toThrow("missing");
});

it("bounds dates, row counts, dimension order, metrics, duplicate slices and chunk size", async () => {
	const id = await site();
	for (const bad of [
		{ from: "2026-02-30" },
		{
			from: "2026-03-01",
			slices: Array.from({ length: 21 }, (_, index) => ({
				...slice,
				day: `2026-03-${String(index + 1).padStart(2, "0")}`,
				rows: 100000,
			})),
		},

		{ cutoff: day },
		{ cutoff: "2127-03-30" },
		{ from: "2026-03-30" },
		{ slices: [{ ...slice, day: base.cutoff }] },
		{ slices: [{ ...slice, report: "visitor_id" }] },
		{ to: "2127-03-29", cutoff: "2127-03-30" },
		{ source: "old.test/path" },
		{ slices: [slice, slice] },
		{ slices: [{ ...slice, day: null }] },
		{ slices: [{ ...slice, report: "total", day: null, rows: 2 }] },
		{ slices: [{ ...slice, rows: 100001 }] },
		{ slices: [{ ...slice, rows: 0 }] },
	]) {
		await expect(
			store.begin(id, { ...base, slices: [slice], ...bad }),
		).rejects.toThrow("invalid");
	}
	const revision = await store.begin(id, { ...base, slices: [slice] });
	await expect(
		store.stage(id, revision, { ...chunk, rows: [row, row] }),
	).rejects.toThrow("invalid");
	for (const bad of [
		{ events: 2 },
		{ visitors: -1 },
		{ visitors: Number.MAX_SAFE_INTEGER + 1 },
		{ visits: 1.5 },
		{ labels: ["Search", "/fern"] },
		{ labels: ["/fern", "Search"] },
		{ labels: ["Search"] },
		{ labels: [] },
	]) {
		await expect(
			store.stage(id, revision, { ...chunk, rows: [{ ...row, ...bad }] }),
		).rejects.toThrow("invalid");
	}
	await expect(
		store.stage(id, revision, { ...chunk, rows: Array(501).fill(row) }),
	).rejects.toThrow("invalid");
	await expect(
		store.stage(id, revision, { ...chunk, index: 1 }),
	).rejects.toThrow("invalid");
	await expect(
		store.stage(id, revision, { ...chunk, day: base.to }),
	).rejects.toThrow("missing");
});
