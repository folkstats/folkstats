import { resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { OLD_NEW_CUSTOMER_SQL } from "../testing/revenue-old.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { stopAutovacuum, vacuumForPlans } from "../testing/vacuum.js";
import type { RevenueQuery } from "./event-store.js";
import { PgEventStore } from "./pg-event-store.js";
import { PgSiteStore } from "./pg-site-store.js";

/**
 * The plans of the statements of the revenue reports (#65), on a real
 * Postgres with enough rows that a wrong plan shows.
 *
 * Site `quiet` has 10,000 revenue rows over 400 days, from 2,000 customers
 * and 2,000 accounts, each with many purchases. Site `loud` has 100,000
 * rows, all in the last 30 days and under the same customer ids and account
 * ids, so `quiet` is a small share of the table, as one site among many is.
 * (With one site, a year of its money is most of the table, and a read of
 * the whole table is then the right plan.)
 * Each statement must read the rows of `quiet` only through an index that
 * starts with the site, never a whole table. The lookups of a customer's
 * earlier purchases, which decide a new customer, must each read that
 * customer's rows only. Read for every purchase in the range through the
 * site's rows by time, they would handle about 10,000 rows per purchase.
 *
 * The tables are vacuumed and analyzed first, which is the state autovacuum
 * leaves (see `actors-plan.itest.ts`), and the file stops when a page is
 * left unmarked or a table unanalyzed (#276).
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

const QUIET_ROWS = 10_000;
const LOUD_ROWS = 100_000;
const DAY = 86_400_000;
/**
 * The purchases of the heavy customer, and again of the heavy account, on
 * site `heavy` (review of #65).
 */
const HEAVY_ROWS = 20_000;
/** The tables the fill writes, vacuumed before any plan is read. */
const FILLED = ["revenue_events", "customers"];

let pool: pg.Pool;
let store: PgEventStore;
let quietId: string;
let heavyId: string;
const seen: { text: string; values: unknown[] }[] = [];
const now = new Date();
const day = (offset: number) =>
	new Date(now.getTime() + offset * DAY).toISOString().slice(0, 10);

interface PlanNode {
	"Node Type": string;
	"Relation Name"?: string;
	"Index Name"?: string;
	"Rows Removed by Filter"?: number;
	"Actual Rows"?: number;
	"Actual Loops"?: number;
	Plans?: PlanNode[];
}

function nodes(root: PlanNode): PlanNode[] {
	return [root, ...(root.Plans ?? []).flatMap(nodes)];
}

/**
 * Revenue rows of one site, spread over `days` before `end`. Most are
 * payments and renewals, one in ten a refund. Every row names one of 2,000
 * customers, and every second row one of 2,000 accounts.
 */
async function fill(siteId: string, count: number, end: Date, days: number) {
	const p = scratch().pool;
	await p.query(
		`insert into customers (site_id, provider, livemode, customer_ref, first_seen_at)
		 select $1::uuid, 'billing', true, 'cus_' || g, $2::timestamptz - make_interval(days => $3::int)
		 from generate_series(0, 1999) g`,
		[siteId, end, days],
	);
	await p.query(
		`insert into revenue_events (site_id, provider, provider_object_id, type,
			payment_object_id, occurred_at, received_at, amount_minor, currency,
			livemode, customer_ref, user_id, attribution_state, attribution_basis,
			attributed_at, first_channel, first_source, last_channel, last_source)
		 select $1::uuid, 'billing', 'obj_' || g,
			case when g % 10 = 0 then 'refund' when g % 3 = 0 then 'renewal' else 'payment' end,
			case when g % 10 = 0 then 'obj_' || (g - 1) end,
			$2::timestamptz - make_interval(secs => g * ($3::int * 86400.0 / $4::int)),
			$2::timestamptz - make_interval(secs => g * ($3::int * 86400.0 / $4::int)),
			1000 + g % 500, case when g % 4 = 0 then 'USD' else 'EUR' end,
			true, 'cus_' || (g % 2000),
			case when g % 2 = 0 then 'u_' || (g % 2000) end,
			'attributed', 'user',
			$2::timestamptz,
			(array['direct','search','social','referral'])[1 + g % 4], 'src' || (g % 50),
			(array['direct','search','social','referral'])[1 + g % 4], 'src' || (g % 50)
		 from generate_series(1, $4::int) g`,
		[siteId, end, days, count],
	);
}

/**
 * One customer id with HEAVY_ROWS purchases and one account id with as many,
 * over the last 360 days, written newest first, which is the order a backfill
 * from a provider's list of payments gives. So the heap holds each one's
 * purchases from the newest to the oldest.
 */
async function heavyFill(siteId: string, end: Date) {
	const p = scratch().pool;
	await p.query(
		`insert into customers (site_id, provider, livemode, customer_ref, first_seen_at)
		 values ($1::uuid, 'billing', true, 'cus_heavy', $2::timestamptz - interval '360 days')`,
		[siteId, end],
	);
	for (const [kind, customer, user] of [
		["c", "cus_heavy", null],
		["u", null, "u_heavy"],
	] as const) {
		await p.query(
			`insert into revenue_events (site_id, provider, provider_object_id, type,
				occurred_at, received_at, amount_minor, currency, livemode,
				customer_ref, user_id)
			 select $1::uuid, 'billing', $2::text || g, 'renewal',
				$3::timestamptz - make_interval(secs => g * (360 * 86400.0 / $4::int)),
				$3::timestamptz, 1000, 'EUR', true, $5::text, $6::text
			 from generate_series(1, $4::int) g order by g`,
			[siteId, `heavy_${kind}_`, end, HEAVY_ROWS, customer, user],
		);
	}
}

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	await stopAutovacuum(scratch().pool, FILLED);
	const sites = new PgSiteStore(scratch().pool);
	const base = { timeZone: "UTC", baseCurrency: "EUR", settings: {} };
	const quiet = await sites.create({
		...base,
		slug: "quiet",
		name: "Quiet",
		hostnames: ["quiet.test"],
	});
	const loud = await sites.create({
		...base,
		slug: "loud",
		name: "Loud",
		hostnames: ["loud.test"],
	});
	quietId = quiet.id;
	await fill(quiet.id, QUIET_ROWS, new Date(now.getTime() - DAY), 400);
	await fill(loud.id, LOUD_ROWS, new Date(now.getTime() - 60_000), 30);
	const heavy = await sites.create({
		...base,
		slug: "heavy",
		name: "Heavy",
		hostnames: ["heavy.test"],
	});
	heavyId = heavy.id;
	await heavyFill(heavy.id, new Date(now.getTime() - DAY));
	await vacuumForPlans(scratch().pool, FILLED);
	pool = new pg.Pool({ connectionString: scratch().url, max: 1 });
	const spy = {
		connect: async () => {
			const client = await pool.connect();
			const original = client.query.bind(client) as (
				...args: unknown[]
			) => Promise<unknown>;
			// biome-ignore lint/suspicious/noExplicitAny: wraps the driver's overloads
			(client as any).query = async (...args: unknown[]) => {
				const first = args[0] as { text?: string; values?: unknown[] } | string;
				if (typeof first === "object" && first?.text) {
					seen.push({ text: first.text, values: first.values ?? [] });
				} else if (typeof first === "string") {
					seen.push({ text: first, values: (args[1] as unknown[]) ?? [] });
				}
				return original(...args);
			};
			return client;
		},
		end: async () => {},
	};
	// biome-ignore lint/suspicious/noExplicitAny: the dialect needs only connect and end
	store = new PgEventStore(spy as any);
});

