import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { useScratchDatabase } from "../testing/scratch.js";
import type { NewEvent, SessionRecord } from "./event-store.js";
import { PgEventStore } from "./pg-event-store.js";
import { PgSiteStore } from "./pg-site-store.js";

/**
 * The plan of the statement that turns a page request row into the script's
 * page view (#89, the review of #271), on a real Postgres whose events table
 * has a partition for each month of two years, with rows in them.
 *
 * The store must find the rows by their partition key, so the planner keeps
 * only the partitions of the rows' months and plans no other. A form that
 * names the time only inside a subquery plans every partition, about 2 ms
 * a statement on a million rows, once for each page view of a site that
 * runs both the script and the reports.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

const MONTHS = 24;
const ROWS_A_MONTH = 2_000;
const REPLACING = 40;

let pool: pg.Pool;
let store: PgEventStore;
let siteId: string;
const seen: { text: string; values: unknown[] }[] = [];

interface PlanNode {
	"Node Type": string;
	"Relation Name"?: string;
	Plans?: PlanNode[];
}

function nodes(root: PlanNode): PlanNode[] {
	return [root, ...(root.Plans ?? []).flatMap(nodes)];
}

const session = (id: string, at: Date): SessionRecord => ({
	id,
	siteId,
	visitorId: Buffer.alloc(16, 9),
	startedAt: at,
	lastActivityAt: at,
	entryPage: "/",
	exitPage: "/",
	pageviews: 1,
	events: 1,
	source: null,
});

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	const site = await new PgSiteStore(scratch().pool).create({
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: {},
		slug: "flip",
		name: "Flip",
		hostnames: ["flip.test"],
	});
	siteId = site.id;
	const now = new Date();
	const first = new Date(
		Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - MONTHS + 1, 1),
	);
	await new PgEventStore(scratch().pool).ensurePartitions(
		first,
		new Date(now.getTime() + 86_400_000),
	);
	// Rows in every month, so no partition is empty to the planner.
	for (let m = 0; m < MONTHS; m++) {
		const month = new Date(
			Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + m, 2),
		);
		await scratch().pool.query(
			`insert into events (received_at, site_id, type, origin, visitor_id, session_id, hostname, path)
			 select $1::timestamptz + make_interval(secs => g), $2::uuid, 'pageview', 'request',
				'\\x00112233445566778899aabbccddeeff'::bytea, gen_random_uuid(), 'flip.test', '/old'
			 from generate_series(1, $3::int) g`,
			[month, site.id, ROWS_A_MONTH],
		);
	}
	await scratch().pool.query("analyze events");
	pool = new pg.Pool({ connectionString: scratch().url, max: 1 });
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
				const firstArg = args[0] as
					| { text?: string; values?: unknown[] }
					| string;
				if (typeof firstArg === "object" && firstArg?.text) {
					seen.push({ text: firstArg.text, values: firstArg.values ?? [] });
				} else if (typeof firstArg === "string") {
					seen.push({ text: firstArg, values: (args[1] as unknown[]) ?? [] });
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

/** A page view of `path` at `at` in session `id`, as ingest hands it over. */
const pageView = (
	id: string,
	at: Date,
	path: string,
	extra: Partial<NewEvent> = {},
): NewEvent => ({
	siteId,
	type: "pageview",
	name: null,
	receivedAt: at,
	properties: {},
	hostname: "flip.test",
	path,
	visitorId: Buffer.alloc(16, 9),
	sessionId: id,
	session: session(id, at),
	...extra,
});

