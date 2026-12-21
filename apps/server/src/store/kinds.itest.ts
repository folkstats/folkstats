import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { Kysely, PostgresDialect } from "kysely";
import { beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../db/migrate.js";
import {
	ACTOR_KINDS,
	type ActorKind,
	type Metric,
	type QueryFilter,
} from "../query/definitions.js";
import type { Channel } from "../sources/channels.js";
import { useScratchDatabase } from "../testing/scratch.js";
import type {
	ActorListQuery,
	BreakdownQuery,
	NewEvent,
	NewServerEvent,
	SeriesQuery,
	SessionRecord,
} from "./event-store.js";
import { collectingSince } from "./pg-attribution.js";
import { PgEventStore } from "./pg-event-store.js";
import { PgRevenueStore } from "./pg-revenue-store.js";
import { PgSiteStore } from "./pg-site-store.js";

/**
 * The kind of actor in the reports (#249). Every report statement counts
 * people by default, and a query by kind counts the others.
 *
 * Three sites hold the same rows. MIXED holds the rows of people and the
 * rows of other kinds, PEOPLE the rows of people alone, and OTHERS the rows
 * of other kinds alone. Every row is written through the store, as ingest
 * writes it. For each form of each report statement:
 *
 *   - the default answer of MIXED is the default answer of PEOPLE, so no row
 *     of another kind is in a default number,
 *   - the answer of MIXED for the other kinds is the answer of OTHERS for
 *     them, so a query by kind counts those rows and only those,
 *   - and the answer of MIXED for every kind is not its default answer, so
 *     the rows of other kinds are in the data the statement reads.
 *
 * Which form of a statement a request gets is decided in `pg-query.ts`, and
 * the cases below are chosen so that each form is sent at least once (see
 * "which statement a request gets" in `query-equivalence.itest.ts`).
 */

const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

const OTHER_KINDS: ActorKind[] = ["agent", "bot", "crawler"];
const ALL_KINDS: ActorKind[] = [...ACTOR_KINDS];
const DAY = 86_400_000;
const START = Date.parse("2026-11-10T00:00:00Z");
const RANGE = { startDate: "2026-11-10", endDate: "2026-11-13" };
const CHANNELS: Channel[] = ["search", "direct", "social"];
const PATHS = ["/", "/pricing", "/docs", "/blog"];

let store: PgEventStore;
const site = { mixed: "", people: "", others: "" };

const visitor = (n: number): Buffer => {
	const id = Buffer.alloc(16, 0x5a);
	id.writeUInt32BE(n, 12);
	return id;
};

/**
 * One session of the given kind: three page views and a custom event, the
 * last one `span` after the first. A session that crosses a day is cut by a
 * day bucket, which sends the statements to the session's events.
 */
function session(
	siteId: string,
	n: number,
	kind: ActorKind,
	at: number,
	span: number,
): NewEvent[] {
	const times = [at, at + span / 3, at + (2 * span) / 3, at + span];
	const record: SessionRecord = {
		id: randomUUID(),
		siteId,
		visitorId: visitor(n),
		startedAt: new Date(times[0] as number),
		lastActivityAt: new Date(times[3] as number),
		entryPage: PATHS[n % PATHS.length] as string,
		exitPage: PATHS[(n + 1) % PATHS.length] as string,
		pageviews: 3,
		events: 4,
		source: {
			channel: CHANNELS[n % CHANNELS.length] as Channel,
			source: null,
			referrerHost: null,
			utmSource: null,
			utmMedium: null,
			utmCampaign: null,
			utmTerm: null,
			utmContent: null,
			landingPage: PATHS[n % PATHS.length] as string,
			rulesVersion: 1,
		},
		kind,
	};
	return times.map(
		(time, i): NewEvent => ({
			siteId,
			type: i === 3 ? "event" : "pageview",
			name: i === 3 ? "signup" : null,
			receivedAt: new Date(time),
			properties: i === 3 ? { plan: "pro" } : ({} as Record<string, string>),
			hostname: "kinds.test",
			path: PATHS[(n + i) % PATHS.length] as string,
			params: {},
			hasClickId: false,
			visitorId: record.visitorId,
			sessionId: record.id,
			session: record,
		}),
	);
}

/** An event with a visitor and no session, of the given kind. */
function lone(
	siteId: string,
	n: number,
	kind: ActorKind,
	at: number,
): NewEvent {
	return {
		siteId,
		type: "pageview",
		name: null,
		receivedAt: new Date(at),
		properties: {},
		hostname: "kinds.test",
		path: "/lone",
		params: {},
		hasClickId: false,
		visitorId: visitor(n),
		sessionId: null,
		session: null,
		kind,
	};
}

function serverEvent(
	siteId: string,
	userId: string,
	kind: ActorKind,
	at: number,
): NewServerEvent {
	return {
		siteId,
		type: "event",
		name: "signup",
		receivedAt: new Date(at),
		properties: {},
		userId,
		idempotencyKey: randomUUID(),
		kind,
	};
}

/** The rows of people. */
async function writePeople(siteId: string): Promise<void> {
	const events: NewEvent[] = [];
	for (let n = 0; n < 24; n++) {
		const at = START + n * 3 * 3_600_000;
		// Every sixth session crosses midnight.
		events.push(
			...session(siteId, n, "person", at, n % 6 === 0 ? DAY / 2 : 1_200_000),
		);
	}
	events.push(lone(siteId, 900, "person", START + DAY + 5_000));
	await store.insertBatch(events);
	const now = new Date("2026-11-20T00:00:00Z");
	await store.insertServerEvents(
		[
			serverEvent(siteId, "u-person", "person", START + 7_000),
			serverEvent(siteId, "u-both", "person", START + DAY + 7_000),
		],
		now,
	);
}

/** The rows of other kinds. Their visitor ids are not people's. */
async function writeOthers(siteId: string): Promise<void> {
	const events: NewEvent[] = [];
	for (let n = 0; n < 15; n++) {
		const kind = OTHER_KINDS[n % OTHER_KINDS.length] as ActorKind;
		const at = START + n * 4 * 3_600_000 + 600_000;
		events.push(
			...session(siteId, 100 + n, kind, at, n % 5 === 0 ? DAY / 2 : 900_000),
		);
	}
	// A bot session of a person's visitor id, before the person's own session
	// and from another channel, so the first source of that visitor's row is
	// the person's by default and the bot's when bots are asked for.
	const before = session(siteId, 1, "bot", START + 3_600_000, 600_000);
	const record = (before[0] as NewEvent).session as SessionRecord;
	record.source = {
		...(record.source as NonNullable<SessionRecord["source"]>),
		channel: "social",
	};
	events.push(...before);
	events.push(lone(siteId, 950, "bot", START + 2 * DAY + 9_000));
	events.push(lone(siteId, 951, "crawler", START + 9_000));
	await store.insertBatch(events);
	const now = new Date("2026-11-20T00:00:00Z");
	await store.insertServerEvents(
		[
			serverEvent(siteId, "u-agent", "agent", START + 8_000),
			serverEvent(siteId, "u-both", "agent", START + 2 * DAY + 8_000),
		],
		now,
	);
}

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	const sites = new PgSiteStore(scratch().pool);
	store = new PgEventStore(scratch().pool);
	await store.ensurePartitions(
		new Date("2026-11-01T00:00:00Z"),
		new Date("2026-11-30T00:00:00Z"),
	);
	const make = async (slug: string) =>
		(
			await sites.create({
				slug,
				name: slug,
				hostnames: [`${slug}.test`],
				timeZone: "UTC",
				baseCurrency: "USD",
				settings: {},
			})
		).id;
	site.mixed = await make("mixed");
	site.people = await make("people");
	site.others = await make("others");
	await writePeople(site.mixed);
	await writeOthers(site.mixed);
	await writePeople(site.people);
	await writeOthers(site.others);
});

