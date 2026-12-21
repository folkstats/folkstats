import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { useScratchDatabase } from "../testing/scratch.js";
import type { NewEvent, SessionRecord } from "./event-store.js";
import {
	anySessionCounts,
	collectingSince,
	findCheckoutSession,
	findHeldSession,
	touchesOf,
} from "./pg-attribution.js";
import { PgEventStore } from "./pg-event-store.js";
import { PgSiteStore } from "./pg-site-store.js";

/**
 * The statements that read `events` or `sessions` without a condition on the
 * kind of actor (#249), on a filled and analyzed table with the kind in the
 * indexes (migration 0036).
 *
 * The indexes the reports read are split by the kind: people in one, the
 * other kinds in a twin. A statement that names the site and then the time,
 * with no kind, finds neither, and the planner may walk something else
 * instead. The first money of a site (`collectingSince`) did:
 * it walked every partition's primary key by time and kept the site's rows,
 * which grows with the whole table (the review of #249).
 *
 * Site `big` holds most of the rows, older ones, and site `small` a few
 * recent ones of every kind, so a statement for `small` that walks the
 * table, or a site's whole range through a key that starts elsewhere, reads
 * far more than its own rows. Each statement the code sends is explained
 * with the rows it reads, in a transaction that is rolled back, and must
 * read no table of eight pages or more whole and touch few buffers. A
 * partition of a page or two, here the month that holds only `small`'s
 * rows, is read whole by a sequential scan for less than an index costs.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

/** The most buffers a statement for `small` may touch. Its own rows need tens. */
const BUFFERS = 400;
const BIG_SESSIONS = 40_000;

let pool: pg.Pool;
let store: PgEventStore;
let db: Kysely<unknown>;
let small: string;
let bigId: string;
const seen: { text: string; values: unknown[] }[] = [];
const ids = {
	session: randomUUID(),
	other: randomUUID(),
	visitor: Buffer.alloc(16, 0x2b),
};

interface PlanNode {
	"Node Type": string;
	"Relation Name"?: string;
	"Index Name"?: string;
	"Shared Hit Blocks"?: number;
	"Shared Read Blocks"?: number;
	Plans?: PlanNode[];
}

function nodes(root: PlanNode): PlanNode[] {
	return [root, ...(root.Plans ?? []).flatMap(nodes)];
}

const said = (n: PlanNode) =>
	[n["Node Type"], n["Relation Name"], n["Index Name"]]
		.filter(Boolean)
		.join(" ");

