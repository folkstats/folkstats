import { resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { PgEventStore } from "./pg-event-store.js";
import { PgSiteStore } from "./pg-site-store.js";

/**
 * The plan of the statement that counts the rows that break the session
 * invariants of one site (#185), on a real Postgres with enough rows that a
 * wrong plan shows.
 *
 * Site `small` has a few thousand sessions, their events and some server
 * events. Site `big` has twenty times as many, in the same partition and the
 * same range of time. The statement must read the rows of `small` only, each
 * table through an index that starts with the site, so the cost of the check
 * is bounded by the site's own rows and another site's traffic adds nothing.
 * A statement that reads `big`'s rows reads more rows than `small` holds, and
 * the count below fails.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

const SMALL_SESSIONS = 3_000;
const SMALL_SERVER_EVENTS = 500;
const BIG_SESSIONS = 60_000;
const EVENTS_PER_SESSION = 3;

let store: PgEventStore;
let smallId: string;
const seen: { text: string; values: unknown[] }[] = [];
let spyPool: pg.Pool;

interface PlanNode {
	"Node Type": string;
	"Relation Name"?: string;
	"Index Name"?: string;
	"Actual Rows"?: number;
	"Actual Loops"?: number;
	"Rows Removed by Filter"?: number;
	"Rows Removed by Index Recheck"?: number;
	Plans?: PlanNode[];
}

const nodes = (root: PlanNode): PlanNode[] => [
	root,
	...(root.Plans ?? []).flatMap(nodes),
];

/** Sessions of a site, each with its events inside its time, under one visitor id. */
async function fill(siteId: string, sessions: number, base: Date) {
	const pool = scratch().pool;
	await pool.query(
		`insert into sessions (id, site_id, visitor_id, started_at, last_activity_at, pageviews, events, duration_seconds, bounce)
		 select md5($1::text || g)::uuid, $1::uuid, decode(md5('v' || g), 'hex'),
			$2::timestamptz - make_interval(secs => g * 10), $2::timestamptz - make_interval(secs => g * 10) + interval '2 minutes',
			$3::int, $3::int, 120, false
		 from generate_series(1, $4::int) g`,
		[siteId, base, EVENTS_PER_SESSION, sessions],
	);
	await pool.query(
		`insert into events (received_at, type, site_id, visitor_id, session_id, origin)
		 select $2::timestamptz - make_interval(secs => g * 10) + make_interval(secs => k * 60),
			'pageview', $1::uuid, decode(md5('v' || g), 'hex'), md5($1::text || g)::uuid, 'browser'
		 from generate_series(1, $4::int) g, generate_series(0, $3::int - 1) k`,
		[siteId, base, EVENTS_PER_SESSION, sessions],
	);
}

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	const sites = new PgSiteStore(scratch().pool);
	const base = { timeZone: "UTC", baseCurrency: "USD", settings: {} };
	const small = await sites.create({
		...base,
		slug: "small",
		name: "Small",
		hostnames: ["small.test"],
	});
	const big = await sites.create({
		...base,
		slug: "big",
		name: "Big",
		hostnames: ["big.test"],
	});
	smallId = small.id;
	const now = new Date();
	const monthStart = new Date(
		Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
	);
	await new PgEventStore(scratch().pool).ensurePartitions(
		new Date(monthStart.getTime() - 40 * 86_400_000),
		new Date(now.getTime() + 86_400_000),
	);
	// Every session of both sites lies in the last week, so the two sites
	// share their partitions and their range of time.
	const at = new Date(now.getTime() - 3_600_000);
	await fill(small.id, SMALL_SESSIONS, at);
	await fill(big.id, BIG_SESSIONS, at);
	await scratch().pool.query(
		`insert into events (received_at, site_id, type, name, origin, user_id)
		 select $1::timestamptz - make_interval(secs => g), $2::uuid, 'event', 'job_done', 'server', 'acct'
		 from generate_series(1, $3::int) g`,
		[at, small.id, SMALL_SERVER_EVENTS],
	);
	await scratch().pool.query("analyze events");
	await scratch().pool.query("analyze sessions");
	// One connection whose statements are written down.
	spyPool = new pg.Pool({ connectionString: scratch().url, max: 1 });
	const spy = {
		connect: async () => {
			const client = await spyPool.connect();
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
}, 120_000);

afterAll(async () => {
	await spyPool?.end();
});

/** The plan of a statement, with the settings the store's reads run with. */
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

/** The rows a scan of a table read: those it gave and those it removed. */
const rowsRead = (node: PlanNode) =>
	((node["Actual Rows"] ?? 0) +
		(node["Rows Removed by Filter"] ?? 0) +
		(node["Rows Removed by Index Recheck"] ?? 0)) *
	(node["Actual Loops"] ?? 1);

describe("the count of the rows that break the session invariants", () => {
	it("answers for the one site, with every count 0", async () => {
		const found = await store.sessionInvariants({ siteId: smallId });
		expect(found).toEqual({
			sessions: SMALL_SESSIONS,
			eventVisitorMismatch: 0,
			eventOutsideSession: 0,
			eventWithoutSession: 0,
			sessionWithoutEvents: 0,
		});
	});

	it("reads the rows of the one site only, through indexes that start with the site", async () => {
		seen.length = 0;
		await store.sessionInvariants({ siteId: smallId });
		const statements = seen.filter((s) =>
			/\bfrom (events|sessions)\b/.test(s.text),
		);
		expect(statements.length).toBeGreaterThan(0);
		for (const statement of statements) {
			const all = await planOf(statement.text, statement.values);
			const shape = all
				.map((n) =>
					[n["Node Type"], n["Relation Name"], n["Index Name"]]
						.filter(Boolean)
						.join(" "),
				)
				.join(" | ");
			const scans = all.filter(
				(n) =>
					n["Relation Name"] !== undefined || n["Index Name"] !== undefined,
			);
			expect(scans.length, shape).toBeGreaterThan(0);
			for (const node of scans) {
				// The statement has no range of time, so it visits every month's
				// partition, and an empty one is read whole at no cost. A scan that
				// reads a row goes through an index that starts with the site.
				if (rowsRead(node) > 0) {
					expect(node["Node Type"], shape).not.toMatch(/Seq Scan/);
				}
				expect(node["Index Name"] ?? "", shape).not.toMatch(/_pkey$/);
			}
			// Only the rows of `small` are read. Its events, the server events
			// among them, which a filter removes, and its sessions, which are
			// read twice, once for the join and once for their number. Rows of
			// `big` would be twenty times as many.
			const events = scans
				.filter((n) => n["Relation Name"]?.startsWith("events"))
				.reduce((sum, n) => sum + rowsRead(n), 0);
			const sessions = scans
				.filter((n) => n["Relation Name"] === "sessions")
				.reduce((sum, n) => sum + rowsRead(n), 0);
			expect(events, shape).toBeLessThanOrEqual(
				SMALL_SESSIONS * EVENTS_PER_SESSION + SMALL_SERVER_EVENTS,
			);
			expect(sessions, shape).toBeLessThanOrEqual(2 * SMALL_SESSIONS);
		}
	});
});
