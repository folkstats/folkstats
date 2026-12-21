import { resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { useScratchDatabase } from "../testing/scratch.js";
import type { JourneyPosition, JourneyQuery } from "./event-store.js";
import { PgEventStore } from "./pg-event-store.js";
import { PgSiteStore } from "./pg-site-store.js";

/**
 * The plans of the statements of the journey (#74), on a real Postgres with
 * enough rows that a wrong plan shows. The fixture is the one of
 * `actors-plan.itest.ts`.
 *
 * Site `quiet` has sessions, some linked to users, named events and server
 * events. Site `loud` has three times as many of each, newer than those of
 * `quiet`, and the same user ids with its own prefix. The statistics are the
 * ones autovacuum leaves. A plan that walks a table whole, by time alone, or
 * by a partition's primary key, reads the rows of `loud` too. Each statement
 * must read the rows of `quiet` only, through an index that starts with the
 * site: the session headers, the steps, the server events, the shared mark
 * and the money (#210). Each site has money of three kinds, a payment in one
 * session in ten named by its checkout session, payments of the users by
 * their account id, and a refund of half of those that names nothing else.
 * Money of one user is a few dozen rows of thousands, so a statement that
 * reads the site's money by time and keeps the user's fails the count of
 * rows removed below.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

const QUIET_SESSIONS = 20_000;
const LOUD_SESSIONS = 60_000;
const DAY = 86_400_000;
/** A custom event name that every session sends (see `fill`). */
const COMMON = "page_ready";

let pool: pg.Pool;
let store: PgEventStore;
let quietId: string;
const seen: { text: string; values: unknown[] }[] = [];
const now = new Date();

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
	// Money (#210). A payment in one session in ten, named by its checkout
	// session and no account.
	await p.query(
		`insert into revenue_events (site_id, provider, provider_object_id, type,
			occurred_at, received_at, amount_minor, currency, livemode, session_id)
		 select s.site_id, 'stripe', 'in_s_' || s.id::text, 'payment',
			s.started_at + interval '1 minute', s.started_at + interval '1 minute',
			4900, 'USD', true, s.id
		 from sessions s where s.site_id = $1::uuid and get_byte(s.visitor_id, 13) % 10 = 0`,
		[siteId],
	);
	// Payments of the users who send server events, by their account id.
	await p.query(
		`insert into revenue_events (site_id, provider, provider_object_id, type,
			occurred_at, received_at, amount_minor, currency, livemode, user_id)
		 select $1::uuid, 'stripe', 'in_u_' || g::text, 'payment',
			$3::timestamptz - make_interval(secs => g * 30),
			$3::timestamptz - make_interval(secs => g * 30),
			1900, 'USD', g % 7 <> 0, $2::text || (g % 50)::text
		 from generate_series(1, $4::int / 10) g`,
		[siteId, prefix, end, count],
	);
	// A refund of every other one, which names only its payment.
	await p.query(
		`insert into revenue_events (site_id, provider, provider_object_id, type,
			payment_object_id, occurred_at, received_at, amount_minor, currency, livemode)
		 select r.site_id, 'stripe', 're_' || r.provider_object_id, 'refund',
			r.provider_object_id, r.occurred_at + interval '1 hour',
			r.occurred_at + interval '1 hour', 900, 'USD', r.livemode
		 from revenue_events r
		 where r.site_id = $1::uuid and r.user_id is not null
			and right(r.provider_object_id, 1) in ('0', '2', '4', '6', '8')`,
		[siteId],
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
	await fill(quiet.id, QUIET_SESSIONS, new Date(now.getTime() - DAY), "q");
	await fill(loud.id, LOUD_SESSIONS, new Date(now.getTime() - 60_000), "l");
	// The statistics autovacuum leaves. It analyzes the tables and the
	// partitions of events, and never the partitioned parent (see
	// `read-settings.itest.ts`).
	const p = scratch().pool;
	await p.query(
		"analyze sessions, identity_links, shared_visitors, revenue_events",
	);
	const parts = await p.query<{ name: string }>(
		`select c.relname as name from pg_inherits i
		 join pg_class c on c.oid = i.inhrelid
		 where i.inhparent = 'events'::regclass`,
	);
	for (const { name } of parts.rows) {
		await p.query(`analyze ${pg.escapeIdentifier(name)}`);
	}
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

const TABLES =
	/^(?:events|sessions|identity_links|shared_visitors|revenue_events)/;

/** Reads every page of a journey and checks the plan of each statement of the first two. */
async function check(actor: JourneyQuery["actor"], limit: number) {
	let after: JourneyPosition | null = null;
	let pages = 0;
	let things = 0;
	do {
		seen.length = 0;
		const result = await store.journey({
			siteId: quietId,
			actor,
			asOf: now,
			livemode: true,
			limit,
			after,
		});
		things += result.items.length;
		after = result.next;
		pages++;
		if (pages > 2) continue;
		const statements = seen.filter((s) => /-- journey\b/.test(s.text));
		expect(statements.length).toBeGreaterThanOrEqual(1);
		// The actor has money, so its statement is read and checked (#210).
		expect(
			statements.some((s) => /-- journey money\b/.test(s.text)),
			"the money statement ran",
		).toBe(true);
		for (const statement of statements) {
			const all = await planOf(statement.text, statement.values);
			const where = shape(all);
			for (const node of all) {
				const relation = node["Relation Name"] ?? "";
				if (!TABLES.test(relation)) continue;
				// A partition with no row, such as next month's, is read by a
				// scan that finds nothing, which costs nothing.
				const read =
					(node["Actual Rows"] ?? 0) + (node["Rows Removed by Filter"] ?? 0);
				if (read > 0) {
					expect(node["Node Type"], where).not.toBe("Seq Scan");
				}
				if (relation.startsWith("events")) {
					expect(node["Index Name"] ?? "", where).not.toMatch(/_pkey$/);
				}
			}
			// No row of `loud` reaches a filter, and one journey reads a few
			// hundred rows at most, not a site.
			const removed = all.reduce(
				(sum, n) =>
					sum + (n["Rows Removed by Filter"] ?? 0) * (n["Actual Loops"] ?? 1),
				0,
			);
			expect(removed, where).toBeLessThan(QUIET_SESSIONS / 10);
			// A user's server events are found by the user, not by reading
			// every server event of the site and keeping the user's (`fill`
			// gives `quiet` one server event for every 100 sessions).
			if (/-- journey server events\b/.test(statement.text)) {
				expect(removed, where).toBeLessThan(QUIET_SESSIONS / 100 / 10);
			}
		}
	} while (after !== null && pages < 50);
	expect(after).toBeNull();
	expect(things).toBeGreaterThan(0);
}

/** A user of `quiet` with linked sessions and server events, and a visitor with sessions of its own. */
async function busiest() {
	const p = scratch().pool;
	const user = await p.query<{ user_id: string }>(
		`select e.user_id from events e
		 where e.site_id = $1 and e.origin = 'server'
			and e.user_id in (select user_id from identity_links where site_id = $1)
		 group by e.user_id order by count(*) desc limit 1`,
		[quietId],
	);
	// A visitor id that is not shared and has money, so its money is read.
	const visitor = await p.query<{ visitor_id: Buffer }>(
		`select s.visitor_id from sessions s
		 where s.site_id = $1
			and not exists (select 1 from identity_links l where l.session_id = s.id)
			and not exists (select 1 from shared_visitors v
				where v.site_id = s.site_id and v.visitor_id = s.visitor_id)
			and exists (select 1 from revenue_events r
				where r.site_id = s.site_id and r.session_id = s.id)
		 group by s.visitor_id order by count(*) desc limit 1`,
		[quietId],
	);
	return {
		user: user.rows[0]?.user_id as string,
		visitor: visitor.rows[0]?.visitor_id as Buffer,
	};
}

describe("the plans of the journey", () => {
	it("read a user's sessions, steps, server events and money of the one site through its own indexes", async () => {
		const { user } = await busiest();
		expect(user).toMatch(/^q/);
		await check({ type: "user", userId: user }, 5);
	});

	it("read a visitor's sessions, steps, shared mark and money the same way", async () => {
		const { visitor } = await busiest();
		await check({ type: "visitor", visitorId: visitor }, 3);
	});
});
