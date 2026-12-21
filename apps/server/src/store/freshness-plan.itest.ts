import { resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { PgEventStore } from "./pg-event-store.js";
import { PgSiteStore } from "./pg-site-store.js";

/**
 * The plan of the statements that read the latest event of each kind of
 * source (#73), on a real Postgres with enough rows that a wrong plan shows.
 *
 * Site `api` has only server events, so its latest event is a server event and
 * the store asks for its latest browser event, which it has none of. Site
 * `pages` has browser events, newer than every event of `api`. A plan
 * that walks the primary key of a partition, by time alone, reads the rows of
 * every site until it finds a browser event of `api`, which here is all of
 * them. The plan must walk the rows of `api` only, through the index by site
 * and time, so its cost is bounded by the site's own events.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

const API_SERVER_EVENTS = 200_000;
const PAGES_BROWSER_EVENTS = 1_500;
const PAGES_REQUESTS = 50;
/** The page requests of a site with no script, and of one whose script went quiet (#89). */
const MANY_REQUESTS = 30_000;

let pool: pg.Pool;
let store: PgEventStore;
let apiId: string;
let pagesId: string;
let scriptFreeId: string;
let quietId: string;
const QUIET_BROWSER_AT = new Date(Date.UTC(2026, 10, 30, 12));
const seen: { text: string; values: unknown[] }[] = [];

interface PlanNode {
	"Node Type": string;
	"Relation Name"?: string;
	"Index Name"?: string;
	"Rows Removed by Filter"?: number;
	"Actual Rows"?: number;
	Plans?: PlanNode[];
}

function nodes(root: PlanNode): PlanNode[] {
	return [root, ...(root.Plans ?? []).flatMap(nodes)];
}

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	const sites = new PgSiteStore(scratch().pool);
	const base = { timeZone: "UTC", baseCurrency: "USD", settings: {} };
	const api = await sites.create({
		...base,
		slug: "api",
		name: "API",
		hostnames: ["api.test"],
	});
	const pages = await sites.create({
		...base,
		slug: "pages",
		name: "Pages",
		hostnames: ["pages.test"],
	});
	apiId = api.id;
	const now = new Date();
	const monthStart = new Date(
		Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
	);
	await new PgEventStore(scratch().pool).ensurePartitions(
		new Date(monthStart.getTime() - 86_400_000),
		new Date(now.getTime() + 86_400_000),
	);
	// The server events of `api` end an hour ago, one a millisecond, and the
	// browser events of `pages` come after them, up to a minute ago.
	await scratch().pool.query(
		`insert into events (received_at, site_id, type, name, origin, user_id)
		 select $1::timestamptz - make_interval(secs => g / 1000.0), $2::uuid, 'event', 'job_done', 'server', 'acct'
		 from generate_series(1, $3::int) g`,
		[new Date(now.getTime() - 3_600_000), api.id, API_SERVER_EVENTS],
	);
	// The statistics are taken before the other site's events arrive, as
	// autovacuum may have left them, so the planner thinks every event is of
	// one site. A plan by time alone then looks as cheap as one by site, and
	// is not.
	await scratch().pool.query("analyze events");
	await scratch().pool.query(
		`insert into events (received_at, site_id, type, name, origin)
		 select $1::timestamptz - make_interval(secs => g / 1000.0), $2::uuid, 'event', 'click', 'browser'
		 from generate_series(1, $3::int) g`,
		[new Date(now.getTime() - 60_000), pages.id, PAGES_BROWSER_EVENTS],
	);
	// A few page requests that `pages`' own server reported (#89), older than
	// its browser events, so the latest event of `pages` is from a browser.
	await scratch().pool.query(
		`insert into events (received_at, site_id, type, origin, visitor_id, session_id)
		 select $1::timestamptz - make_interval(secs => g), $2::uuid, 'pageview', 'request',
			'\\x00112233445566778899aabbccddeeff'::bytea, gen_random_uuid()
		 from generate_series(1, $3::int) g`,
		[new Date(now.getTime() - 120_000), pages.id, PAGES_REQUESTS],
	);
	pagesId = pages.id;
	// A site with no script, whose server reports every page, and a site
	// whose script went quiet days ago while its server goes on reporting.
	// The latest browser event of either is behind every one of its page
	// requests, or there is none.
	const scriptFree = await sites.create({
		...base,
		slug: "script-free",
		name: "Script free",
		hostnames: ["script-free.test"],
	});
	const quiet = await sites.create({
		...base,
		slug: "quiet",
		name: "Quiet",
		hostnames: ["quiet.test"],
	});
	scriptFreeId = scriptFree.id;
	quietId = quiet.id;
	await new PgEventStore(scratch().pool).ensurePartitions(
		QUIET_BROWSER_AT,
		new Date(now.getTime() + 86_400_000),
	);
	for (const id of [scriptFree.id, quiet.id]) {
		await scratch().pool.query(
			`insert into events (received_at, site_id, type, origin, visitor_id, session_id)
			 select $1::timestamptz - make_interval(secs => g / 10.0), $2::uuid, 'pageview', 'request',
				'\\x00112233445566778899aabbccddeeff'::bytea, gen_random_uuid()
			 from generate_series(1, $3::int) g`,
			[new Date(now.getTime() - 3_600_000), id, MANY_REQUESTS],
		);
	}
	await scratch().pool.query(
		`insert into events (received_at, site_id, type, origin, visitor_id, session_id)
		 values ($1, $2, 'pageview', 'browser', '\\x00112233445566778899aabbccddeeff'::bytea, gen_random_uuid())`,
		[QUIET_BROWSER_AT, quiet.id],
	);
	// The rows above are written with SQL, so the stored latest time of each
	// kind is filled here as the store raises it with each write it makes
	// (migration 0028).
	await scratch().pool.query(
		`insert into site_latest_events (site_id, origin, at)
		 select site_id, origin, max(received_at) from events group by site_id, origin
		 on conflict (site_id, origin) do update set at = excluded.at`,
	);
	// One connection whose statements are written down.
	pool = new pg.Pool({ connectionString: scratch().url, max: 1 });
	// A client the pool hands out again is wrapped once, so a statement is
	// written down once whichever test runs it.
	const wrapped = new WeakSet<object>();
	const spy = {
		connect: async () => {
			const client = await pool.connect();
			if (wrapped.has(client)) return client;
			wrapped.add(client);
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

async function planOf(text: string, values: unknown[]): Promise<PlanNode[]> {
	const explained = await scratch().pool.query(
		`explain (analyze, format json) ${text}`,
		values,
	);
	const root = (explained.rows[0]["QUERY PLAN"] as { Plan: PlanNode }[])[0]
		?.Plan as PlanNode;
	return nodes(root);
}

describe("the latest event of each kind", () => {
	it("reads a site with only server events from the stored times, and never walks its events", async () => {
		const { live, removed, read, shapes } = await boundOf(apiId);
		expect(live.lastEventAtByKind.browser).toBeNull();
		expect(live.lastEventAtByKind.server).not.toBeNull();
		expect(live.lastEventAtByKind.request).toBeNull();
		expect(removed, shapes.join("\n")).toBeLessThanOrEqual(100);
		expect(read, shapes.join("\n")).toBeLessThanOrEqual(100);
		// No statement asks the events for the latest of one kind.
		expect(
			seen.some((s) => /origin = '(browser|server|request)'/.test(s.text)),
		).toBe(false);
	});

	it("reads each kind of a site that has all of them, from the stored times", async () => {
		const { live, removed, read, shapes } = await boundOf(pagesId);
		expect(live.lastEventAtByKind.browser).not.toBeNull();
		expect(live.lastEventAtByKind.request).not.toBeNull();
		expect(live.lastEventAtByKind.browser?.getTime()).toBeGreaterThan(
			live.lastEventAtByKind.request?.getTime() ?? 0,
		);
		expect(removed, shapes.join("\n")).toBeLessThanOrEqual(100);
		expect(read, shapes.join("\n")).toBeLessThanOrEqual(100);
	});

	/**
	 * What every statement of one site's freshness reads, on Postgres (#89, the
	 * review of #271). Its cost must not grow with the site's history when
	 * there is no recent browser event to find.
	 */
	async function boundOf(siteId: string) {
		seen.length = 0;
		const now = new Date();
		const live = await store.liveVisitors({
			siteId,
			since: new Date(now.getTime() - 300_000),
			until: now,
		});
		let removed = 0;
		let read = 0;
		const shapes: string[] = [];
		for (const statement of seen) {
			if (!/^\s*(select|with)/i.test(statement.text)) continue;
			// The count of the last five minutes is bounded by its window and is
			// not part of freshness. Every other statement is.
			if (/count\(distinct/.test(statement.text)) continue;
			const all = await planOf(statement.text, statement.values);
			shapes.push(
				all
					.map((n) =>
						[n["Node Type"], n["Relation Name"], n["Index Name"]]
							.filter(Boolean)
							.join(" "),
					)
					.join(" | "),
			);
			for (const node of all) {
				removed += node["Rows Removed by Filter"] ?? 0;
				if (/Scan$/.test(node["Node Type"])) read += node["Actual Rows"] ?? 0;
			}
		}
		return { live, removed, read, shapes };
	}

	it("reads a bounded number of rows for a site with no script, however many page requests it has", async () => {
		const { live, removed, read, shapes } = await boundOf(scriptFreeId);
		expect(live.lastEventAtByKind.browser).toBeNull();
		expect(live.lastEventAtByKind.request).not.toBeNull();
		expect(removed, shapes.join("\n")).toBeLessThanOrEqual(100);
		expect(read, shapes.join("\n")).toBeLessThanOrEqual(100);
	});

	it("reads a bounded number of rows for a site whose script went quiet behind many page requests", async () => {
		const { live, removed, read, shapes } = await boundOf(quietId);
		expect(live.lastEventAtByKind.browser?.toISOString()).toBe(
			QUIET_BROWSER_AT.toISOString(),
		);
		expect(live.lastEventAtByKind.request).not.toBeNull();
		expect(removed, shapes.join("\n")).toBeLessThanOrEqual(100);
		expect(read, shapes.join("\n")).toBeLessThanOrEqual(100);
	});
});
