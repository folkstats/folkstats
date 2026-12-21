import { resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { stopAutovacuum, vacuumForPlans } from "../testing/vacuum.js";
import { PgEventStore } from "./pg-event-store.js";
import { PgSiteStore } from "./pg-site-store.js";

/**
 * The plan of the count a traffic rule's share is measured against (#114,
 * recheck). It counts a site's stored events over a range, every origin but
 * `server`, so the page requests a site's server reports (#89) count, as the
 * rules judge them too. Written with `origin <> 'server'` or `origin = 'browser'` it
 * reads the rows themselves, because `origin` is in no index: the recheck
 * measured about 29,500 buffers a call on 2 million demo events. Written as
 * the count over the site and the time minus the count of server events, each
 * is an index-only scan, the first on the covering index by site and time and
 * the second on the partial index of server events, and no row is read from
 * the table once it is vacuumed.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

// The site is a small part of an install, as one site of many is, so a
// plan that reads the whole partition is never the cheap one by accident.
const BROWSER_EVENTS = 30_000;
const SERVER_EVENTS = 4_000;
// Page requests a site's server reported (#89), which a rule judges too, so
// they are counted. They have a visitor and a session, as the table needs.
const REQUEST_EVENTS = 6_000;
const OTHER_EVENTS = 200_000;
/**
 * The most buffers the count may touch (#273, recheck). It reads the site's
 * entries of the range in three indexes, about 40,000 short index tuples,
 * which measured 307 buffers on 2026-12-11. A form that keeps the time in
 * the index but not the site read 3,044, because it walks the other site's
 * 200,000 rows of the same partition. The bound is a choice, about three
 * times the measure, so a change of page layout does not trip it.
 */
const MAX_BUFFERS = 1_000;

let pool: pg.Pool;
let store: PgEventStore;
let siteId: string;
let from: Date;
let to: Date;
const seen: { text: string; values: unknown[] }[] = [];

interface PlanNode {
	"Node Type": string;
	"Relation Name"?: string;
	"Index Name"?: string;
	"Heap Fetches"?: number;
	"Rows Removed by Filter"?: number;
	"Index Cond"?: string;
	Filter?: string;
	"Shared Hit Blocks"?: number;
	"Shared Read Blocks"?: number;
	Plans?: PlanNode[];
}

function nodes(root: PlanNode): PlanNode[] {
	return [root, ...(root.Plans ?? []).flatMap(nodes)];
}

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	const sites = new PgSiteStore(scratch().pool);
	const base = { timeZone: "UTC", baseCurrency: "USD", settings: {} };
	const site = await sites.create({
		...base,
		slug: "counted",
		name: "Counted",
		hostnames: ["counted.test"],
	});
	const other = await sites.create({
		...base,
		slug: "other",
		name: "Other",
		hostnames: ["other.test"],
	});
	siteId = site.id;
	// A fixed range of ten days, so the test reads no clock.
	from = new Date("2026-11-01T00:00:00.000Z");
	to = new Date("2026-11-11T00:00:00.000Z");
	await new PgEventStore(scratch().pool).ensurePartitions(
		new Date("2026-10-30T00:00:00.000Z"),
		new Date("2026-11-13T00:00:00.000Z"),
	);
	// Vacuumed before the count's plan is read, with every page all-visible,
	// so the index-only scans fetch no row from the table (#276).
	await stopAutovacuum(scratch().pool, ["events"]);
	const span = to.getTime() - from.getTime();
	const insert = (
		id: string,
		origin: "browser" | "server" | "request",
		count: number,
		start: Date,
		within = span,
	) =>
		scratch().pool.query(
			`insert into events (received_at, site_id, type, name, origin, user_id, visitor_id, session_id)
			 select $1::timestamptz + make_interval(secs => (g::bigint * $4::bigint / $3::int) / 1000.0),
				$2::uuid, 'event', 'e', $5::text,
				case when $5::text = 'server' then 'acct' else null end,
				case when $5::text = 'request' then decode(md5(g::text), 'hex') else null end,
				case when $5::text = 'request' then gen_random_uuid() else null end
			 from generate_series(0, $3::int - 1) g`,
			[start, id, count, within, origin],
		);
	await insert(siteId, "browser", BROWSER_EVENTS, from);
	await insert(siteId, "server", SERVER_EVENTS, from);
	await insert(siteId, "request", REQUEST_EVENTS, from);
	await insert(other.id, "browser", OTHER_EVENTS, from);
	// Events of the site outside the range, which the count leaves out.
	await insert(
		siteId,
		"browser",
		500,
		new Date("2026-10-30T00:00:00.000Z"),
		86_400_000,
	);
	await vacuumForPlans(scratch().pool, ["events"]);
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
	await pool.end();
});

describe("the count a rule's share is measured against", () => {
	it("is exact, and reads indexes only, with no row fetched from the table", async () => {
		seen.length = 0;
		const count = await store.countJudgedEvents({ siteId, from, to });
		// Every origin but `server`: the browser's and the reported requests'.
		// Beside it the browser's alone (#273), from the same statement.
		expect(count).toEqual({
			judged: BROWSER_EVENTS + REQUEST_EVENTS,
			browser: BROWSER_EVENTS,
			declared: 0,
		});
		const statements = seen.filter((s) => /from events/.test(s.text));
		expect(statements).toHaveLength(1);
		const statement = statements[0] as { text: string; values: unknown[] };
		const explained = await scratch().pool.query(
			`explain (analyze, buffers, format json) ${statement.text}`,
			statement.values,
		);
		const root = (explained.rows[0]["QUERY PLAN"] as { Plan: PlanNode }[])[0]
			?.Plan as PlanNode;
		const all = nodes(root);
		const shape = all
			.map((n) =>
				[n["Node Type"], n["Relation Name"], n["Index Name"]]
					.filter(Boolean)
					.join(" "),
			)
			.join(" | ");
		for (const node of all) {
			expect(node["Node Type"], shape).not.toBe("Seq Scan");
			expect(node["Node Type"], shape).not.toBe("Bitmap Heap Scan");
			expect(node["Node Type"], shape).not.toBe("Index Scan");
		}
		const fetched = all.reduce((sum, n) => sum + (n["Heap Fetches"] ?? 0), 0);
		expect(fetched, shape).toBe(0);
		const removed = all.reduce(
			(sum, n) => sum + (n["Rows Removed by Filter"] ?? 0),
			0,
		);
		expect(removed, shape).toBe(0);
		expect(
			all.some((n) => n["Node Type"] === "Index Only Scan"),
			shape,
		).toBe(true);
		// The time is a condition of each index scan, never a filter after it
		// (#273, recheck), so a scan reads only the range.
		for (const node of all.filter(
			(n) => n["Node Type"] === "Index Only Scan",
		)) {
			expect(node["Index Cond"] ?? "", shape).toContain("received_at");
			expect(node.Filter, shape).toBeUndefined();
		}
		const buffers =
			(root["Shared Hit Blocks"] ?? 0) + (root["Shared Read Blocks"] ?? 0);
		expect(buffers, shape).toBeLessThan(MAX_BUFFERS);
	});
});
