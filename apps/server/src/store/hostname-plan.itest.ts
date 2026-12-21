import { resolve } from "node:path";
import pg from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { PgEventStore } from "./pg-event-store.js";
import { PgSiteStore } from "./pg-site-store.js";

/**
 * The plan of the statement that reads the latest browser event of each host
 * name of a site (#97), on a real Postgres with enough rows that a wrong plan
 * shows.
 *
 * Site `quiet` has many events from `new.test` and one old event from
 * `old.test`, the oldest of all, so finding it walks the whole site back in
 * time. Site `loud` has events that are all newer than those of `quiet`. A
 * plan that walks the primary key of a partition, by time alone, reads the
 * rows of `loud` as well, which is the cost of another site's traffic on a
 * check about this one. The plan must walk the rows of `quiet` only, through
 * an index that starts with the site and the time.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

const QUIET_EVENTS = 100_000;
const LOUD_EVENTS = 1_500;

let store: PgEventStore;
let quietId: string;
const HOSTS = ["old.test", "new.test", "never.test"];

interface PlanNode {
	"Node Type": string;
	"Relation Name"?: string;
	"Index Name"?: string;
	"Rows Removed by Filter"?: number;
	"Actual Rows"?: number;
	"Actual Loops"?: number;
	Plans?: PlanNode[];
}

const nodes = (root: PlanNode): PlanNode[] => [
	root,
	...(root.Plans ?? []).flatMap(nodes),
];

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	const sites = new PgSiteStore(scratch().pool);
	const base = { timeZone: "UTC", baseCurrency: "USD", settings: {} };
	const quiet = await sites.create({
		...base,
		slug: "quiet",
		name: "Quiet",
		hostnames: HOSTS,
	});
	const loud = await sites.create({
		...base,
		slug: "loud",
		name: "Loud",
		hostnames: ["loud.test"],
	});
	quietId = quiet.id;
	const now = new Date();
	const monthStart = new Date(
		Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
	);
	store = new PgEventStore(scratch().pool);
	await store.ensurePartitions(
		new Date(monthStart.getTime() - 86_400_000),
		new Date(now.getTime() + 86_400_000),
	);
	const pool = scratch().pool;
	// One old event of `old.test`, then the events of `new.test` after it.
	await pool.query(
		`insert into events (received_at, site_id, type, name, origin, hostname, path)
		 values ($1, $2::uuid, 'pageview', null, 'browser', 'old.test', '/')`,
		[new Date(now.getTime() - 3_600_000 * 24), quiet.id],
	);
	await pool.query(
		`insert into events (received_at, site_id, type, name, origin, hostname, path)
		 select $1::timestamptz - make_interval(secs => g / 100.0), $2::uuid, 'pageview', null, 'browser', 'new.test', '/'
		 from generate_series(1, $3::int) g`,
		[new Date(now.getTime() - 3_600_000), quiet.id, QUIET_EVENTS],
	);
	// Statistics before the other site's rows arrive, as autovacuum may have
	// left them, so a plan by time alone looks as cheap as one by site.
	await pool.query("analyze events");
	await pool.query(
		`insert into events (received_at, site_id, type, name, origin, hostname, path)
		 select $1::timestamptz - make_interval(secs => g / 1000.0), $2::uuid, 'pageview', null, 'browser', 'loud.test', '/'
		 from generate_series(1, $3::int) g`,
		[new Date(now.getTime() - 60_000), loud.id, LOUD_EVENTS],
	);
});

describe("the latest browser event of each host name", () => {
	it("answers from the rows of the one site, in the order given, and null for a host name with no event", async () => {
		const found = await store.hostnameActivity({
			siteId: quietId,
			hostnames: HOSTS,
		});
		expect(found.map((row) => row.hostname)).toEqual(HOSTS);
		expect(found[0]?.lastBrowserEventAt).toBeInstanceOf(Date);
		expect(found[1]?.lastBrowserEventAt).toBeInstanceOf(Date);
		expect(found[2]?.lastBrowserEventAt).toBeNull();
		// The old one is older than every event of the new one.
		expect(found[0]?.lastBrowserEventAt?.getTime()).toBeLessThan(
			found[1]?.lastBrowserEventAt?.getTime() as number,
		);
	});

	it("reads through the site's own rows, never through a partition's primary key", async () => {
		// One connection whose statements are written down, so the plan below is
		// the plan of the statement the store really runs.
		const seen: { text: string; values: unknown[] }[] = [];
		const pool = new pg.Pool({ connectionString: scratch().url, max: 1 });
		const spy = {
			connect: async () => {
				const client = await pool.connect();
				const original = client.query.bind(client) as (
					...args: unknown[]
				) => Promise<unknown>;
				// biome-ignore lint/suspicious/noExplicitAny: wraps the driver's overloads
				(client as any).query = async (...args: unknown[]) => {
					const first = args[0] as
						| { text?: string; values?: unknown[] }
						| string;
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
		await new PgEventStore(spy as any).hostnameActivity({
			siteId: quietId,
			hostnames: HOSTS,
		});
		await pool.end();
		const statements = seen.filter((s) => /e\.hostname = h\.name/.test(s.text));
		expect(statements).toHaveLength(1);
		const [statement] = statements as [{ text: string; values: unknown[] }];
		const explained = await scratch().pool.query(
			`explain (analyze, format json) ${statement.text}`,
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
			// Since #249 a host name is looked for once for each kind, and the
			// kinds no row has are looked for in partitions that hold none of
			// them, which the planner reads whole at no cost, as the session
			// invariants' empty partitions are (`invariants-plan.itest.ts`). A
			// scan that reads a row goes through an index.
			const read =
				(node["Actual Rows"] ?? 0) * (node["Actual Loops"] ?? 1) +
				(node["Rows Removed by Filter"] ?? 0);
			if (read > 0) expect(node["Node Type"], shape).not.toBe("Seq Scan");
			expect(node["Index Name"] ?? "", shape).not.toMatch(/_pkey$/);
		}
		// Rows of `loud` never reach a filter. At most the rows of `quiet` are
		// removed, once for each host name that had to walk the whole site.
		const removed = all.reduce(
			(sum, n) => sum + (n["Rows Removed by Filter"] ?? 0),
			0,
		);
		expect(removed, shape).toBeLessThanOrEqual(2 * (QUIET_EVENTS + 1));
	});
});