beforeAll(async () => {
	const p = scratch().pool;
	await runMigrations({ pool: p, directory });
	const sites = new PgSiteStore(p);
	const base = { timeZone: "UTC", baseCurrency: "USD", settings: {} };
	const big = await sites.create({
		...base,
		slug: "big",
		name: "Big",
		hostnames: ["big.test"],
	});
	bigId = big.id;
	small = (
		await sites.create({
			...base,
			slug: "small",
			name: "Small",
			hostnames: ["small.test"],
		})
	).id;
	await new PgEventStore(p).ensurePartitions(
		new Date("2026-09-01T00:00:00Z"),
		new Date("2026-12-31T00:00:00Z"),
	);
	// The big site: sessions and their events from September to the 20th of
	// December, so every month holds many rows, of mixed kinds, and server
	// events.
	await p.query(
		`insert into sessions (id, site_id, visitor_id, started_at, last_activity_at,
			entry_page, exit_page, pageviews, events, duration_seconds, bounce,
			channel, source, landing_page, rules_version, kind)
		 select gen_random_uuid(), $1::uuid, decode(lpad(to_hex(g), 32, '0'), 'hex'),
			'2026-09-01T00:00:00Z'::timestamptz + make_interval(secs => g * (9504000.0 / $2::int)),
			'2026-09-01T00:00:00Z'::timestamptz + make_interval(secs => g * (9504000.0 / $2::int)) + interval '2 minutes',
			'/', '/', 2, 3, 120, false, 'direct', null, '/', 1,
			(array['person','person','crawler','bot'])[1 + g % 4]
		 from generate_series(1, $2::int) g`,
		[big.id, BIG_SESSIONS],
	);
	for (const offset of ["0 seconds", "1 minute", "2 minutes"]) {
		await p.query(
			`insert into events (received_at, site_id, type, name, origin, visitor_id, session_id, hostname, path, kind)
			 select s.started_at + interval '${offset}', s.site_id, 'pageview', null, 'browser',
				s.visitor_id, s.id, 'big.test', '/', s.kind
			 from sessions s where s.site_id = $1::uuid`,
			[big.id],
		);
	}
	await p.query(
		`insert into events (received_at, site_id, type, name, origin, user_id)
		 select '2026-09-02T00:00:00Z'::timestamptz + make_interval(secs => g * 3000),
			$1::uuid, 'event', 'api', 'server', 'acct' || (g % 100)
		 from generate_series(1, 2000) g`,
		[big.id],
	);
	await p.query("vacuum (analyze) events");
	await p.query("vacuum (analyze) sessions");

	// The small site, written through the store as ingest writes: a few
	// recent sessions of every kind, one linked to a user, a server event.
	store = new PgEventStore(p);
	const events: NewEvent[] = [];
	const kinds = ["person", "crawler", "bot", "agent"] as const;
	for (let n = 0; n < 12; n++) {
		const at = Date.parse("2026-12-05T10:00:00Z") + n * 3_600_000;
		const visitor = n === 0 ? ids.visitor : Buffer.alloc(16, n + 1);
		const record: SessionRecord = {
			id: n === 0 ? ids.session : n === 1 ? ids.other : randomUUID(),
			siteId: small,
			visitorId: visitor,
			startedAt: new Date(at),
			lastActivityAt: new Date(at + 60_000),
			entryPage: "/",
			exitPage: "/",
			pageviews: 1,
			events: 2,
			kind: kinds[n % kinds.length],
		};
		for (const [i, type] of (["pageview", "event"] as const).entries()) {
			events.push({
				siteId: small,
				type,
				name: type === "event" ? "signup" : null,
				receivedAt: new Date(at + i * 60_000),
				properties: {},
				hostname: "small.test",
				path: "/",
				params: {},
				hasClickId: false,
				visitorId: visitor,
				sessionId: record.id,
				session: record,
			});
		}
	}
	await store.insertBatch(events);
	await store.insertServerEvents(
		[
			{
				siteId: small,
				type: "event",
				name: "signup",
				receivedAt: new Date("2026-12-05T12:00:00Z"),
				properties: {},
				userId: "u1",
				idempotencyKey: "k1",
			},
		],
		new Date("2026-12-06T00:00:00Z"),
	);
	await store.linkSession({
		siteId: small,
		sessionId: ids.session,
		visitorId: ids.visitor,
		userId: "u1",
		proof: "backend",
		at: new Date("2026-12-05T10:00:30Z"),
	});

	await p.query("vacuum (analyze) events");
	await p.query("vacuum (analyze) sessions");

	// From here every statement is written down.
	pool = new pg.Pool({ connectionString: scratch().url, max: 1 });
	const wrapped = new WeakSet<object>();
	const spy = {
		connect: async () => {
			const client = await pool.connect();
			if (!wrapped.has(client)) {
				wrapped.add(client);
				const original = client.query.bind(client) as (
					...args: unknown[]
				) => Promise<unknown>;
				// biome-ignore lint/suspicious/noExplicitAny: wraps the driver's overloads
				(client as any).query = (...args: unknown[]) => {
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
			}
			return client;
		},
		end: async () => {},
	};
	// biome-ignore lint/suspicious/noExplicitAny: the dialect needs only connect and end
	store = new PgEventStore(spy as any);
	db = new Kysely<unknown>({
		// biome-ignore lint/suspicious/noExplicitAny: the dialect needs only connect and end
		dialect: new PostgresDialect({ pool: spy as any }),
	});
});

afterAll(async () => {
	await db.destroy();
	await pool.end();
});

/**
 * Runs a call, explains every statement it sent that reads `events` or
 * `sessions`, each in a transaction that is rolled back, and checks the
 * rules of the header.
 */
async function holds(
	what: string,
	run: () => Promise<unknown>,
	/** A statement run before each explain, in its transaction. */
	before?: string,
	/** The most buffers, when a statement probes every month (see its call). */
	most = BUFFERS,
) {
	seen.length = 0;
	await run();
	const reads = seen.filter((s) =>
		/\b(from|join|update)\s+"?(events|sessions)"?(\s|$)/.test(s.text),
	);
	expect(reads.length, what).toBeGreaterThan(0);
	const filled = new Set(
		(
			await scratch().pool.query<{ relname: string }>(
				`select relname from pg_class
				 where relkind = 'r' and (relname like 'events%' or relname = 'sessions')
					and relpages >= 8`,
			)
		).rows.map((row) => row.relname),
	);
	const client = await scratch().pool.connect();
	try {
		for (const read of reads) {
			await client.query("begin");
			let root: PlanNode;
			try {
				if (before !== undefined) await client.query(before);
				const explained = await client.query(
					`explain (analyze, buffers, format json) ${read.text}`,
					read.values,
				);
				root = (explained.rows[0]["QUERY PLAN"] as { Plan: PlanNode }[])[0]
					?.Plan as PlanNode;
			} finally {
				await client.query("rollback");
			}
			const all = nodes(root);
			const shape = all.map(said).join(" | ");
			const buffers =
				(root["Shared Hit Blocks"] ?? 0) + (root["Shared Read Blocks"] ?? 0);
			if (process.env.MM_PLAN_LOG) {
				appendFileSync(
					process.env.MM_PLAN_LOG,
					`${what}: ${buffers} buffers, ${shape}\n`,
				);
			}
			for (const n of all) {
				if (n["Node Type"] === "Seq Scan") {
					expect(
						filled.has(n["Relation Name"] ?? ""),
						`${what} reads a table whole: ${shape}`,
					).toBe(false);
				}
			}
			expect(buffers, `${what}: ${shape}`).toBeLessThan(most);
		}
	} finally {
		client.release();
	}
}

const at = new Date("2026-12-07T00:00:00Z");

describe("the statements that read every kind find one site's rows through an index", () => {
	it("the first money of a site, when the site started collecting", async () => {
		// The time is stored the first time, so each explain clears it first.
		// Its four probes, one for each kind, each descend every month's index
		// once (here 29 months, the ones the migrations and the data made), so
		// it reads a few pages for each month and kind and nothing for each
		// row: under 1,000 buffers, which is not a bound that grows with the
		// table.
		const unset = "update sites set collecting_since = null";
		await holds(
			"collecting since",
			() => collectingSince(db, small),
			unset,
			1000,
		);
		// A site with many rows: its first event is one probe of an index for
		// each kind, never a walk of its rows or of the table's.
		await holds(
			"collecting since, of a site with many rows",
			() => collectingSince(db, bigId),
			unset,
			1000,
		);
	});

	it("the sessions money is attributed to", async () => {
		const query = { siteId: small, userId: "u1", sessionId: ids.other, at };
		await holds("touches", () => touchesOf(db, { ...query, lookbackDays: 30 }));
		await holds("any session counts", () => anySessionCounts(db, query));
		await holds("the checkout session", () =>
			findCheckoutSession(db, small, {
				visitorId: Buffer.alloc(16, 2).toString("hex"),
				sessionId: ids.other,
			}),
		);
		await holds("a held session", () => findHeldSession(db, small, ids.other));
	});

	it("the checks of doctor", async () => {
		await holds("host names", () =>
			store.hostnameActivity({ siteId: small, hostnames: ["small.test"] }),
		);
		await holds("session invariants", () =>
			store.sessionInvariants({ siteId: small }),
		);
	});

	it("the share of a traffic rule", async () => {
		await holds("judged events", () =>
			store.countJudgedEvents({
				siteId: small,
				from: new Date("2026-12-01T00:00:00Z"),
				to: at,
			}),
		);
	});

	it("a journey, of a visitor and of a user", async () => {
		const page = {
			siteId: small,
			asOf: at,
			livemode: true,
			limit: 50,
			after: null,
		};
		await holds("journey of a visitor", () =>
			store.journey({
				...page,
				actor: { type: "visitor", visitorId: Buffer.alloc(16, 2) },
			}),
		);
		await holds("journey of a user", () =>
			store.journey({ ...page, actor: { type: "user", userId: "u1" } }),
		);
	});

	it("the actors list and its open sessions", async () => {
		await holds("actors with an event, of every kind", () =>
			store.listActors({
				siteId: small,
				timeZone: "UTC",
				range: { startDate: "2026-12-01", endDate: "2026-12-08" },
				// A session still open at this time reads its events by its kind.
				asOf: new Date("2026-12-05T10:00:30Z"),
				filters: [],
				kinds: ["person", "agent", "bot", "crawler"],
				hasEvent: "signup",
				identified: null,
				// The actors that paid read their sessions by id.
				paid: true,
				sort: "last_seen",
				direction: "desc",
				limit: 25,
				after: null,
			}),
		);
	});

	it("the open session of a visitor, and the demo seed's check for events", async () => {
		await holds("the open session", () =>
			store.findOpenSession(
				small,
				[ids.visitor],
				new Date("2026-12-05T00:00:00Z"),
			),
		);
		await holds("sites with events", () => store.sitesWithEvents([small]));
	});

	it("a link to a user, and the actors of the events of a range", async () => {
		await holds("a link", () =>
			store.linkSession({
				siteId: small,
				sessionId: ids.other,
				visitorId: Buffer.alloc(16, 2),
				userId: "u2",
				proof: "backend",
				at: new Date("2026-12-05T11:00:30Z"),
			}),
		);
		await holds("the actors of events", () =>
			store.eventActors({
				siteId: small,
				from: new Date("2026-12-01T00:00:00Z"),
				to: at,
			}),
		);
	});

	it("the script's page view that takes the place of a reported page request", async () => {
		const record: SessionRecord = {
			id: randomUUID(),
			siteId: small,
			visitorId: Buffer.alloc(16, 0x7c),
			startedAt: new Date("2026-12-06T09:00:00Z"),
			lastActivityAt: new Date("2026-12-06T09:00:00Z"),
			entryPage: "/flip",
			exitPage: "/flip",
			pageviews: 1,
			events: 1,
		};
		const page: NewEvent = {
			siteId: small,
			type: "pageview",
			name: null,
			receivedAt: record.startedAt,
			properties: {},
			hostname: "small.test",
			path: "/flip",
			params: {},
			hasClickId: false,
			visitorId: record.visitorId,
			sessionId: record.id,
			session: record,
		};
		await store.insertBatch([{ ...page, origin: "request" }]);
		await holds("the flip of a page request", () =>
			store.insertBatch([{ ...page, replacesRequest: true }]),
		);
	});
});