const channel: QueryFilter = {
	dimension: "channel",
	propertyKey: null,
	operator: "neq",
	values: ["direct"],
};
const page: QueryFilter = {
	dimension: "page_path",
	propertyKey: null,
	operator: "neq",
	values: ["/docs"],
};

/** The answer without the freshness, which differs between the sites. */
const numbers = <
	T extends { lastEventAt: unknown; lastEventAtByKind: unknown },
>({
	lastEventAt: _a,
	lastEventAtByKind: _b,
	...rest
}: T) => rest;

/**
 * The three comparisons of the header for one request, given as a function
 * of the site and the kinds (undefined for the default).
 */
async function holds<T>(
	ask: (siteId: string, kinds: readonly ActorKind[] | undefined) => Promise<T>,
	what: string,
): Promise<void> {
	const defaultMixed = await ask(site.mixed, undefined);
	expect(
		defaultMixed,
		`${what}: the default leaves the other kinds out`,
	).toEqual(await ask(site.people, undefined));
	expect(defaultMixed, `${what}: the default is people`).toEqual(
		await ask(site.mixed, ["person"]),
	);
	expect(
		await ask(site.mixed, OTHER_KINDS),
		`${what}: a query by kind counts those rows and only those`,
	).toEqual(await ask(site.others, OTHER_KINDS));
	expect(
		await ask(site.mixed, ALL_KINDS),
		`${what}: the rows of other kinds are in the data`,
	).not.toEqual(defaultMixed);
	expect(
		await ask(site.people, OTHER_KINDS),
		`${what}: people are in no answer for the other kinds`,
	).toEqual(await ask(site.others, []));
}

function series(
	metrics: Metric[],
	interval: SeriesQuery["interval"],
	filters: QueryFilter[],
) {
	return async (siteId: string, kinds: readonly ActorKind[] | undefined) =>
		numbers(
			await store.timeSeries({
				siteId,
				timeZone: "UTC",
				range: RANGE,
				interval,
				metrics,
				filters,
				...(kinds === undefined ? {} : { kinds }),
			}),
		);
}

function breakdown(
	dimension: BreakdownQuery["dimension"],
	metrics: Metric[],
	filters: QueryFilter[],
) {
	return async (siteId: string, kinds: readonly ActorKind[] | undefined) =>
		numbers(
			await store.breakdown({
				siteId,
				timeZone: "UTC",
				range: RANGE,
				dimension,
				propertyKey: null,
				metrics,
				filters,
				sortBy: metrics[0] as Metric,
				direction: "desc",
				limit: 100,
				offset: 0,
				...(kinds === undefined ? {} : { kinds }),
			}),
		);
}

describe("a time series counts people by default, and the kinds asked for", () => {
	it("session metrics in one pass", async () => {
		await holds(
			series(["sessions", "bounce_rate", "views_per_session"], "day", []),
			"sessions by day",
		);
	});
	it("event metrics without visitors in one pass", async () => {
		await holds(
			series(["pageviews", "events"], "day", [channel]),
			"page views",
		);
	});
	it("visitors bucket by bucket", async () => {
		await holds(series(["visitors"], "day", [page]), "visitors by day");
		await holds(series(["visitors", "events"], "all", []), "totals");
	});
	it("visitors with another metric and a session filter, in one pass of two steps", async () => {
		await holds(
			series(["visitors", "pageviews"], "day", [channel]),
			"visitors and page views of a channel",
		);
	});
	it("visitors alone under a session filter, from the session rows", async () => {
		await holds(
			series(["visitors"], "day", [channel]),
			"visitors of a channel",
		);
		await holds(series(["visitors"], "hour", [channel]), "by hour");
	});
});

