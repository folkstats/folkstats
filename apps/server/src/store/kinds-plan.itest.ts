import { resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../db/migrate.js";
import type { ActorKind, QueryFilter } from "../query/definitions.js";
import { useScratchDatabase } from "../testing/scratch.js";
import type { BreakdownQuery, SeriesQuery } from "./event-store.js";
import { PgEventStore } from "./pg-event-store.js";
import { PgSiteStore } from "./pg-site-store.js";

/**
 * The plans of the report statements with the kind of actor (#249).
 *
 * Site `mixed` has sessions and events of people and, as many again, of
 * crawlers and bots, with events that have no session and server events of
 * an agent. A filler site makes the site a small part of the table. Both
 * are vacuumed, as autovacuum leaves a table that is only written to.
 *
 * Every statement a report sends, in each of its forms, is explained with
 * the rows it really reads. Each index the reports read with a kind is split
 * in two (migration 0036): people in the shape the index had before #249,
 * with `where kind = 'person'`, and a twin of every other kind with the kind
 * after the site. So:
 *
 *   - no event or session table that holds a row is read whole to find a
 *     kind (an empty partition, which a sequential scan reads for nothing,
 *     is allowed),
 *   - an index-only scan fetches no row from the table,
 *   - every statement reads a people index or a twin, a people index holds
 *     no kind and a twin has it after the site,
 *   - and no node reads a row of another kind and throws it away: a node
 *     whose filter names the kind removed nothing, but for the two indexes
 *     migration 0036 names, whose rows are read from the table anyway.
 *
 * One plan here reads a partition whole without a kind. Visitors of a
 * channel by day reads the events of the few sessions a bucket's edge cuts
 * through their session, and at this size the planner hashes the
 * partition's events for it. The same statement with its kind conditions
 * taken out gets the same plan (checked 2026-12-11 on these rows: the
 * sequential scan of October in both, 45 ms and 57 ms), so the plan is not
 * the kind's.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

const SESSIONS = 9_000;
const FILLER_SESSIONS = 30_000;

let pool: pg.Pool;
let store: PgEventStore;
let siteId: string;
const seen: { text: string; values: unknown[] }[] = [];

interface PlanNode {
	"Node Type": string;
	"Relation Name"?: string;
	"Index Name"?: string;
	"Index Cond"?: string;
	Filter?: string;
	"Heap Fetches"?: number;
	"Rows Removed by Filter"?: number;
	"Actual Loops"?: number;
	Plans?: PlanNode[];
}

function nodes(root: PlanNode): PlanNode[] {
	return [root, ...(root.Plans ?? []).flatMap(nodes)];
}

/**
 * Sessions of one site in October 2026, three events each, and the kinds
 * taking turns: two of three people, then crawlers and bots.
 */
async function fill(site: string, count: number, mixed: boolean) {
	const p = scratch().pool;
	const kind = mixed
		? `(array['person','person','crawler','person','bot','person'])[1 + g % 6]`
		: `'person'`;
	await p.query(
		`insert into sessions (id, site_id, visitor_id, started_at, last_activity_at,
			entry_page, exit_page, pageviews, events, duration_seconds, bounce,
			channel, source, landing_page, rules_version, kind)
		 select gen_random_uuid(), $1::uuid, decode(lpad(to_hex(g), 32, '0'), 'hex'),
			'2026-10-01T00:00:00Z'::timestamptz + make_interval(secs => g * (2500000.0 / $2::int)),
			'2026-10-01T00:00:00Z'::timestamptz + make_interval(secs => g * (2500000.0 / $2::int)) + interval '2 minutes',
			'/p' || (g % 20), '/p' || (g % 7), 2, 3, 120, false,
			(array['direct','search','social'])[1 + g % 3], 'src', '/p' || (g % 20), 1,
			${kind}
		 from generate_series(1, $2::int) g`,
		[site, count],
	);
	for (const [offset, type, name, path] of [
		["0 seconds", "pageview", null, "s.landing_page"],
		["1 minute", "pageview", null, "s.exit_page"],
		["2 minutes", "event", "'signup'", "s.exit_page"],
	] as const) {
		await p.query(
			`insert into events (received_at, site_id, type, name, origin, visitor_id, session_id, hostname, path, kind)
			 select s.started_at + interval '${offset}', s.site_id, '${type}', ${name ?? "null"}, 'browser',
				s.visitor_id, s.id, 'x.test', ${path}, s.kind
			 from sessions s where s.site_id = $1::uuid`,
			[site],
		);
	}
	if (!mixed) return;
	// Events with no session, of people and of bots, and server events of a
	// person's account and of an agent's.
	await p.query(
		`insert into events (received_at, site_id, type, name, origin, visitor_id, hostname, path, kind)
		 select '2026-10-02T00:00:00Z'::timestamptz + make_interval(secs => g * 1000),
			$1::uuid, 'pageview', null, 'browser', decode(lpad(to_hex(900000 + g), 32, '0'), 'hex'),
			'x.test', '/lone', (array['person','bot'])[1 + g % 2]
		 from generate_series(1, 1000) g`,
		[site],
	);
	await p.query(
		`insert into events (received_at, site_id, type, name, origin, user_id, kind)
		 select '2026-10-02T00:00:00Z'::timestamptz + make_interval(secs => g * 1000),
			$1::uuid, 'event', 'signup', 'server', 'u' || (g % 40), (array['person','agent'])[1 + g % 2]
		 from generate_series(1, 400) g`,
		[site],
	);
}

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	const sites = new PgSiteStore(scratch().pool);
	const base = { timeZone: "UTC", baseCurrency: "USD", settings: {} };
	const mixed = await sites.create({
		...base,
		slug: "mixed",
		name: "Mixed",
		hostnames: ["mixed.test"],
	});
	const filler = await sites.create({
		...base,
		slug: "filler",
		name: "Filler",
		hostnames: ["filler.test"],
	});
	siteId = mixed.id;
	await new PgEventStore(scratch().pool).ensurePartitions(
		new Date("2026-09-25T00:00:00Z"),
		new Date("2026-11-05T00:00:00Z"),
	);
	await fill(mixed.id, SESSIONS, true);
	await fill(filler.id, FILLER_SESSIONS, false);
	// Many small sites, as an install of many sites has, so that a generic
	// plan, which does not know the site, guesses a site holds a small part
	// of the table, as it does.
	for (let i = 0; i < 150; i++) {
		const one = await sites.create({
			...base,
			slug: `small-${i}`,
			name: `Small ${i}`,
			hostnames: [`small-${i}.test`],
		});
		await fill(one.id, 4, false);
	}
	await scratch().pool.query("vacuum (analyze) events");
	await scratch().pool.query("vacuum (analyze) sessions");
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

const RANGE = { startDate: "2026-10-03", endDate: "2026-10-24" };
const channel: QueryFilter = {
	dimension: "channel",
	propertyKey: null,
	operator: "eq",
	values: ["search"],
};

/** The statements a request sent that read events or sessions, explained. */
async function plansOf(run: () => Promise<unknown>): Promise<PlanNode[][]> {
	seen.length = 0;
	await run();
	const reads = seen.filter(
		(s) =>
			/\b(from|join|,)\s+(events|sessions)\s+[a-z]+\b/.test(s.text) &&
			!/site_latest_events/.test(s.text),
	);
	expect(reads.length).toBeGreaterThan(0);
	const out: PlanNode[][] = [];
	for (const read of reads) {
		const explained = await scratch().pool.query(
			`explain (analyze, buffers, format json) ${read.text}`,
			read.values,
		);
		const root = (explained.rows[0]["QUERY PLAN"] as { Plan: PlanNode }[])[0]
			?.Plan as PlanNode;
		out.push(nodes(root));
	}
	return out;
}

const said = (n: PlanNode) =>
	[n["Node Type"], n["Relation Name"], n["Index Name"]]
		.filter(Boolean)
		.join(" ");

/** The rules of the header, for every node of every statement of a request. */
/** What an index is to the kind of actor, from its definition (migration 0036). */
async function indexKind(name: string): Promise<"people" | "twin" | "none"> {
	const found = await scratch().pool.query<{ indexdef: string }>(
		"select indexdef from pg_indexes where indexname = $1",
		[name],
	);
	const def = found.rows[0]?.indexdef ?? "";
	if (/kind <> 'person'::text/.test(def)) {
		// A twin holds every kind but people, with the kind after the site so
		// that a request for one kind reads one range of it.
		expect(def, `the twin ${name}`).toMatch(/USING btree \(site_id, kind, /);
		return "twin";
	}
	if (/kind = 'person'::text/.test(def)) {
		// A people index holds no kind, so its rows are as wide as before #249.
		expect(def, `the people index ${name}`).not.toMatch(
			/\bkind\b.*\) (INCLUDE|WHERE)/,
		);
		expect(def, `the people index ${name}`).not.toMatch(/\(site_id, kind/);
		return "people";
	}
	return "none";
}

/**
 * The indexes that check the kind on a row they read from the table anyway,
 * named in migration 0036: the server events, through either of their
 * partial indexes, read for their user id or their time, and the sessions
 * that last a day or longer, read for their dimension.
 */
const KIND_ON_THE_ROW =
	/site_id_received_at_idx\d*$|site_id_user_id_received_at_idx$|^sessions_site_long$/;

/** The rules of the header, for every node of every statement of a request. */
async function expectKindTakenByIndexes(plans: PlanNode[][], what: string) {
	const empty = new Set(
		(
			await scratch().pool.query<{ relname: string }>(
				`select c.relname from pg_class c
				 where c.relkind = 'r' and (c.relname like 'events%' or c.relname = 'sessions')
					and c.reltuples <= 0`,
			)
		).rows.map((row) => row.relname),
	);
	for (const all of plans) {
		const shape = all.map(said).join(" | ");
		console.log(`${what}: ${shape}`);
		let byKind = 0;
		for (const n of all) {
			const index = n["Index Name"];
			if (index !== undefined && (await indexKind(index)) !== "none") {
				byKind++;
			}
			const relation = n["Relation Name"] ?? "";
			if (!/^(events|sessions)/.test(relation)) continue;
			if (!empty.has(relation) && /\bkind\b/.test(n.Filter ?? "")) {
				expect(n["Node Type"], `${what}: ${shape}`).not.toBe("Seq Scan");
			}
			if (n["Node Type"] === "Index Only Scan") {
				expect(n["Heap Fetches"] ?? 0, `${what}: ${said(n)}`).toBe(0);
			}
			// A bitmap heap scan names no index of its own. The indexes it reads
			// are those of its bitmap below it, and the planner takes either
			// form for the same statement, so both are judged by the index read.
			const read =
				n["Node Type"] === "Bitmap Heap Scan"
					? nodes(n).flatMap((below) => below["Index Name"] ?? [])
					: [index ?? ""];
			const onTheRow =
				read.length > 0 && read.every((name) => KIND_ON_THE_ROW.test(name));
			if (/\bkind\b/.test(n.Filter ?? "") && !onTheRow) {
				expect(
					n["Rows Removed by Filter"] ?? 0,
					`${what}: ${said(n)} reads rows of another kind and throws them away: ${n.Filter}`,
				).toBe(0);
			}
		}
		// Every statement chooses its rows by kind through an index that is
		// split by the kind: people through theirs, the rest through the twin.
		expect(byKind, `${what}: ${shape}`).toBeGreaterThan(0);
	}
}

const series =
	(
		metrics: SeriesQuery["metrics"],
		filters: QueryFilter[],
		kinds?: ActorKind[],
	) =>
	() =>
		store.timeSeries({
			siteId,
			timeZone: "UTC",
			range: RANGE,
			interval: "day",
			metrics,
			filters,
			...(kinds === undefined ? {} : { kinds }),
		});

const breakdown =
	(
		dimension: BreakdownQuery["dimension"],
		metrics: BreakdownQuery["metrics"],
		filters: QueryFilter[] = [],
		kinds?: ActorKind[],
	) =>
	() =>
		store.breakdown({
			siteId,
			timeZone: "UTC",
			range: RANGE,
			dimension,
			propertyKey: null,
			metrics,
			filters,
			sortBy: metrics[0] as BreakdownQuery["sortBy"],
			direction: "desc",
			limit: 25,
			offset: 0,
			...(kinds === undefined ? {} : { kinds }),
		});

describe("the plans of the report statements with the kind of actor", () => {
	for (const [what, run] of [
		["sessions by day", series(["sessions", "bounce_rate"], [])],
		["page views by day", series(["pageviews", "events"], [])],
		["visitors by day", series(["visitors"], [])],
		[
			"visitors and page views of a channel",
			series(["visitors", "pageviews"], [channel]),
		],
		["visitors of a channel", series(["visitors"], [channel])],
		["sessions by channel", breakdown("channel", ["sessions", "bounce_rate"])],
		["page views by page", breakdown("page_path", ["pageviews"])],
		["visitors by channel", breakdown("channel", ["visitors"])],
		["visitors by entry page", breakdown("landing_page", ["visitors"])],
		["visitors by exit page", breakdown("exit_page", ["visitors"])],
		[
			"visitors and page views by channel",
			breakdown("channel", ["visitors", "pageviews"]),
		],
		["visitors by page", breakdown("page_path", ["visitors"])],
		[
			"visitors by page of a channel",
			breakdown("page_path", ["visitors"], [channel]),
		],
		[
			"visitors and events by event",
			breakdown("event_name", ["visitors", "events"]),
		],
		["crawlers by day", series(["visitors", "sessions"], [], ["crawler"])],
		[
			"bots and people by page",
			breakdown("page_path", ["visitors"], [], ["bot", "person"]),
		],
		[
			"crawlers by channel",
			breakdown("channel", ["visitors"], [], ["crawler"]),
		],
	] as const) {
		it(`read the kind through an index: ${what}`, async () => {
			await expectKindTakenByIndexes(await plansOf(run), what);
		});
	}

	it("count visitors by a session dimension from the session rows, reading the events of the sessions a range cuts by their visitor id and never the site's events of the range", async () => {
		// The review of #249: on a range whose edges cut a session, Postgres
		// joined the cut sessions to every event of the site in the range,
		// read again from the index by site, kind and time, where the
		// statement meant a few probes by visitor id. The Overview of the last
		// 30 days read the range's events twice that way.
		for (const [what, run] of [
			["visitors by channel", breakdown("channel", ["visitors"])],
			["visitors by entry page", breakdown("landing_page", ["visitors"])],
			[
				"visitors by channel, a range that cuts sessions at both ends",
				() =>
					store.breakdown({
						siteId,
						timeZone: "UTC",
						range: { startDate: "2026-10-02", endDate: "2026-10-31" },
						dimension: "channel",
						propertyKey: null,
						metrics: ["visitors"],
						filters: [],
						sortBy: "visitors",
						direction: "desc",
						limit: 25,
						offset: 0,
					}),
			],
		] as const) {
			const plans = await plansOf(run);
			const all = plans.flat();
			const shape = all.map(said).join(" | ");
			const cover = all.filter((n) =>
				/site_id_kind_received_at_visitor_id_session/.test(
					n["Index Name"] ?? "",
				),
			);
			expect(cover, `${what}: ${shape}`).toEqual([]);
		}
	});

	it("read every column of the two tables in each branch of the kinds", async () => {
		// Each branch names the columns it gives, so that the people branch can
		// give its kind as a literal. A column added to a table later must be
		// in the list, or a statement that reads it fails.
		seen.length = 0;
		await breakdown(
			"channel",
			["visitors", "pageviews"],
			[],
			["person", "bot"],
		)();
		const text = seen.map((one) => one.text).join("\n");
		for (const table of ["events", "sessions"] as const) {
			const found = await scratch().pool.query<{ name: string }>(
				`select column_name as name from information_schema.columns
				 where table_schema = 'public' and table_name = $1 and column_name <> 'kind'
				 order by ordinal_position`,
				[table],
			);
			const branches = [
				...text.matchAll(
					new RegExp(
						`select ([a-z_, ]+), 'person'::text as kind from ${table} where`,
						"g",
					),
				),
				...text.matchAll(
					new RegExp(
						`select ([a-z_, ]+), kind from ${table} where kind <>`,
						"g",
					),
				),
			].map((match) => (match[1] as string).split(", "));
			expect(branches.length, table).toBeGreaterThanOrEqual(2);
			for (const columns of branches) {
				expect(columns, table).toEqual(found.rows.map((row) => row.name));
			}
		}
	});

	it("choose the index by kind under a generic plan too, because the kind is a literal of the statement", async () => {
		// A generic plan does not know the bound values. A partial index is
		// read only when its condition holds for every value, so a kind bound
		// as a value would leave the people index unread and the kind a filter
		// on every row. Written as a literal from the fixed list, the condition
		// holds under any plan (migration 0036).
		const asked: [string, () => Promise<unknown>][] = [
			["totals", series(["visitors", "pageviews", "sessions"], [])],
			["visitors by channel", breakdown("channel", ["visitors"])],
			["visitors by page", breakdown("page_path", ["visitors"])],
			["sessions by entry page", breakdown("landing_page", ["sessions"])],
			["crawlers by day", series(["visitors"], [], ["crawler"])],
			[
				"the live count",
				() =>
					store.liveVisitors({
						siteId,
						since: new Date("2026-10-10T00:00:00Z"),
						until: new Date("2026-10-10T06:00:00Z"),
					}),
			],
		];
		const empty = new Set(
			(
				await scratch().pool.query<{ relname: string }>(
					`select relname from pg_class
					 where relkind = 'r' and (relname like 'events%' or relname = 'sessions')
						and reltuples <= 0`,
				)
			).rows.map((row) => row.relname),
		);
		for (const [what, run] of asked) {
			seen.length = 0;
			await run();
			const reads = seen.filter(
				(one) =>
					/\b(from|join|,)\s+(events|sessions)\s+[a-z]+\b|from (events|sessions) where kind/.test(
						one.text,
					) && !/site_latest_events/.test(one.text),
			);
			expect(reads.length, what).toBeGreaterThan(0);
			for (const read of reads) {
				const explained = await scratch().pool.query(
					`explain (generic_plan, format json) ${read.text}`,
				);
				const all = nodes(
					(explained.rows[0]["QUERY PLAN"] as { Plan: PlanNode }[])[0]
						?.Plan as PlanNode,
				);
				const shape = all.map(said).join(" | ");
				let byKind = 0;
				for (const n of all) {
					const index = n["Index Name"];
					if (index !== undefined && (await indexKind(index)) !== "none") {
						byKind++;
					}
					const relation = n["Relation Name"] ?? "";
					if (!/^(events|sessions)/.test(relation) || empty.has(relation)) {
						continue;
					}
					expect(
						n.Filter ?? "",
						`${what}, a generic plan reads the kind row by row: ${shape}`,
					).not.toMatch(/\bkind\b/);
				}
				expect(byKind, `${what}, generic: ${shape}`).toBeGreaterThan(0);
			}
		}
	});

	it("read the kind through an index: the live count and the Sites summary", async () => {
		await expectKindTakenByIndexes(
			await plansOf(() =>
				store.liveVisitors({
					siteId,
					since: new Date("2026-10-10T00:00:00Z"),
					until: new Date("2026-10-10T06:00:00Z"),
				}),
			),
			"live",
		);
		await expectKindTakenByIndexes(
			await plansOf(() =>
				store.siteActivity({
					siteIds: [siteId],
					now: new Date("2026-10-10T00:00:00Z"),
				}),
			),
			"the Sites summary",
		);
	});

	it("read the kind through an index: the actors list", async () => {
		const ask = (over: { hasEvent?: string | null; kinds?: ActorKind[] }) =>
			plansOf(() =>
				store.listActors({
					siteId,
					timeZone: "UTC",
					range: RANGE,
					asOf: new Date("2026-10-30T00:00:00Z"),
					filters: [],
					hasEvent: over.hasEvent ?? null,
					identified: null,
					paid: null,
					sort: "last_seen",
					direction: "desc",
					limit: 25,
					after: null,
					...(over.kinds === undefined ? {} : { kinds: over.kinds }),
				}),
			);
		// The page's own statement, then the one of its first sources.
		const [list] = await ask({});
		await expectKindTakenByIndexes([list as PlanNode[]], "actors");
		const [crawlers] = await ask({ kinds: ["crawler", "agent"] });
		await expectKindTakenByIndexes(
			[crawlers as PlanNode[]],
			"actors of crawlers",
		);
		const [withEvent] = await ask({ hasEvent: "signup" });
		await expectKindTakenByIndexes(
			[withEvent as PlanNode[]],
			"actors with an event",
		);
	});
});