afterAll(async () => {
	await pool?.end();
});

async function planOf(text: string, values: unknown[]): Promise<PlanNode[]> {
	const client = await scratch().pool.connect();
	try {
		await client.query("begin read only");
		await client.query("set local enable_eager_aggregate = off");
		const explained = await client.query(
			`explain (analyze, format json) ${text}`,
			values,
		);
		const root = (explained.rows[0]["QUERY PLAN"] as { Plan: PlanNode }[])[0]
			?.Plan as PlanNode;
		return nodes(root);
	} finally {
		await client.query("rollback");
		client.release();
	}
}

const shape = (all: PlanNode[]) =>
	all
		.map((n) =>
			[n["Node Type"], n["Relation Name"], n["Index Name"]]
				.filter(Boolean)
				.join(" "),
		)
		.join(" | ");

/** Checks the plan of every revenue statement the call made. */
async function check(marker: RegExp) {
	// The driver may pass one statement through its query method twice.
	const statements = [
		...new Map(
			seen.filter((s) => marker.test(s.text)).map((s) => [s.text, s]),
		).values(),
	];
	expect(statements.length).toBe(1);
	for (const statement of statements) {
		const all = await planOf(statement.text, statement.values);
		const where = shape(all);
		const scans = all.filter((n) =>
			(n["Relation Name"] ?? "").startsWith("revenue_events"),
		);
		expect(scans.length, where).toBeGreaterThan(0);
		for (const node of scans) {
			expect(node["Node Type"], where).not.toBe("Seq Scan");
		}
		for (const node of all) {
			if (/Index/.test(node["Node Type"])) {
				expect(node["Index Name"] ?? "", where).toMatch(/^revenue_events_/);
			}
		}
		// No row of `loud` reaches a filter.
		const removed = all.reduce(
			(sum, n) =>
				sum + (n["Rows Removed by Filter"] ?? 0) * (n["Actual Loops"] ?? 1),
			0,
		);
		expect(removed, where).toBeLessThan(LOUD_ROWS);
		// No node handles rows that grow with the purchases of the range times
		// the rows of the site, as a lookup by time instead of by customer would.
		for (const node of all) {
			const handled = (node["Actual Rows"] ?? 0) * (node["Actual Loops"] ?? 1);
			expect(handled, `${node["Node Type"]} in ${where}`).toBeLessThan(
				5 * QUIET_ROWS,
			);
		}
	}
}