describe("a breakdown counts people by default, and the kinds asked for", () => {
	it("as it always was: session metrics, and event metrics with no distinct count", async () => {
		await holds(
			breakdown("channel", ["sessions", "avg_session_duration"], []),
			"sessions by channel",
		);
		await holds(
			breakdown("page_path", ["pageviews"], []),
			"page views by page",
		);
	});
	it("visitors by a session dimension, from the session rows", async () => {
		await holds(breakdown("channel", ["visitors"], []), "visitors by channel");
		await holds(
			breakdown("landing_page", ["visitors"], [channel]),
			"visitors by entry page",
		);
		await holds(
			breakdown("exit_page", ["visitors"], []),
			"visitors by exit page",
		);
	});
	it("by a session dimension where that is not exact", async () => {
		await holds(
			breakdown("channel", ["visitors", "pageviews"], []),
			"visitors and page views by channel",
		);
		await holds(
			breakdown("channel", ["visitors"], [page]),
			"visitors by channel on a page",
		);
	});
	it("visitors by page", async () => {
		await holds(breakdown("page_path", ["visitors"], []), "visitors by page");
	});
	it("visitors by an event dimension in two steps", async () => {
		await holds(
			breakdown("event_name", ["visitors", "events"], []),
			"visitors by event",
		);
		await holds(
			breakdown("page_path", ["visitors", "pageviews"], [channel]),
			"visitors by page of a channel",
		);
	});
});

describe("the live count, the Sites summary and the actors list", () => {
	it("count people by default", async () => {
		const live = (siteId: string, kinds: readonly ActorKind[] | undefined) =>
			store
				.liveVisitors({
					siteId,
					since: new Date(START),
					until: new Date(START + 3 * DAY),
					...(kinds === undefined ? {} : { kinds }),
				})
				.then((r) => r.visitors);
		await holds(live, "live");
		const activity = (
			siteId: string,
			kinds: readonly ActorKind[] | undefined,
		) =>
			store
				.siteActivity({
					siteIds: [siteId],
					now: new Date(START + 2 * DAY + 3_600_000),
					...(kinds === undefined ? {} : { kinds }),
				})
				.then((r) =>
					r.activities.map((a) => ({
						current: a.current,
						previous: a.previous,
						hourly: a.hourly,
					})),
				);
		await holds(activity, "the Sites summary");
	});

	const actorsOf = async (
		siteId: string,
		kinds: readonly ActorKind[] | undefined,
		over: Partial<ActorListQuery> = {},
	) => {
		const result = await store.listActors({
			siteId,
			timeZone: "UTC",
			range: RANGE,
			asOf: new Date("2026-11-20T00:00:00Z"),
			filters: [],
			hasEvent: null,
			identified: null,
			paid: null,
			sort: "last_seen",
			direction: "desc",
			limit: 100,
			after: null,
			...over,
			...(kinds === undefined ? {} : { kinds }),
		});
		return result.rows.map(({ key: _key, ...row }) => row);
	};

	it("lists the actors of people by default, and of the kinds asked for", async () => {
		await holds(actorsOf, "actors");
		await holds(
			(siteId, kinds) => actorsOf(siteId, kinds, { hasEvent: "signup" }),
			"actors with an event",
		);
		await holds(
			(siteId, kinds) =>
				actorsOf(siteId, kinds, { sort: "sessions", filters: [channel] }),
			"actors of a channel",
		);
	});

	it("gives each actor its kind, a person first, then an agent, a bot and a crawler", async () => {
		const kinds = (rows: Awaited<ReturnType<typeof actorsOf>>) =>
			Object.fromEntries(rows.map((row) => [row.actor, row.kind]));
		const people = await actorsOf(site.mixed, undefined);
		expect(new Set(people.map((row) => row.kind))).toEqual(new Set(["person"]));
		const all = kinds(await actorsOf(site.mixed, ALL_KINDS));
		expect(all["u-agent"]).toBe("agent");
		expect(all["u-person"]).toBe("person");
		// A person and an agent: the person wins.
		expect(all["u-both"]).toBe("person");
		expect(kinds(await actorsOf(site.mixed, ["agent"]))["u-both"]).toBe(
			"agent",
		);
		expect(all[visitor(100).toString("hex")]).toBe("agent");
		expect(all[visitor(101).toString("hex")]).toBe("bot");
		expect(all[visitor(102).toString("hex")]).toBe("crawler");
		expect(Object.values(all).sort()).toEqual(
			expect.arrayContaining(["agent", "bot", "crawler", "person"]),
		);
	});
});

