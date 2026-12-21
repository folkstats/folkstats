import { resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { silence } from "../db/pool.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { stopAutovacuum, vacuumForPlans } from "../testing/vacuum.js";
import type { ActorListQuery } from "./event-store.js";
import { PgEventStore } from "./pg-event-store.js";
import { PgSiteStore } from "./pg-site-store.js";

/**
 * The plans of the statements of the actors list (#68), on a real Postgres
 * with enough rows that a wrong plan shows.
 *
 * Site `quiet` has sessions, some linked to users, named events and server
 * events. Site `loud` has three times as many of each, newer than those of
 * `quiet`. The statistics and the visibility map are the ones autovacuum
 * leaves on tables that were only written to. A vacuum and an analyze of each
 * table and partition make them before any plan is read, and a check that
 * they hold stops the file before the plans (#207, #276). A plan that walks a table
 * whole, by time alone, or by a partition's primary key, reads the rows of
 * `loud` too. Each statement must read the rows of `quiet` only,
 * through an index that starts with the site: the grouping of the sessions in
 * the range, the server actors, the `has_event` filter, and the first source
 * and the shared mark of the rows of the page.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

const QUIET_SESSIONS = 20_000;
const LOUD_SESSIONS = 60_000;
const DAY = 86_400_000;
/** A custom event name that every session sends (see `fill`). */
const COMMON = "page_ready";
/** The tables `fill` writes, vacuumed before any plan is read. */
const FILLED = ["sessions", "identity_links", "shared_visitors", "events"];

let pool: pg.Pool;
let store: PgEventStore;
let quietId: string;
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

/** Sessions of one site over the last five days, each with one page view and some with `signup`. */
async function fill(siteId: string, count: number, end: Date, prefix: string) {
	const p = scratch().pool;
	await p.query(
		`insert into sessions (id, site_id, visitor_id, started_at, last_activity_at,
			entry_page, exit_page, pageviews, events, duration_seconds, bounce,
			channel, source, landing_page, rules_version)
		 select gen_random_uuid(), $1::uuid,
			decode(lpad(to_hex(g % ($2::int / 2)), 32, '0'), 'hex'),
			$3::timestamptz - make_interval(secs => g * (432000.0 / $2::int)),
			$3::timestamptz - make_interval(secs => g * (432000.0 / $2::int)) + interval '1 minute',
			'/', '/', 1, 1, 60, true,
			(array['direct','search','social','referral'])[1 + g % 4], 'src', '/', 1
		 from generate_series(1, $2::int) g`,
		[siteId, count, end],
	);
	await p.query(
		`insert into events (received_at, site_id, type, name, origin, visitor_id, session_id, hostname, path)
		 select s.started_at, s.site_id, 'pageview', null, 'browser', s.visitor_id, s.id, 'x.test', '/'
		 from sessions s where s.site_id = $1::uuid`,
		[siteId],
	);
	await p.query(
		`insert into events (received_at, site_id, type, name, origin, visitor_id, session_id, hostname, path)
		 select s.started_at + interval '10 seconds', s.site_id, 'event', 'signup', 'browser', s.visitor_id, s.id, 'x.test', '/'
		 from sessions s where s.site_id = $1::uuid and get_byte(s.visitor_id, 15) % 10 = 0`,
		[siteId],
	);
	// A custom event as common as the page view, in every session. A page
	// view itself has no name, so a common name is a custom one like this.
	await p.query(
		`insert into events (received_at, site_id, type, name, origin, visitor_id, session_id, hostname, path)
		 select s.started_at + interval '5 seconds', s.site_id, 'event', '${COMMON}', 'browser', s.visitor_id, s.id, 'x.test', '/'
		 from sessions s where s.site_id = $1::uuid`,
		[siteId],
	);
	// One session in twenty is linked to one of 500 users.
	await p.query(
		`insert into identity_links (session_id, site_id, visitor_id, user_id, linked_at, proof)
		 select s.id, s.site_id, s.visitor_id, $2::text || (get_byte(s.visitor_id, 15) % 500)::text,
			s.started_at, 'backend'
		 from sessions s where s.site_id = $1::uuid and get_byte(s.visitor_id, 14) % 20 = 0`,
		[siteId, prefix],
	);
	await p.query(
		`insert into shared_visitors (site_id, visitor_id, marked_at)
		 select s.site_id, s.visitor_id, min(s.started_at)
		 from sessions s where s.site_id = $1::uuid and get_byte(s.visitor_id, 15) % 10 = 7
		 group by 1, 2`,
		[siteId],
	);
	await p.query(
		`insert into events (received_at, site_id, type, name, origin, user_id)
		 select $3::timestamptz - make_interval(secs => g * 20), $1::uuid, 'event', 'api_call', 'server', $2::text || (g % 50)::text
		 from generate_series(1, $4::int / 100) g`,
		[siteId, prefix, end, count],
	);
}

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	const sites = new PgSiteStore(scratch().pool);
	const base = { timeZone: "UTC", baseCurrency: "USD", settings: {} };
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
	await new PgEventStore(scratch().pool).ensurePartitions(
		new Date(now.getTime() - 10 * DAY),
		new Date(now.getTime() + DAY),
	);
	// Before the rows are written, so no autovacuum worker analyzes these
	// tables while the vacuum below runs (#276).
	await stopAutovacuum(scratch().pool, FILLED);
	await fill(quiet.id, QUIET_SESSIONS, new Date(now.getTime() - DAY), "q");
	await fill(loud.id, LOUD_SESSIONS, new Date(now.getTime() - 60_000), "l");
	// What autovacuum leaves on tables that were only written to. It vacuums
	// and analyzes the tables and the partitions of events, and never analyzes
	// the partitioned parent (see `read-settings.itest.ts`). The vacuum
	// matters as much as the statistics (#207). The index of the sessions by
	// site and start holds every column the list reads, and the planner
	// prefers it to a sequential scan of `sessions` only when the visibility
	// map marks its pages all-visible. `vacuumForPlans` makes that state and
	// fails here, and not later as a wrong plan, when it cannot (#276).
	await vacuumForPlans(scratch().pool, FILLED);
	pool = new pg.Pool({ connectionString: scratch().url, max: 1 });
	silence(pool);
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
		// The settings the store's reads run with.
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

const TABLES = /^(?:events|sessions|identity_links|shared_visitors)/;

/** Runs the list and checks the plan of each of its statements. */
async function check(over: Partial<ActorListQuery>) {
	seen.length = 0;
	const result = await store.listActors({
		siteId: quietId,
		timeZone: "UTC",
		range: { startDate: day(-7), endDate: day(1) },
		asOf: now,
		filters: [],
		hasEvent: null,
		identified: null,
		sort: "last_seen",
		direction: "desc",
		limit: 25,
		after: null,
		...over,
	});
	expect(result.rows.length).toBeGreaterThan(0);
	const statements = seen.filter((s) => /-- actors\b/.test(s.text));
	expect(statements.length).toBeGreaterThanOrEqual(1);
	for (const statement of statements) {
		const all = await planOf(statement.text, statement.values);
		const where = shape(all);
		for (const node of all) {
			const relation = node["Relation Name"] ?? "";
			if (!TABLES.test(relation)) continue;
			// Never a whole table, and never an event partition's primary key, which
			// is by time alone.
			expect(node["Node Type"], where).not.toBe("Seq Scan");
			if (relation.startsWith("events")) {
				expect(node["Index Name"] ?? "", where).not.toMatch(/_pkey$/);
			}
		}
		// No row of `loud` reaches a filter. Each scan removes at most what
		// `quiet` holds, so the bound is a multiple of its rows and far below
		// the rows of `loud`.
		const removed = all.reduce(
			(sum, n) =>
				sum + (n["Rows Removed by Filter"] ?? 0) * (n["Actual Loops"] ?? 1),
			0,
		);
		expect(removed, where).toBeLessThan(LOUD_SESSIONS);
		// No node does work that grows with the groups times the events, as a
		// subquery read again for each group would (#68). With an event every
		// session sends, that is about 10,000 groups times 20,000 events. The
		// planned semi-join reads the events once and hashes them.
		for (const node of all) {
			const handled = (node["Actual Rows"] ?? 0) * (node["Actual Loops"] ?? 1);
			expect(handled, `${node["Node Type"]} in ${where}`).toBeLessThan(
				10 * QUIET_SESSIONS,
			);
		}
	}
	return result;
}

describe("the plans of the actors list", () => {
	it("group the sessions and the server events of the one site through its own indexes", async () => {
		await check({});
	});

	it("sorted by sessions, and with a session filter", async () => {
		await check({
			sort: "sessions",
			filters: [
				{
					dimension: "channel",
					propertyKey: null,
					operator: "eq",
					values: ["search"],
				},
			],
		});
	});

	it("with an event, and identified only", async () => {
		await check({ hasEvent: "signup" });
		// An event every session sends. The filter's subquery then covers
		// every session of the range, and must still be read once.
		await check({ hasEvent: COMMON });
		await check({ identified: true });
		await check({ identified: false });
	});
});

it("keeps a failed query observable after an idle pool error (#600)", async () => {
	pool.emit("error", new Error("simulated idle error"));
	await expect(pool.query("select 1/0")).rejects.toMatchObject({
		code: "22012",
	});
});