describe("turning page requests into the script's page views", () => {
	it("plans only the partitions of the rows it turns, in one statement for the batch", async () => {
		const id = randomUUID();
		const base = new Date();
		const at = (i: number) => new Date(base.getTime() - 60_000 + i);
		await store.insertBatch(
			Array.from({ length: REPLACING }, (_, i) =>
				pageView(id, at(i), `/p${i}`, { origin: "request" }),
			),
		);
		seen.length = 0;
		await store.insertBatch(
			Array.from({ length: REPLACING }, (_, i) =>
				pageView(id, at(i), `/p${i}`, { replacesRequest: true }),
			),
		);
		const turns = seen.filter((s) =>
			/update\s+events\b[\s\S]*origin\s*=\s*'browser'/i.test(s.text),
		);
		expect(turns.length).toBeGreaterThan(0);
		const partitions = new Set<string>();
		let planningMs = 0;
		let worstMs = 0;
		for (const turn of turns) {
			const explained = await scratch().pool.query(
				`explain (format json, summary true) ${turn.text}`,
				turn.values,
			);
			const plan = (
				explained.rows[0]["QUERY PLAN"] as {
					Plan: PlanNode;
					"Planning Time": number;
				}[]
			)[0];
			planningMs += plan?.["Planning Time"] ?? 0;
			worstMs = Math.max(worstMs, plan?.["Planning Time"] ?? 0);
			for (const node of nodes(plan?.Plan as PlanNode)) {
				const name = node["Relation Name"] ?? "";
				if (/^events_\d{4}_\d{2}$|^events_default$/.test(name)) {
					partitions.add(name);
				}
			}
		}
		console.log(
			`flip plan: ${turns.length} statement(s), ${partitions.size} partition(s), ${planningMs.toFixed(2)} ms planning in all, ${worstMs.toFixed(2)} ms the slowest`,
		);
		// One statement for the whole batch, not one for each page view.
		expect(turns).toHaveLength(1);
		// The rows turned are all in this month, or the next one near its end.
		expect(partitions.size).toBeLessThanOrEqual(2);
	});

	it("tries once more for a page view that turned nothing, in a second statement that also plans only its partitions (#282)", async () => {
		const id = randomUUID();
		const base = new Date();
		const at = (i: number) => new Date(base.getTime() - 50_000 + i);
		await store.insertBatch(
			Array.from({ length: REPLACING }, (_, i) =>
				pageView(id, at(i), `/r${i}`, { origin: "request" }),
			),
		);
		seen.length = 0;
		await store.insertBatch([
			...Array.from({ length: REPLACING }, (_, i) =>
				pageView(id, at(i), `/r${i}`, { replacesRequest: true }),
			),
			// Its request row was never stored.
			pageView(id, at(500), "/lost", { replacesRequest: true }),
		]);
		const turns = seen.filter((s) =>
			/update\s+events\b[\s\S]*origin\s*=\s*'browser'/i.test(s.text),
		);
		// The first for the batch, the second for the one that turned nothing.
		expect(turns).toHaveLength(2);
		for (const turn of turns) {
			const explained = await scratch().pool.query(
				`explain (format json) ${turn.text}`,
				turn.values,
			);
			const plan = (explained.rows[0]["QUERY PLAN"] as { Plan: PlanNode }[])[0]
				?.Plan as PlanNode;
			const partitions = new Set<string>();
			const sequential: string[] = [];
			for (const node of nodes(plan)) {
				const name = node["Relation Name"] ?? "";
				if (!/^events_\d{4}_\d{2}$|^events_default$/.test(name)) continue;
				partitions.add(name);
				if (node["Node Type"] === "Seq Scan") sequential.push(name);
			}
			// It saw the scans, so a sequential one would be seen.
			expect(partitions.size).toBeGreaterThan(0);
			expect(partitions.size).toBeLessThanOrEqual(2);
			expect(sequential).toEqual([]);
		}
	});

	it("turns exactly the rows a batch names, one row for each page view, and writes the rest", async () => {
		const id = randomUUID();
		const base = new Date();
		const at = (i: number) => new Date(base.getTime() - 30_000 + i);
		const same = new Date(base.getTime() - 20_000);
		// Thirty page requests, and three with the same site, time, session and
		// page.
		await store.insertBatch([
			...Array.from({ length: 30 }, (_, i) =>
				pageView(id, at(i), `/q${i}`, { origin: "request" }),
			),
			pageView(id, same, "/dup", { origin: "request" }),
			pageView(id, same, "/dup", { origin: "request" }),
			pageView(id, same, "/dup", { origin: "request" }),
		]);
		await store.insertBatch([
			// Twenty of the thirty.
			...Array.from({ length: 20 }, (_, i) =>
				pageView(id, at(i), `/q${i}`, { replacesRequest: true }),
			),
			// Two page views of the three requests that look alike, each turning
			// one row and never the same one, so one of the three stays.
			pageView(id, same, "/dup", { replacesRequest: true }),
			pageView(id, same, "/dup", { replacesRequest: true }),
			// Two whose request rows were never stored.
			pageView(id, at(100), "/lost-1", { replacesRequest: true }),
			pageView(id, at(101), "/lost-2", { replacesRequest: true }),
		]);
		const rows = await scratch().pool.query(
			`select origin, count(*)::int as n from events where session_id = $1
			 group by origin order by origin`,
			[id],
		);
		expect(rows.rows).toEqual([
			{ origin: "browser", n: 24 },
			{ origin: "request", n: 11 },
		]);
		const left = await scratch().pool.query(
			`select path from events where session_id = $1 and origin = 'request' order by path`,
			[id],
		);
		expect(left.rows.map((r) => r.path)).toEqual(
			["/dup", ...Array.from({ length: 10 }, (_, i) => `/q${i + 20}`)].sort(),
		);
	});
});