describe("the write path", () => {
	it("gives an event of a session its session's stored kind, and a lone or server event its own", async () => {
		const { rows } = await scratch().pool.query<{
			kind: string;
			n: number;
		}>(
			`select e.kind, count(*)::int as n from events e
			 where e.site_id = $1 group by 1 order by 1`,
			[site.others],
		);
		// 5 sessions of each other kind and one more bot session, of 4 events
		// each, two lone events and two server events of an agent.
		expect(rows).toEqual([
			{ kind: "agent", n: 22 },
			{ kind: "bot", n: 25 },
			{ kind: "crawler", n: 21 },
		]);
		const mismatched = await scratch().pool.query(
			`select 1 from events e join sessions s on s.id = e.session_id
			 where e.kind <> s.kind`,
		);
		expect(mismatched.rows).toEqual([]);
	});

	it("copies a kind that changed on the session row to the events written after it, and never changes the row's kind", async () => {
		const events = session(
			site.people,
			7_000,
			"person",
			START + 600_000,
			60_000,
		);
		const [first, ...rest] = events;
		await store.insertBatch([first as NewEvent]);
		const id = (first as NewEvent).sessionId as string;
		// What #113 or #254 does: the row is changed, and the resolver's state of
		// the session, which the next events carry, still says person.
		await scratch().pool.query(
			"update sessions set kind = 'bot' where id = $1",
			[id],
		);
		await scratch().pool.query(
			"update events set kind = 'bot' where session_id = $1",
			[id],
		);
		await store.insertBatch(rest);
		const stored = await scratch().pool.query<{ kind: string }>(
			"select kind from events where session_id = $1 order by received_at",
			[id],
		);
		expect(stored.rows.map((row) => row.kind)).toEqual([
			"bot",
			"bot",
			"bot",
			"bot",
		]);
		const row = await scratch().pool.query<{ kind: string }>(
			"select kind from sessions where id = $1",
			[id],
		);
		expect(row.rows[0]?.kind).toBe("bot");
		// Put back, so the site holds people only.
		await scratch().pool.query("delete from events where session_id = $1", [
			id,
		]);
		await scratch().pool.query("delete from sessions where id = $1", [id]);
	});

	it("gives an event that names a session but carries none the kind of that session's stored row of its own site, and its own kind when there is no such row", async () => {
		// A writer may name a session and carry no state of it, as the race test
		// of #282 does with a page view that takes a request row's place, so the
		// batch upserts no session row and has no kind to copy from one.
		const [first, second, third, fourth] = session(
			site.people,
			7_100,
			"crawler",
			START + 900_000,
			60_000,
		) as [NewEvent, NewEvent, NewEvent, NewEvent];
		await store.insertBatch([first]);
		const id = first.sessionId as string;
		const bare = (
			event: NewEvent,
			extra: Partial<NewEvent> = {},
		): NewEvent => ({
			...event,
			session: null,
			...extra,
		});
		const elsewhere = randomUUID();
		await store.insertBatch([
			bare(second),
			// No request row to take, so it is written as a row of its own.
			bare(third, { replacesRequest: true }),
			// The same session id on another site names no row of that site.
			bare(fourth, { siteId: site.others }),
			// A session id with no row at all.
			bare(fourth, { sessionId: elsewhere }),
		]);
		const { rows } = await scratch().pool.query<{
			site: string;
			session: string;
			kind: string;
			n: number;
		}>(
			`select case when site_id = $1 then 'people' else 'others' end as site,
				case when session_id = $2 then 'stored' else 'none' end as session,
				kind, count(*)::int as n
			 from events where session_id = any($3::uuid[])
			 group by 1, 2, 3 order by 1, 2, 3`,
			[site.people, id, [id, elsewhere]],
		);
		expect(rows).toEqual([
			{ site: "others", session: "stored", kind: "person", n: 1 },
			{ site: "people", session: "none", kind: "person", n: 1 },
			{ site: "people", session: "stored", kind: "crawler", n: 3 },
		]);
		// Put back, so each site holds what the other tests count.
		await scratch().pool.query(
			"delete from events where session_id = any($1::uuid[])",
			[[id, elsewhere]],
		);
		await scratch().pool.query("delete from sessions where id = $1", [id]);
	});

	it("refuses a kind that is not one in a partition made after the migration, whose checks were added not valid", async () => {
		await store.ensurePartitions(
			new Date("2027-06-01T00:00:00Z"),
			new Date("2027-06-02T00:00:00Z"),
		);
		await expect(
			scratch().pool.query(
				`insert into events (received_at, site_id, type, kind)
				 values ('2027-06-01T10:00:00Z', $1, 'pageview', 'robot')`,
				[site.people],
			),
		).rejects.toThrow(/events_kind_check/);
		const ok = await scratch().pool.query(
			`insert into events (received_at, site_id, type)
			 values ('2027-06-01T10:00:00Z', $1, 'pageview') returning kind`,
			[site.people],
		);
		expect(ok.rows[0]?.kind).toBe("person");
		await scratch().pool.query(
			"delete from events where received_at >= '2027-06-01T00:00:00Z'",
		);
	});

	it("refuses a kind that is not one", async () => {
		await expect(
			scratch().pool.query(
				"update sessions set kind = 'robot' where site_id = $1",
				[site.people],
			),
		).rejects.toThrow(/sessions_kind_check/);
		await expect(
			scratch().pool.query(
				"update events set kind = 'Person' where site_id = $1",
				[site.people],
			),
		).rejects.toThrow(/events_kind_check/);
	});
});