const query = (days: number): RevenueQuery => ({
	siteId: quietId,
	timeZone: "UTC",
	range: { startDate: day(-days), endDate: day(1) },
	livemode: true,
	touch: "first",
	filters: [],
	baseCurrency: "EUR",
});

describe("the plans of the revenue reports", () => {
	it("read the totals of 30 days and of a year through the site's own indexes", async () => {
		for (const days of [30, 365]) {
			seen.length = 0;
			const result = await store.revenueTotals(query(days));
			expect(result.figures.purchases).toBeGreaterThan(0);
			await check(/-- revenue totals/);
		}
	});

	it("read a breakdown, and one under a filter, the same way", async () => {
		for (const filters of [
			[],
			[
				{
					dimension: "channel" as const,
					operator: "eq" as const,
					values: ["search"],
				},
			],
		]) {
			seen.length = 0;
			const result = await store.revenueBreakdown({
				...query(365),
				filters,
				dimension: "source",
				limit: 25,
				offset: 0,
			});
			expect(result.rows.length).toBeGreaterThan(0);
			await check(/-- revenue breakdown/);
		}
	});

	it("read a series by day over a year, and by hour over a month, the same way (#285)", async () => {
		for (const [days, interval] of [
			[365, "day"],
			[30, "hour"],
		] as const) {
			seen.length = 0;
			const result = await store.revenueSeries({ ...query(days), interval });
			expect(result.points.length).toBeGreaterThan(days);
			await check(/-- revenue series/);
		}
	});
});

/**
 * The most rows one lookup of earlier purchases read, over all its loops: the
 * rows it gave and the rows its filter removed, so a scan that walks entries
 * to find one counts every entry it walked. Only the scans of the indexes of
 * a customer's or an account's money are lookups. The read of the range
 * itself is held by the tests above.
 */
const lookups = (all: PlanNode[]) =>
	Math.max(
		0,
		...all
			.filter((n) =>
				/^revenue_events_(?:customer|user)/.test(n["Index Name"] ?? ""),
			)
			.map(
				(n) =>
					((n["Actual Rows"] ?? 0) + (n["Rows Removed by Filter"] ?? 0)) *
					(n["Actual Loops"] ?? 1),
			),
	);