it("marks just the linked session, including a concurrent flush across midnight (#250)", async () => {
	const p = scratch().pool;
	const start = START + DAY - 30000;
	const events = session(site.people, 8000, "person", start, 60000);
	const first = events[0] as NewEvent;
	const record = first.session as SessionRecord;
	await store.insertBatch([
		{
			...first,
			session: {
				...record,
				lastActivityAt: record.startedAt,
				events: 1,
				pageviews: 1,
			},
		},
	]);
	const link = {
		siteId: record.siteId,
		sessionId: record.id,
		visitorId: record.visitorId,
		proof: "backend" as const,
		userId: "agent-acct",
		at: new Date(start + 1000),
	};
	await store.linkSession(link);
	// Same visitor, same times, different session. No update may follow the hash alone.
	const other = session(site.people, 8000, "person", start, 60000);
	await store.insertBatch(other);
	const client = await p.connect();
	const blocked = async (n: number) => {
		const until = Date.now() + 4000;
		while (Date.now() < until) {
			const result = await p.query(
				"select count(*)::int as n from pg_stat_activity where datname=current_database() and wait_event_type='Lock'",
			);
			if (result.rows[0].n >= n) return;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		throw new Error("Expected a blocked write.");
	};
	try {
		await client.query("begin");
		await client.query("select id from sessions where id=$1 for update", [
			record.id,
		]);
		const flush = store.insertBatch(events.slice(1));
		await blocked(1);
		const mark = store.linkSession({ ...link, kind: "agent" });
		await blocked(2);
		await client.query("commit");
		await flush;
		expect(await mark).toEqual({ outcome: "already_linked" });
	} finally {
		await client.query("rollback");
		client.release();
	}
	const rows = await p.query(
		"select session_id,kind,count(*)::int as n from events where site_id=$1 and visitor_id=$2 group by 1,2 order by kind",
		[record.siteId, record.visitorId],
	);
	expect(rows.rows).toEqual([
		{ session_id: record.id, kind: "agent", n: 4 },
		{ session_id: other[0]?.sessionId, kind: "person", n: 4 },
	]);
});

it("a link with browser proof has no authority to mark a session (#250)", async () => {
	const events = session(site.people, 8_100, "person", START, 60_000);
	await store.insertBatch(events);
	const record = events[0]?.session as SessionRecord;
	const outcome = await store.linkSession({
		siteId: record.siteId,
		sessionId: record.id,
		visitorId: record.visitorId,
		userId: "browser-proof",
		proof: "browser_proof",
		at: record.lastActivityAt,
		kind: "agent",
	});
	expect(outcome).toEqual({ outcome: "linked" });
	const result = await scratch().pool.query(
		"select kind from sessions where id = $1",
		[record.id],
	);
	expect(result.rows).toEqual([{ kind: "person" }]);
});

describe("retained crawlers are not evidence of working tracking (#213)", () => {
	const setup = async (slug: string) => {
		const pool = scratch().pool;
		const { id } = await new PgSiteStore(pool).create({
			name: slug,
			slug,
			hostnames: [`${slug}.test`],
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: { declared_bots: "keep" },
		});
		const crawler: NewEvent = {
			siteId: id,
			receivedAt: new Date(START - 1000),
			type: "pageview",
			name: null,
			properties: {},
			hostname: `${slug}.test`,
			path: "/",
			kind: "crawler",
			declaredBot: "Googlebot",
		};
		return { pool, id, crawler };
	};
	it.each(["none", "crawler", "browser"])(
		"a prior %s event and a regular script-free visit",
		async (prior) => {
			const { pool, id, crawler } = await setup(`scoring-${prior}`);
			const pg = new PgEventStore(pool, {
				now: () => new Date(START + 12_000),
			});
			if (prior === "crawler") await pg.insertBatch([crawler]);
			if (prior === "browser")
				await pg.insertBatch(session(id, 8901, "person", START - 5000, 3000));
			const first = session(id, 8900, "person", START, 11_000)[0] as NewEvent;
			await pg.insertBatch(
				Array.from(
					{ length: 12 },
					(_, i): NewEvent => ({
						...first,
						origin: "request",
						receivedAt: new Date(START + i * 1000),
						session: {
							...(first.session as SessionRecord),
							pageviews: 12,
							events: 12,
						},
						scoring: {},
					}),
				),
			);
			const rows = await pool.query("select kind from sessions where id=$1", [
				first.sessionId,
			]);
			expect(rows.rows).toEqual([
				{ kind: prior === "browser" ? "bot" : "person" },
			]);
		},
	);
	it("does not satisfy hostname checks, silence baselines or the attribution cutoff", async () => {
		const { pool, id, crawler } = await setup("crawler-checks");
		await store.insertBatch([
			crawler,
			...[1, 7, 14, 15].map((day) => ({
				...crawler,
				origin: "request" as const,
				receivedAt: new Date(START - day * DAY - 1),
			})),
		]);
		const hostnames = ["crawler-checks.test"];
		expect
			.soft(
				(await store.hostnameActivity({ siteId: id, hostnames }))[0]
					?.lastBrowserEventAt,
			)
			.toBeNull();
		expect
			.soft(
				await PgEventStore.silenceEvidence(pool, {
					siteId: id,
					now: new Date(START),
					zone: "UTC",
					minutes: 60,
					threshold: 1,
				}),
			)
			.toEqual({ lastEventAt: null, expected: false, history: false });
		const db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool }) });
		expect(await collectingSince(db, id)).toBeNull();
	});
});

describe("locked session scoring (#113)", () => {
	const evidence = async (n: number, now = START) => {
		const batch = session(site.people, n, "person", START, 3000);
		const ref = batch[0] as NewEvent;
		const record = ref.session as SessionRecord;
		const pg = new PgEventStore(scratch().pool, { now: () => new Date(now) });
		const marked = Array.from(
			{ length: 60 },
			(_, i): NewEvent => ({
				...ref,
				receivedAt: new Date(START + 50 * i),
				automation: ["webdriver"],
				session: { ...record, pageviews: 60, events: 60 },
				scoring: {},
			}),
		);
		await pg.insertBatch(marked);
		return { record, marked, pg };
	};
	async function check(id: string, kind: string) {
		const rows = await scratch().pool.query(
			"select s.kind,s.bot_reasons,s.bot_version,array_agg(distinct e.kind) as events from sessions s join events e on e.session_id=s.id where s.id=$1 group by s.id",
			[id],
		);
		expect(rows.rows).toEqual([
			{
				kind,
				events: [kind],
				bot_version: 1,
				bot_reasons:
					kind === "bot"
						? [
								"The browser reported automation or named HeadlessChrome.",
								"The visitor opened many pages in a minute.",
							]
						: [],
			},
		]);
	}
	it("overrides a scored bot in default reports, including later writes, and restores the original evidence", async () => {
		const { record, marked, pg } = await evidence(1181);
		const id = record.siteId,
			actor = {
				type: "visitor" as const,
				actor: record.visitorId.toString("hex"),
			};
		const visible = async () =>
			(
				await pg.listActors({
					siteId: id,
					timeZone: "UTC",
					range: RANGE,
					asOf: new Date(START + 60000),
					filters: [],
					hasEvent: null,
					identified: null,
					sort: "last_seen",
					direction: "desc",
					limit: 500,
					after: null,
				})
			).rows.some((row) => row.actor === actor.actor);
		await check(record.id, "bot");
		expect(await visible()).toBe(false);
		const key = "k".repeat(12);
		await pg.writeOverride(id, actor, "person", key);
		expect(await pg.readOverride(id, actor)).toMatchObject({
			kind: "person",
			keyId: key,
			at: expect.any(Date),
		});
		expect(await pg.readOverride(site.others, actor)).toBeNull();
		expect(await visible()).toBe(true);
		expect(await pg.isScoredBot(id, record.id)).toBe(false);
		await pg.insertBatch(marked);
		const later = session(id, 1181, "agent", START + 4000, 3000);
		await pg.insertBatch(later);
		expect(
			(
				await scratch().pool.query(
					"select distinct kind from events where site_id=$1 and visitor_id=$2",
					[id, record.visitorId],
				)
			).rows,
		).toEqual([{ kind: "person" }]);
		expect(await pg.writeOverride(id, actor, null, null)).toBeNull();
		expect(await pg.readOverride(id, actor)).toBeNull();
		await check(record.id, "bot");
		expect(
			(
				await scratch().pool.query(
					"select distinct kind from events where session_id=$1",
					[later[0]?.sessionId],
				)
			).rows,
		).toEqual([{ kind: "agent" }]);
	});
	it("moves just the linked session from visitor to account, retaining proof and agent marks underneath", async () => {
		const { record, marked, pg } = await evidence(1182);
		const id = record.siteId,
			actor = { type: "user" as const, actor: "overridden/user" },
			visitor = {
				type: "visitor" as const,
				actor: record.visitorId.toString("hex"),
			};
		await pg.writeOverride(id, visitor, "person", null);
		await pg.writeOverride(id, actor, "bot", null);
		const link = {
			siteId: id,
			sessionId: record.id,
			visitorId: record.visitorId,
			userId: actor.actor,
			at: new Date(START + 4000),
			proof: "backend" as const,
		};
		await pg.linkSession(link);
		expect(await pg.isScoredBot(id, record.id)).toBe(true);
		await pg.writeOverride(id, visitor, null, null);
		await pg.linkSession({ ...link, kind: "agent" });
		await pg.insertBatch(marked);
		expect(await pg.isScoredBot(id, record.id)).toBe(true);
		await pg.writeOverride(id, actor, null, null);
		await check(record.id, "agent");
	});
	it("keeps scoring beneath a person override when a new session opens", async () => {
		const target = {
			type: "visitor" as const,
			actor: visitor(1183).toString("hex"),
		};
		await store.writeOverride(site.people, target, "person", null);
		const { record, pg } = await evidence(1183);
		expect(await pg.isScoredBot(site.people, record.id)).toBe(false);
		await pg.writeOverride(site.people, target, null, null);
		await check(record.id, "bot");
	});
	it("keeps a closed decision on a later write with different thresholds", async () => {
		const { record, marked } = await evidence(1101);
		await check(record.id, "bot");
		const later = new PgEventStore(scratch().pool, {
			now: () => new Date(START + 3600000),
		});
		await later.insertBatch(
			marked.map((e) => ({ ...e, scoring: { speed: 200 } })),
		);
		await check(record.id, "bot");
	});
	it("preserves the words and version assigned by an earlier release", async () => {
		const { record, marked, pg } = await evidence(1106);
		await scratch().pool.query(
			"update sessions set bot_version=0,bot_reasons=array['An earlier rule matched.'] where id=$1",
			[record.id],
		);
		await pg.insertBatch(marked);
		const answer = await pg.listActors({
			siteId: record.siteId,
			timeZone: "UTC",
			range: RANGE,
			asOf: new Date(START + 60000),
			filters: [],
			hasEvent: null,
			identified: null,
			sort: "last_seen",
			direction: "desc",
			limit: 100,
			after: null,
			kinds: ["bot"],
		});
		expect(
			answer.rows.find((r) => r.actor === record.visitorId.toString("hex"))
				?.botReasons,
		).toEqual(["An earlier rule matched."]);
		expect(
			(
				await scratch().pool.query(
					"select bot_version from sessions where id=$1",
					[record.id],
				)
			).rows,
		).toEqual([{ bot_version: 0 }]);
	});
	it("retains accepted rule kinds through a delayed flush without scoring old evidence (#255)", async () => {
		const later = START + 3600000;
		const { record, pg } = await evidence(8802, later);
		const ids = [record.id];
		for (const [i, ruleKind] of (["bot", "crawler"] as const).entries()) {
			const batch = session(site.people, 8803 + i, "person", START, 3000);
			const first = batch[0] as NewEvent;
			first.ruleKind = ruleKind;
			ids.push(first.sessionId as string);
			await pg.insertBatch(batch.map((e) => ({ ...e, scoring: {} })));
		}
		const { rows } = await scratch().pool.query(
			`select s.kind, s.bot_version, array_agg(distinct e.kind) as events
			 from sessions s join events e on e.session_id=s.id
			 where s.id=any($1::uuid[]) group by s.id order by array_position($1::uuid[],s.id)`,
			[ids],
		);
		expect(rows).toEqual(
			["person", "bot", "crawler"].map((kind) => ({
				kind,
				bot_version: null,
				events: [kind],
			})),
		);
	});
	it("does not score a replay on a closed person's session", async () => {
		const batch = session(site.people, 1102, "person", START, 3000);
		const ref = batch[0] as NewEvent;
		const active = new PgEventStore(scratch().pool, {
			now: () => new Date(START),
		});
		await active.insertBatch(batch.map((e) => ({ ...e, scoring: {} })));
		await check(ref.sessionId as string, "person");
		const later = new PgEventStore(scratch().pool, {
			now: () => new Date(START + 3600000),
		});
		await later.insertBatch(
			Array.from({ length: 60 }, (_, i) => ({
				...ref,
				automation: ["webdriver"] as ["webdriver"],
				session: {
					...(ref.session as SessionRecord),
					pageviews: 63,
					events: 64,
				},
				receivedAt: new Date(START + 50 * i),
				scoring: {},
			})),
		);
		expect(
			(
				await scratch().pool.query("select kind from sessions where id=$1", [
					ref.sessionId,
				])
			).rows,
		).toEqual([{ kind: "person" }]);
	});
	it("combines script-free cadence only after this site has a script", async () => {
		const pg = new PgEventStore(scratch().pool, { now: () => new Date(START) });
		const newSite = await new PgSiteStore(scratch().pool).create({
			slug: "cadence",
			name: "Cadence",
			hostnames: ["cadence.test"],
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: {},
		});
		const on = newSite.id;
		const visit = async (n: number) => {
			const ref = session(on, n, "person", START, 11000)[0] as NewEvent;
			await pg.insertBatch(
				Array.from(
					{ length: 12 },
					(_, i): NewEvent => ({
						...ref,
						origin: "request",
						receivedAt: new Date(START + i * 1000),
						session: {
							...(ref.session as SessionRecord),
							pageviews: 12,
							events: 12,
						},
						scoring: {},
					}),
				),
			);
			return pg.isScoredBot(on, ref.sessionId as string);
		};
		expect(await visit(1210)).toBe(false);
		await pg.insertBatch(session(on, 1211, "person", START - 60000, 3000));
		expect(await visit(1212)).toBe(true);
	});
	it("counts the session burst for one visitor on one site only", async () => {
		const pg = new PgEventStore(scratch().pool, { now: () => new Date(START) });
		for (let i = 0; i < 8; i++) {
			const ref = session(
				site.people,
				1213,
				"person",
				START + i * 1000,
				0,
			)[0] as NewEvent;
			await pg.insertBatch([{ ...ref, automation: ["headless"], scoring: {} }]);
			expect(await pg.isScoredBot(site.people, ref.sessionId as string)).toBe(
				i === 7,
			);
			expect(await pg.isScoredBot(site.others, ref.sessionId as string)).toBe(
				false,
			);
		}
	});
	it("protects only a live checkout, including a later flush", async () => {
		const { record, marked, pg } = await evidence(1105);
		const actor = {
			type: "visitor" as const,
			actor: record.visitorId.toString("hex"),
		};
		const money = new PgRevenueStore(scratch().pool);
		for (const livemode of [false, true]) {
			await pg.writeOverride(record.siteId, actor, "bot", null);
			await money.record({
				siteId: record.siteId,
				provider: "test",
				providerObjectId: "p",
				type: "payment",
				paymentObjectId: null,
				occurredAt: new Date(START + 5000),
				receivedAt: new Date(START + 5000),
				currency: "USD",
				amountMinor: 100,
				settledAmountMinor: null,
				settledCurrency: null,
				livemode,
				customerRef: null,
				subscriptionRef: null,
				productRef: null,
				userId: null,
				explicitIds: {
					sessionId: record.id,
					visitorId: record.visitorId.toString("hex"),
				},
			});
			await pg.insertBatch(marked);
			expect(await pg.isScoredBot(record.siteId, record.id)).toBe(true);
			await pg.writeOverride(record.siteId, actor, null, null);
			await check(record.id, livemode ? "person" : "bot");
		}
	});
	it("counts every kind on the right grain including server events without a session", async () => {
		const events = await breakdown(
			"kind",
			["events"],
			[],
		)(site.mixed, ALL_KINDS);
		expect(events.rows.map((r) => r.value).sort()).toEqual(
			[...ALL_KINDS].sort(),
		);
		const sessions = await breakdown(
			"kind",
			["sessions"],
			[],
		)(site.mixed, ["bot"]);
		expect(sessions.rows.map((r) => r.value)).toEqual(["bot"]);
	});
	for (const agent of [false, true])
		it(
			"rescues a proven session and never reclassifies it, agent " + agent,
			async () => {
				const { record, marked, pg } = await evidence(agent ? 1103 : 1104);
				await check(record.id, "bot");
				await pg.linkSession({
					siteId: record.siteId,
					visitorId: record.visitorId,
					sessionId: record.id,
					userId: "protected",
					at: new Date(START + 4000),
					proof: agent ? "backend" : "browser_proof",
					...(agent && { kind: "agent" as const }),
				});
				await check(record.id, agent ? "agent" : "person");
				await pg.insertBatch(marked);
				await check(record.id, agent ? "agent" : "person");
			},
		);
});