describe("one customer and one account with thousands of purchases, stored newest first", () => {
	// Each lookup is one probe for each purchase of the range, so it reads
	// about one row for each. A walk of the customer's newer purchases for
	// each purchase reads millions.
	const BOUND = 3 * HEAVY_ROWS;

	it("decides the new customers of a year with work that grows with the purchases, not their square", async () => {
		seen.length = 0;
		const result = await store.revenueTotals({
			...query(365),
			siteId: heavyId,
		});
		expect(result.figures.purchases).toBe(2 * HEAVY_ROWS);
		expect(result.figures.newCustomers).toBe(2);
		const statement = seen.find((s) => /-- revenue totals/.test(s.text));
		if (statement === undefined) throw new Error("No statement was seen.");
		const all = await planOf(statement.text, statement.values);
		const read = lookups(all);
		expect(read, shape(all)).toBeGreaterThan(0);
		expect(read, shape(all)).toBeLessThan(BOUND);
	});

	it("decides them in a series by day over a year with the same work (#285)", async () => {
		seen.length = 0;
		const result = await store.revenueSeries({
			...query(365),
			siteId: heavyId,
			interval: "day",
		});
		const sum = (
			pick: (n: { purchases: number; newCustomers: number }) => number,
		) => result.points.reduce((n, point) => n + pick(point.figures), 0);
		expect(sum((f) => f.purchases)).toBe(2 * HEAVY_ROWS);
		expect(sum((f) => f.newCustomers)).toBe(2);
		const statement = seen.find((s) => /-- revenue series/.test(s.text));
		if (statement === undefined) throw new Error("No statement was seen.");
		const all = await planOf(statement.text, statement.values);
		const read = lookups(all);
		expect(read, shape(all)).toBeGreaterThan(0);
		expect(read, shape(all)).toBeLessThan(BOUND);
	});

	it("is a bound the statement it replaced breaks, with the index it had", async () => {
		// The old statement with the index of a customer's money it read
		// (0020), which has no time in it. The new index is dropped inside a
		// transaction that is rolled back. The oldest week only, where each
		// purchase walks nearly every newer purchase of the customer.
		const client = await scratch().pool.connect();
		try {
			await client.query("begin");
			await client.query("drop index revenue_events_customer_purchase");
			const explained = await client.query(
				`explain (analyze, format json)
				 select count(*) filter (where ${OLD_NEW_CUSTOMER_SQL})
				 from revenue_events r
				 where r.site_id = $1::uuid and r.livemode = true
					and r.customer_ref is not null
					and r.occurred_at < now() - interval '354 days'`,
				[heavyId],
			);
			const root = (explained.rows[0]["QUERY PLAN"] as { Plan: PlanNode }[])[0]
				?.Plan as PlanNode;
			const all = nodes(root);
			expect(lookups(all), shape(all)).toBeGreaterThan(BOUND);
		} finally {
			await client.query("rollback");
			client.release();
		}
	});
});

/**
 * The list of a site's revenue rows (#310). A page is read from the end of
 * the site's range in the index by mode, time and id, backwards, and stops
 * after one row past the page, so it reads a few pages of the index and the
 * heap whatever the size of the range. A page from a cursor deep in the range
 * starts at the cursor's place, which is part of the index's condition, and
 * never walks the rows before it. Neither plan sorts.
 */