it("keeps all events of a session in the rule kind until trusted proof (#255)", async () => {
	const batch = session(site.people, 8801, "person", START, 3000);
	const pg = new PgEventStore(scratch().pool, { now: () => new Date(START) });
	const row = batch[0] as NewEvent;
	const record = row.session as SessionRecord;
	async function check(kind: string) {
		const { rows } = await scratch().pool.query(
			"select s.kind,array_agg(distinct e.kind) as events from sessions s join events e on e.session_id=s.id where s.id=$1 group by s.id",
			[record.id],
		);
		expect(rows).toEqual([{ kind, events: [kind] }]);
	}
	await pg.insertBatch(batch);
	await pg.insertBatch([{ ...row, ruleKind: "bot" }, row]);
	await check("bot");
	const target = {
		type: "visitor" as const,
		actor: record.visitorId.toString("hex"),
	};
	await pg.writeOverride(record.siteId, target, "person", null);
	await check("person");
	await pg.insertBatch([{ ...row, ruleKind: "crawler" }]);
	await check("person");
	await pg.writeOverride(record.siteId, target, null, null);
	await check("crawler");
	await pg.linkSession({
		siteId: record.siteId,
		sessionId: record.id,
		visitorId: record.visitorId,
		userId: "rule-test",
		proof: "backend",
		at: record.lastActivityAt,
	});
	await pg.insertBatch([{ ...row, ruleKind: "bot" }]);
	await check("person");
});