describe("the list of revenue rows (#310)", () => {
	/** Buffers of one page, read or hit. A page of 25 rows touches far fewer. */
	const BUFFERS = 200;

	interface BufferNode extends PlanNode {
		"Index Cond"?: string;
		"Scan Direction"?: string;
		"Shared Hit Blocks"?: number;
		"Shared Read Blocks"?: number;
	}

	async function rowsPlan(text: string, values: unknown[]) {
		const client = await scratch().pool.connect();
		try {
			await client.query("begin read only");
			const explained = await client.query(
				`explain (analyze, buffers, format json) ${text}`,
				values,
			);
			const root = (
				explained.rows[0]["QUERY PLAN"] as { Plan: BufferNode }[]
			)[0]?.Plan as BufferNode;
			return { root, all: nodes(root) as BufferNode[] };
		} finally {
			await client.query("rollback");
			client.release();
		}
	}

	async function checkRows() {
		const statements = [
			...new Map(
				seen
					.filter((s) => /-- revenue rows\n/.test(s.text))
					.map((s) => [s.text, s]),
			).values(),
		];
		expect(statements.length).toBe(1);
		const statement = statements[0] as { text: string; values: unknown[] };
		const { root, all } = await rowsPlan(statement.text, statement.values);
		const where = shape(all);
		const scan = all.find(
			(n) => n["Index Name"] === "revenue_events_site_time_id",
		);
		expect(scan, where).toBeDefined();
		expect(scan?.["Scan Direction"], where).toBe("Backward");
		expect(scan?.["Index Cond"] ?? "", where).toMatch(/site_id/);
		expect(scan?.["Index Cond"] ?? "", where).toMatch(/occurred_at/);
		for (const node of all) {
			expect(node["Node Type"], where).not.toMatch(/Sort|Seq Scan/);
		}
		const buffers =
			(root["Shared Hit Blocks"] ?? 0) + (root["Shared Read Blocks"] ?? 0);
		expect(buffers, where).toBeLessThan(BUFFERS);
		return scan as BufferNode;
	}

	const rowsQuery = (after: { at: string; id: string } | null) => ({
		...query(365),
		asOf: now,
		limit: 25,
		after,
	});

	it("reads the first page of a year through the index by time and id, backwards, with no sort", async () => {
		seen.length = 0;
		const result = await store.listRevenueRows(rowsQuery(null));
		expect(result.rows).toHaveLength(25);
		expect(result.hasMore).toBe(true);
		await checkRows();
	});

	it("reads a page 5,000 rows deep from its cursor's place, never the rows before it", async () => {
		const deep = await scratch().pool.query<{ at: string; id: string }>(
			`select ((extract(epoch from occurred_at) * 1000000)::bigint)::text as at, id
			 from revenue_events where site_id = $1::uuid and livemode
			 order by occurred_at desc, id desc offset 5000 limit 1`,
			[quietId],
		);
		const after = deep.rows[0];
		if (after === undefined) throw new Error("The site has too few rows.");
		seen.length = 0;
		const result = await store.listRevenueRows(rowsQuery(after));
		expect(result.rows).toHaveLength(25);
		const scan = await checkRows();
		// The cursor's place is part of the index's condition.
		expect(scan["Index Cond"] ?? "").toMatch(/ROW|\(occurred_at, id\)/);
	});

	it("finds the payments of a page of refunds that name nothing by the money object's key, one probe each (#210)", async () => {
		// The newest 50 rows of `quiet` become refunds that name no user and
		// no session, each of a payment of the fixture, so a page of 50 asks
		// for 50 payments. It is the last test, because it adds rows.
		await scratch().pool.query(
			`insert into revenue_events (site_id, provider, provider_object_id, type,
				payment_object_id, occurred_at, received_at, amount_minor, currency,
				livemode)
			 select $1::uuid, 'billing', 're_plan_' || g, 'refund', 'obj_' || (g * 10 + 2),
				$2::timestamptz - make_interval(secs => g), $2::timestamptz - make_interval(secs => g),
				100, 'EUR', true
			 from generate_series(1, 50) g`,
			[quietId, new Date(now.getTime() - DAY / 2)],
		);
		await scratch().pool.query("analyze revenue_events");
		seen.length = 0;
		const result = await store.listRevenueRows({
			...rowsQuery(null),
			limit: 50,
		});
		expect(result.rows.filter((row) => row.actor !== null)).toHaveLength(50);
		// The payment checks must probe the lifetime rows of these payments
		// through their keys, never read the whole revenue table for this page.
		const checks = seen.find((s) => s.text.includes("-- payment issues"));
		if (!checks) throw new Error("Missing check of the page's payments.");
		const checked = await rowsPlan(checks.text, checks.values);
		for (const index of [
			"revenue_events_payment",
			"revenue_events_money_object",
		]) {
			const probe = checked.all.find((n) => n["Index Name"] === index);
			expect(probe, shape(checked.all)).toBeDefined();
			expect(probe?.["Actual Loops"] ?? 0).toBeLessThanOrEqual(50);
		}
		expect(
			checked.all.some(
				(n) =>
					n["Node Type"] === "Seq Scan" &&
					n["Relation Name"] === "revenue_events",
			),
			shape(checked.all),
		).toBe(false);
		const statements = [
			...new Map(
				seen
					.filter((s) => /-- revenue row payments\n/.test(s.text))
					.map((s) => [s.text, s]),
			).values(),
		];
		expect(statements.length).toBe(1);
		const statement = statements[0] as { text: string; values: unknown[] };
		const { root, all } = await rowsPlan(statement.text, statement.values);
		const where = shape(all);
		const probe = all.find(
			(n) => n["Index Name"] === "revenue_events_money_object",
		);
		expect(probe, where).toBeDefined();
		expect(probe?.["Actual Loops"] ?? 0, where).toBeLessThanOrEqual(50);
		for (const node of all) {
			if ((node["Relation Name"] ?? "").startsWith("revenue_events")) {
				expect(node["Node Type"], where).not.toBe("Seq Scan");
			}
		}
		const buffers =
			(root["Shared Hit Blocks"] ?? 0) + (root["Shared Read Blocks"] ?? 0);
		expect(buffers, where).toBeLessThan(400);
	});
});