it("restores each server event's own mark including new writes and keeps other accounts untouched", async () => {
	const id = site.people,
		user = "override-server",
		target = { type: "user" as const, actor: user },
		now = new Date(START + 9000);
	const kinds = async () =>
		(
			await scratch().pool.query(
				"select kind from events where site_id=$1 and origin='server' and user_id in ($2,$3) order by received_at",
				[id, user, user + "2"],
			)
		).rows.map((r) => r.kind);
	await store.insertServerEvents(
		[
			serverEvent(id, user, "agent", START),
			serverEvent(id, user + "2", "person", START + 1),
		],
		now,
	);
	await store.writeOverride(id, target, "bot", null);
	await store.insertServerEvents(
		[serverEvent(id, user, "crawler", START + 2)],
		now,
	);
	expect(await kinds()).toEqual(["bot", "person", "bot"]);
	await store.writeOverride(id, target, "person", null);
	expect(await kinds()).toEqual(["person", "person", "person"]);
	await store.writeOverride(id, target, null, null);
	expect(await kinds()).toEqual(["agent", "person", "crawler"]);
});

it("serializes a new visitor session behind a waiting edit without stopping other visitors", async () => {
	const id = site.people,
		n = 1290,
		target = { type: "visitor" as const, actor: visitor(n).toString("hex") };
	const first = session(id, n, "person", START, 3000);
	await store.insertBatch(first);
	const pool = scratch().pool;
	const client = await pool.connect();
	await client.query("begin");
	const wait = async (count: number) => {
		const deadline = Date.now() + 5000;
		while (Date.now() < deadline) {
			const { rows } = await pool.query(
				"select count(*)::int as n from pg_stat_activity where datname=current_database() and wait_event_type='Lock'",
			);
			if (rows[0].n >= count) return;
			await new Promise((r) => setTimeout(r, 20));
		}
		throw Error("The edit and the insert must serialize.");
	};
	try {
		await client.query("select id from sessions where id=$1 for update", [
			first[0]?.sessionId,
		]);
		const edit = store.writeOverride(id, target, "bot", null);
		await wait(1);
		const later = store.insertBatch(
			session(id, n, "person", START + 4000, 3000),
		);
		await wait(2);
		await store.insertBatch(session(id, n + 1, "person", START + 4000, 3000));
		await client.query("commit");
		await Promise.all([edit, later]);
		const rows = await pool.query(
			"select kind,count(*)::int as n from events where site_id=$1 and visitor_id=$2 group by kind",
			[id, visitor(n)],
		);
		expect(rows.rows).toEqual([{ kind: "bot", n: 8 }]);
	} finally {
		await client.query("rollback");
		client.release();
	}
});

it("a user edit waiting for a linked session includes the writer's newly committed event", async () => {
	const id = site.people;
	const rows = session(id, 1299, "person", START, 3000);
	await store.insertBatch(rows);
	const first = rows[0] as NewEvent;
	const record = first.session as SessionRecord;
	const actor = { type: "user" as const, actor: "pending-session" };
	await store.linkSession({
		siteId: id,
		sessionId: record.id,
		visitorId: record.visitorId,
		userId: actor.actor,
		at: new Date(START + 4000),
		proof: "backend",
	});
	const pool = scratch().pool;
	const client = await pool.connect();
	try {
		await client.query("begin");
		// Hold the session and insert a page, just like an in-flight batch.
		await client.query("update sessions set last_activity_at=$2 where id=$1", [
			record.id,
			new Date(START + 5000),
		]);
		await client.query(
			`insert into events(received_at,site_id,type,visitor_id,session_id,hostname,path,properties,params,has_click_id,kind)
 select $2,site_id,type,visitor_id,session_id,hostname,path,properties,params,has_click_id,kind from events where session_id=$1 and type='pageview' limit 1`,
			[record.id, new Date(START + 5000)],
		);
		const edit = store.writeOverride(id, actor, "bot", null);
		const deadline = Date.now() + 5000;
		while (
			!(
				await pool.query(
					"select 1 from pg_stat_activity where datname=current_database() and wait_event_type='Lock'",
				)
			).rowCount
		) {
			if (Date.now() > deadline)
				throw Error("The edit must wait for the linked session.");
			await new Promise((resolve) => setTimeout(resolve, 15));
		}
		await client.query("commit");
		await edit;
		const result = await pool.query(
			"select kind,count(*)::int as n from events where session_id=$1 group by kind",
			[record.id],
		);
		expect(result.rows).toEqual([{ kind: "bot", n: 5 }]);
	} finally {
		await client.query("rollback");
		client.release();
	}
});

it("reports traffic shares on the chosen kinds and lists only that site's bot sessions, with reasons and corrections", async () => {
	const id = site.people;
	const batch = session(id, 2083, "person", START + 2000, 3000);
	await store.insertBatch(batch);
	const target = {
		type: "visitor" as const,
		actor: visitor(2083).toString("hex"),
	};
	await store.writeOverride(id, target, "bot", null);
	const query = {
		timeZone: "UTC",
		range: RANGE,
		siteId: id,
		includeSessions: true,
		kinds: ["bot"] as ActorKind[],
	};
	const result = await store.traffic(query);
	expect(result.days.length).toBeGreaterThan(0);
	expect(result.days.every((day) => day.kind === "bot")).toBe(true);
	expect(
		result.sessions.some(
			(s) => s.actor === target.actor && s.override?.by === "owner",
		),
	).toBe(true);
	expect(result.reasons.some((r) => r.reason.includes("operator"))).toBe(true);
	expect(
		(await store.traffic({ ...query, siteId: site.others })).sessions.some(
			(s) => s.actor === target.actor,
		),
	).toBe(false);
	const people = await store.traffic({ ...query, kinds: ["person"] });
	expect(people.sessions).toEqual([]);
	expect(people.reasons).toEqual([]);
	expect(people.days.every((day) => day.kind === "person")).toBe(true);
});
