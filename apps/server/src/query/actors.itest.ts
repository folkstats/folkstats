import { resolve } from "node:path";
import { errorBodySchema } from "@folkstats/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import { runMigrations } from "../db/migrate.js";
import { createEventBuffer, type EventBuffer } from "../event-buffer.js";
import type { NewEvent, SessionRecord } from "../store/event-store.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgOwnerStore } from "../store/pg-owner-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import type { Site } from "../store/site-store.js";
import {
	captureLogger,
	ownerSession,
	get as plainGet,
	serveApp,
	type TestSession,
	testOptions,
} from "../test-helpers.js";
import { useScratchDatabase } from "../testing/scratch.js";
import type { VisitorResolver } from "../visitors.js";

/**
 * The actors list (#68) on a real database, with a fixture worked out by
 * hand. Every expected list below is written out, and none is computed by
 * the code under test.
 *
 * Site A is in UTC. Every time is UTC. The range of most tests is
 * 2026-11-10 to 2026-11-12, both days included, so `[11-10, 11-13)`.
 *
 * The sessions of site A. A link is made through the store's one way to make
 * one (`linkSession`), at the time given.
 *
 *   S1  v1  11-10 09:00 to 09:20  search, google, landing `/`. Events: page
 *           view, `signup` at 09:10, page view. Linked to u-alice at 09:10.
 *   S2  v2  11-11 15:00 to 15:05  direct. Linked to u-alice at 15:01.
 *   S3  v3  11-10 10:00 to 10:30  social, facebook, referrer facebook.com,
 *           landing `/blog/post`. No link.
 *   S4  v4  11-11 08:00 to 08:01  referral, news.example, referrer
 *           news.example. No link.
 *   S5  v4  11-11 12:00 to 12:10  search, google. Event `pricing` at 12:05.
 *           No link.
 *   S6  v5  11-12 09:00 to 09:05  direct. Linked to u-carol at 09:01.
 *   S7  v5  11-12 10:00 to 10:02  direct. Linked to u-dave at 10:01, which
 *           makes v5 shared (two people behind one network, one hash).
 *   S8  v5  11-12 11:00 to 11:01  direct. No link, and none can be made.
 *   S9  v6  11-12 13:00 to 13:10  email, newsletter, campaign `winter`.
 *           Linked to u-erin at 13:01.
 *   S10 v6  11-12 14:00 to 14:30  paid, google. Linked to u-frank at 14:01,
 *           which makes v6 shared. v6 has no session without a link.
 *   S11 v7  11-09 23:50 to 11-10 00:10  direct. Event `signup` at 11-10
 *           00:05, inside the range, in a session that started before it.
 *   S12 v8  11-13 09:00 to 09:10  direct. After the range.
 *
 * Server events of site A. u-bob `signup` at 11-10 12:00 and `api_call` at
 * 11-11 18:00. u-alice `renewed` at 11-12 08:00.
 *
 * Site B holds a session of v3 on 11-10 10:00 to 10:05 (the same bytes as
 * A's v3) and a server event of u-alice at 11-12 20:00. Neither reaches A.
 *
 * The actors of A in the range, newest last seen first.
 *
 *   actor    type     sessions  first seen    last seen     first source
 *   u-frank  user     1         11-12 14:00   11-12 14:30   paid, google
 *   u-erin   user     1         11-12 13:00   11-12 13:10   email, newsletter
 *   v5       visitor  1         11-12 11:00   11-12 11:01   direct, null (shared)
 *   u-dave   user     1         11-12 10:00   11-12 10:02   direct, null
 *   u-carol  user     1         11-12 09:00   11-12 09:05   direct, null
 *   u-alice  user     2         11-10 09:00   11-12 08:00   search, google
 *   u-bob    user     0         11-10 12:00   11-11 18:00   null
 *   v4       visitor  2         11-11 08:00   11-11 12:10   referral, news.example
 *   v3       visitor  1         11-10 10:00   11-10 10:30   social, facebook
 *
 * u-carol and u-dave share v5, and u-erin and u-frank share v6. They are four
 * rows, and none is joined to another or to a visitor on the hash.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

let session: TestSession | undefined;
const owners = () => new PgOwnerStore(scratch().pool);
const get: typeof plainGet = (port, path, options = {}) =>
	plainGet(port, path, {
		...options,
		headers: { ...session?.headers, ...options.headers },
	});

let a: Site;
let b: Site;
let store: PgEventStore;
let buffer: EventBuffer;
let visitors: VisitorResolver;
let port = 0;
let close: () => Promise<void> = async () => {};
let clock = new Date("2026-11-20T12:00:00Z");
const { logger } = captureLogger();

const hex = (n: number) => Buffer.alloc(16, n).toString("hex");
const uuid = (n: number) =>
	`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

interface Fix {
	n: number;
	visitor: number;
	start: string;
	end: string;
	channel: "search" | "direct" | "social" | "referral" | "email" | "paid";
	source?: string;
	referrer?: string;
	landing?: string;
	campaign?: string;
	/** Custom events, at a time and with a name. */
	custom?: [string, string][];
}

const at = (time: string) => new Date(`2026-${time}:00Z`);

function sessionEvents(site: Site, fix: Fix): NewEvent[] {
	const visitorId = Buffer.alloc(16, fix.visitor);
	const times = [
		fix.start,
		...(fix.custom ?? []).map(([time]) => time),
		fix.end,
	].sort();
	const record: SessionRecord = {
		id: uuid(fix.n),
		siteId: site.id,
		visitorId,
		startedAt: at(fix.start),
		lastActivityAt: at(fix.end),
		entryPage: fix.landing ?? "/",
		exitPage: "/",
		pageviews: 2,
		events: times.length,
		source: {
			channel: fix.channel,
			source: fix.source ?? null,
			referrerHost: fix.referrer ?? null,
			utmSource: null,
			utmMedium: null,
			utmCampaign: fix.campaign ?? null,
			utmTerm: null,
			utmContent: null,
			landingPage: fix.landing ?? "/",
			rulesVersion: 1,
		},
	};
	const base = {
		siteId: site.id,
		properties: {},
		hostname: "a.test",
		params: {},
		hasClickId: false,
		visitorId,
		sessionId: record.id,
		session: record,
	};
	return [
		{
			...base,
			type: "pageview",
			name: null,
			receivedAt: at(fix.start),
			path: fix.landing ?? "/",
		},
		...(fix.custom ?? []).map(([time, name]) => ({
			...base,
			type: "event",
			name,
			receivedAt: at(time),
			path: "/",
		})),
		{
			...base,
			type: "pageview",
			name: null,
			receivedAt: at(fix.end),
			path: "/",
		},
	];
}

const A_SESSIONS: Fix[] = [
	{
		n: 1,
		visitor: 1,
		start: "11-10T09:00",
		end: "11-10T09:20",
		channel: "search",
		source: "google",
		custom: [["11-10T09:10", "signup"]],
	},
	{
		n: 2,
		visitor: 2,
		start: "11-11T15:00",
		end: "11-11T15:05",
		channel: "direct",
	},
	{
		n: 3,
		visitor: 3,
		start: "11-10T10:00",
		end: "11-10T10:30",
		channel: "social",
		source: "facebook",
		referrer: "facebook.com",
		landing: "/blog/post",
	},
	{
		n: 4,
		visitor: 4,
		start: "11-11T08:00",
		end: "11-11T08:01",
		channel: "referral",
		source: "news.example",
		referrer: "news.example",
	},
	{
		n: 5,
		visitor: 4,
		start: "11-11T12:00",
		end: "11-11T12:10",
		channel: "search",
		source: "google",
		custom: [["11-11T12:05", "pricing"]],
	},
	{
		n: 6,
		visitor: 5,
		start: "11-12T09:00",
		end: "11-12T09:05",
		channel: "direct",
	},
	{
		n: 7,
		visitor: 5,
		start: "11-12T10:00",
		end: "11-12T10:02",
		channel: "direct",
	},
	{
		n: 8,
		visitor: 5,
		start: "11-12T11:00",
		end: "11-12T11:01",
		channel: "direct",
	},
	{
		n: 9,
		visitor: 6,
		start: "11-12T13:00",
		end: "11-12T13:10",
		channel: "email",
		source: "newsletter",
		campaign: "winter",
	},
	{
		n: 10,
		visitor: 6,
		start: "11-12T14:00",
		end: "11-12T14:30",
		channel: "paid",
		source: "google",
	},
	{
		n: 11,
		visitor: 7,
		start: "11-09T23:50",
		end: "11-10T00:10",
		channel: "direct",
		custom: [["11-10T00:05", "signup"]],
	},
	{
		n: 12,
		visitor: 8,
		start: "11-13T09:00",
		end: "11-13T09:10",
		channel: "direct",
	},
];

const LINKS: [number, number, string, string][] = [
	// session, visitor, user, time
	[1, 1, "u-alice", "11-10T09:10"],
	[2, 2, "u-alice", "11-11T15:01"],
	[6, 5, "u-carol", "11-12T09:01"],
	[7, 5, "u-dave", "11-12T10:01"],
	[9, 6, "u-erin", "11-12T13:01"],
	[10, 6, "u-frank", "11-12T14:01"],
];

async function link(
	site: Site,
	n: number,
	visitor: number,
	userId: string,
	time: Date,
) {
	return store.linkSession({
		siteId: site.id,
		sessionId: uuid(n),
		visitorId: Buffer.alloc(16, visitor),
		userId,
		proof: "backend",
		at: time,
	});
}

let serverKey = 0;
async function serverEvent(
	site: Site,
	userId: string,
	name: string,
	time: Date,
) {
	serverKey++;
	await store.insertServerEvents(
		[
			{
				siteId: site.id,
				userId,
				type: "event",
				name,
				receivedAt: time,
				properties: {},
				idempotencyKey: `fixture-${serverKey}`,
			},
		],
		time,
	);
}

beforeAll(async () => {
	const pool = scratch().pool;
	await runMigrations({ pool, directory });
	session = await ownerSession(owners());
	await pool.query(
		`create table events_2026_11 partition of events for values from ('2026-11-01T00:00:00Z') to ('2026-12-01T00:00:00Z')`,
	);
	const sites = new PgSiteStore(pool);
	store = new PgEventStore(pool);
	const base = {
		baseCurrency: "USD",
		settings: { analytics_mode: "extended" as const },
		timeZone: "UTC",
	};
	a = await sites.create({
		...base,
		slug: "a",
		name: "A",
		hostnames: ["a.test"],
	});
	b = await sites.create({
		...base,
		slug: "b",
		name: "B",
		hostnames: ["b.test"],
	});
	await store.insertBatch([
		...A_SESSIONS.flatMap((fix) => sessionEvents(a, fix)),
		...sessionEvents(b, {
			n: 13,
			visitor: 3,
			start: "11-10T10:00",
			end: "11-10T10:05",
			channel: "direct",
		}),
	]);
	const outcomes = [];
	for (const [n, visitor, user, time] of LINKS) {
		outcomes.push((await link(a, n, visitor, user, at(time))).outcome);
	}
	// The second user on v5 and on v6 marks the visitor id as shared, and the
	// link of that second session is still made (rule 5 of #79).
	expect(outcomes).toEqual([
		"linked",
		"linked",
		"linked",
		"shared",
		"linked",
		"shared",
	]);
	// No link can be made on a shared visitor id.
	expect((await link(a, 8, 5, "u-carol", at("11-12T11:00"))).outcome).toBe(
		"refused",
	);
	await serverEvent(a, "u-bob", "signup", at("11-10T12:00"));
	await serverEvent(a, "u-bob", "api_call", at("11-11T18:00"));
	await serverEvent(a, "u-alice", "renewed", at("11-12T08:00"));
	await serverEvent(b, "u-alice", "renewed", at("11-12T20:00"));
	buffer = createEventBuffer({ store, logger });
	const options = testOptions({
		sink: buffer,
		owners: owners(),
		dashboardOrigin: "http://127.0.0.1:9",
		store,
		sites,
		logger,
		now: () => clock,
	});
	visitors = options.visitors;
	const app = createApp(options);
	const served = await serveApp(app, logger);
	port = served.port;
	close = served.close;
});
afterAll(async () => {
	await close();
});

interface Reply {
	status: number;
	text: string;
	// biome-ignore lint/suspicious/noExplicitAny: a test reads whatever came back
	json: any;
}

async function list(body: object, site: Site = a): Promise<Reply> {
	const payload = JSON.stringify(body);
	const res = await get(port, `/v1/sites/${site.id}/query/actors`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"content-length": String(Buffer.byteLength(payload)),
		},
		body: payload,
	});
	const text = res.body.toString();
	return { status: res.status, text, json: JSON.parse(text) };
}

const RANGE = { from: "2026-11-10", to: "2026-11-12" };

/** The actors of a list, as a short name each: a user id, or `v` and the visitor's number. */
async function names(body: object, site: Site = a): Promise<string[]> {
	const reply = await list({ range: RANGE, limit: 100, ...body }, site);
	expect(reply.status, reply.text).toBe(200);
	expect(reply.json.next_cursor).toBeNull();
	return reply.json.rows.map((row: { type: string; actor: string }) =>
		row.type === "user"
			? row.actor
			: `v${Number.parseInt(row.actor.slice(0, 2), 16)}`,
	);
}

const ROW = (
	actor: string,
	type: "user" | "visitor",
	sessions: number,
	first: string,
	last: string,
	source: { channel: string; source: string | null } | null,
	shared = false,
) => ({
	actor,
	type,
	kind: "person",
	first_seen: `2026-${first}:00.000Z`,
	last_seen: `2026-${last}:00.000Z`,
	sessions,
	first_source: source,
	shared,
});

const ALL_ROWS = [
	ROW("u-frank", "user", 1, "11-12T14:00", "11-12T14:30", {
		channel: "paid",
		source: "google",
	}),
	ROW("u-erin", "user", 1, "11-12T13:00", "11-12T13:10", {
		channel: "email",
		source: "newsletter",
	}),
	ROW(
		hex(5),
		"visitor",
		1,
		"11-12T11:00",
		"11-12T11:01",
		{ channel: "direct", source: null },
		true,
	),
	ROW("u-dave", "user", 1, "11-12T10:00", "11-12T10:02", {
		channel: "direct",
		source: null,
	}),
	ROW("u-carol", "user", 1, "11-12T09:00", "11-12T09:05", {
		channel: "direct",
		source: null,
	}),
	ROW("u-alice", "user", 2, "11-10T09:00", "11-12T08:00", {
		channel: "search",
		source: "google",
	}),
	ROW("u-bob", "user", 0, "11-10T12:00", "11-11T18:00", null),
	ROW(hex(4), "visitor", 2, "11-11T08:00", "11-11T12:10", {
		channel: "referral",
		source: "news.example",
	}),
	ROW(hex(3), "visitor", 1, "11-10T10:00", "11-10T10:30", {
		channel: "social",
		source: "facebook",
	}),
];

describe("the rows", () => {
	it("are every actor of the range, each with its numbers, newest last seen first", async () => {
		const reply = await list({ range: RANGE, limit: 100 });
		expect(reply.status, reply.text).toBe(200);
		expect(reply.json.rows).toEqual(ALL_ROWS);
		expect(reply.json.site_id).toBe(a.id);
		expect(reply.json.range).toEqual({
			from: "2026-11-10T00:00:00.000Z",
			to: "2026-11-13T00:00:00.000Z",
			from_date: "2026-11-10",
			to_date: "2026-11-12",
			time_zone: "UTC",
		});
		expect(reply.json.as_of).toBe("2026-11-20T11:59:55.000Z");
		expect(reply.json.next_cursor).toBeNull();
		expect(reply.json.freshness.kinds.server.last_event_at).toBe(
			"2026-11-12T08:00:00.000Z",
		);
	});

	it("keep two users behind one network apart, and never join a user to a visitor on the hash", async () => {
		const rows = (await list({ range: RANGE, limit: 100 })).json.rows as {
			actor: string;
		}[];
		const actors = rows.map((row) => row.actor);
		for (const user of ["u-carol", "u-dave", "u-erin", "u-frank"]) {
			expect(actors.filter((actor) => actor === user)).toHaveLength(1);
		}
		// v5's session with no link is its own row, marked shared. v6 has none.
		expect(actors).toContain(hex(5));
		expect(actors).not.toContain(hex(6));
		expect(actors).toHaveLength(9);
	});

	it("never reach another site, which holds the same visitor id and the same user id", async () => {
		expect(await names({}, b)).toEqual(["u-alice", "v3"]);
		const bRows = (await list({ range: RANGE }, b)).json.rows;
		expect(bRows[0].last_seen).toBe("2026-11-12T20:00:00.000Z");
		expect(bRows[0].sessions).toBe(0);
		expect(bRows[1].last_seen).toBe("2026-11-10T10:05:00.000Z");
	});

	it("hold no page, campaign, referrer or event name", async () => {
		const text = (await list({ range: RANGE, limit: 100 })).text;
		for (const word of [
			"/blog/post",
			"winter",
			"facebook.com",
			"signup",
			"pricing",
			"renewed",
		]) {
			expect(text).not.toContain(word);
		}
	});
});

describe("the sorts", () => {
	it("by last seen, oldest first", async () => {
		expect(await names({ direction: "asc" })).toEqual([
			"v3",
			"v4",
			"u-bob",
			"u-alice",
			"u-carol",
			"u-dave",
			"v5",
			"u-erin",
			"u-frank",
		]);
	});

	it("by sessions, most first, ties by last seen newest first", async () => {
		expect(await names({ sort: "sessions" })).toEqual([
			"u-alice",
			"v4",
			"u-frank",
			"u-erin",
			"v5",
			"u-dave",
			"u-carol",
			"v3",
			"u-bob",
		]);
	});

	it("by sessions, fewest first, ties still by last seen newest first", async () => {
		expect(await names({ sort: "sessions", direction: "asc" })).toEqual([
			"u-bob",
			"u-frank",
			"u-erin",
			"v5",
			"u-dave",
			"u-carol",
			"v3",
			"u-alice",
			"v4",
		]);
	});
});

describe("the filters", () => {
	const eq = (dimension: string, value: string) => ({
		filters: [{ dimension, operator: "eq", value }],
	});

	it("by channel keeps the actors with a session from it", async () => {
		expect(await names(eq("channel", "search"))).toEqual(["u-alice", "v4"]);
	});

	it("by source", async () => {
		expect(await names(eq("source", "google"))).toEqual([
			"u-frank",
			"u-alice",
			"v4",
		]);
	});

	it("by a channel the actor is not, which keeps an actor with any other session and drops one with none", async () => {
		expect(
			await names({
				filters: [{ dimension: "channel", operator: "neq", value: "direct" }],
			}),
		).toEqual(["u-frank", "u-erin", "u-alice", "v4", "v3"]);
	});

	it("by referrer host, campaign and landing page", async () => {
		expect(await names(eq("referrer_host", "news.example"))).toEqual(["v4"]);
		expect(await names(eq("utm_campaign", "winter"))).toEqual(["u-erin"]);
		expect(
			await names({
				filters: [
					{ dimension: "landing_page", operator: "contains", value: "BLOG" },
				],
			}),
		).toEqual(["v3"]);
	});

	it("keeps the whole row of an actor a filter keeps", async () => {
		const reply = await list({ range: RANGE, ...eq("channel", "direct") });
		const alice = reply.json.rows.find(
			(row: { actor: string }) => row.actor === "u-alice",
		);
		// Kept for S2, and counted with S1, which is search and came first.
		expect(alice).toEqual(ALL_ROWS[5]);
	});

	it("by an event keeps the actors with that event in the range, from a browser or a server", async () => {
		expect(await names({ has_event: "signup" })).toEqual(["u-alice", "u-bob"]);
		expect(await names({ has_event: "pricing" })).toEqual(["v4"]);
		expect(await names({ has_event: "renewed" })).toEqual(["u-alice"]);
		expect(await names({ has_event: "never-sent" })).toEqual([]);
	});

	it("by identified keeps users or visitors", async () => {
		expect(await names({ identified: true })).toEqual([
			"u-frank",
			"u-erin",
			"u-dave",
			"u-carol",
			"u-alice",
			"u-bob",
		]);
		expect(await names({ identified: false })).toEqual(["v5", "v4", "v3"]);
	});

	it("joins filters with AND", async () => {
		expect(
			await names({ identified: false, ...eq("channel", "search") }),
		).toEqual(["v4"]);
		expect(await names({ identified: false, has_event: "signup" })).toEqual([]);
		expect(
			await names({ has_event: "signup", ...eq("channel", "search") }),
		).toEqual(["u-alice"]);
	});

	it("lists people by default and by a filter on kind, and no one for the kinds nothing has yet (#249)", async () => {
		const everyone = await names({});
		expect(everyone.length).toBeGreaterThan(0);
		expect(
			await names({
				filters: [{ dimension: "kind", operator: "eq", value: "person" }],
			}),
		).toEqual(everyone);
		expect(
			await names({
				filters: [
					{ dimension: "kind", operator: "in", values: ["agent", "crawler"] },
				],
			}),
		).toEqual([]);
		expect(
			await names({
				filters: [{ dimension: "kind", operator: "neq", value: "bot" }],
			}),
		).toEqual(everyone);
	});

	it("refuses a kind that is not one, naming the field only", async () => {
		const reply = await list({
			range: RANGE,
			filters: [{ dimension: "kind", operator: "eq", value: "robot" }],
		});
		expect(reply.status).toBe(400);
		expect(errorBodySchema.safeParse(reply.json).success).toBe(true);
		expect(reply.json.error.code).toBe("validation_failed");
		expect(reply.json.error.message).toBe(
			"A filter on kind takes person, agent, bot or crawler, with eq, neq or in.",
		);
		expect(reply.json.error.fields).toEqual(["filters[].value"]);
		expect(JSON.stringify(reply.json)).not.toContain("robot");
	});
});

describe("paging", () => {
	function gate() {
		let resolve: () => void = () => {};
		const promise = new Promise<void>((done) => {
			resolve = done;
		});
		return { promise, resolve };
	}

	/** Every row of the list, read a few at a time, calling `between` after each page. */
	async function pages(
		body: object,
		limit: number,
		between: (page: number) => Promise<void>,
	): Promise<string[]> {
		const seen: string[] = [];
		let cursor: string | null = null;
		for (let page = 0; page < 50; page++) {
			const reply = await list({
				...body,
				limit,
				...(cursor === null ? {} : { cursor }),
			});
			expect(reply.status, reply.text).toBe(200);
			for (const row of reply.json.rows) {
				seen.push(
					row.type === "user"
						? row.actor
						: `v${Number.parseInt(row.actor.slice(0, 2), 16)}`,
				);
			}
			cursor = reply.json.next_cursor;
			if (cursor === null) return seen;
			await between(page);
		}
		throw new Error("The list did not end.");
	}

	it("returns every row exactly once while events and links arrive between pages", async () => {
		// A range that runs to the clock, so new events land inside it.
		const body = { range: { from: "2026-11-10", to: "2026-11-20" } };
		const expected = [
			"v8",
			"u-frank",
			"u-erin",
			"v5",
			"u-dave",
			"u-carol",
			"u-alice",
			"u-bob",
			"v4",
			"v3",
		];
		expect(await names(body)).toEqual(expected);
		const start = clock;
		let n = 100;
		const seen = await pages(body, 3, async (page) => {
			clock = new Date(start.getTime() + (page + 1) * 60_000);
			const now = (seconds: number) =>
				new Date(clock.getTime() - 30_000 + seconds * 1000);
			const t = (date: Date) => date.toISOString().slice(5, 16);
			// A new visitor, the newest of all.
			await store.insertBatch(
				sessionEvents(a, {
					n: n++,
					visitor: 40 + page,
					start: t(now(0)),
					end: t(now(1)),
					channel: "direct",
				}),
			);
			// The oldest actor comes back, so its last seen would be the newest.
			await store.insertBatch(
				sessionEvents(a, {
					n: n++,
					visitor: 3,
					start: t(now(2)),
					end: t(now(3)),
					channel: "search",
				}),
			);
			// v4's first session is linked to a user now.
			if (page === 0) await link(a, 4, 4, "u-gina", now(4));
			// A server event for a user the list has passed.
			await serverEvent(a, "u-frank", "api_call", now(5));
		});
		expect(seen).toEqual(expected);
		clock = start;
	});

	it("keeps a buffered return visit out of both pages, including during a slow flush (#202)", async () => {
		const body = { range: { from: "2026-11-10", to: "2026-11-20" }, limit: 1 };
		const release = gate();
		const insert = store.insertBatch.bind(store);
		const spy = vi
			.spyOn(store, "insertBatch")
			.mockImplementationOnce(async (batch) => {
				await release.promise;
				return insert(batch);
			});
		// v3 would jump ahead of u-alice, skipping v3 on page two.
		for (const event of sessionEvents(b, {
			n: 300,
			visitor: 3,
			start: "11-20T11:58",
			end: "11-20T11:59",
			channel: "direct",
		}))
			buffer.add(event);
		const flushing = buffer.flush();
		try {
			const first = (await list(body, b)).json;
			expect((await list(body, a)).json.as_of).toBe("2026-11-20T11:59:55.000Z");
			release.resolve();
			expect(await flushing).toBe(true);
			const second = (await list({ ...body, cursor: first.next_cursor }, b))
				.json;
			expect([...first.rows, ...second.rows].map((row) => row.actor)).toEqual([
				"u-alice",
				hex(3),
			]);
			expect(second.next_cursor).toBeNull();
			expect(first.as_of).toBe(at("11-20T11:58").toISOString());
			expect(second.as_of).toBe(first.as_of);
			expect((await list(body, b)).json.rows[0].actor).toBe(hex(3));
		} finally {
			release.resolve();
			spy.mockRestore();
			await flushing;
		}
	});

	it("keeps a slow identify out of both pages until a fresh list (#202)", async () => {
		const body = { range: { from: "2026-11-15", to: "2026-11-16" }, limit: 1 };
		const events = sessionEvents(b, {
			n: 301,
			visitor: 14,
			start: "11-15T12:00",
			end: "11-15T12:05",
			channel: "direct",
		});
		await store.insertBatch(events);
		await serverEvent(b, "u-first", "signup", at("11-16T12:00"));
		const open = vi
			.spyOn(visitors, "openSession")
			.mockResolvedValueOnce(events[0]?.session ?? null);
		const current = vi.spyOn(visitors, "isCurrent").mockReturnValueOnce(true);
		const entered = gate();
		const release = gate();
		const write = store.linkSession.bind(store);
		const spy = vi
			.spyOn(store, "linkSession")
			.mockImplementationOnce(async (input) => {
				entered.resolve();
				await release.promise;
				return write(input);
			});
		const start = clock;
		// Identify uses the auth clock. Issue a test session for the same date.
		const previousSession = session;
		session = await ownerSession(owners(), start);
		vi.useFakeTimers({ toFake: ["Date"], now: start });
		const payload = JSON.stringify({
			site: b.siteKey,
			user_id: "u-late",
			address: "192.0.2.1",
			user_agent: "Synthetic",
		});
		const request = get(port, "/v1/identify", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"content-length": String(Buffer.byteLength(payload)),
			},
			body: payload,
		});
		try {
			await Promise.race([
				entered.promise,
				request.then((reply) => {
					throw new Error(`Link did not wait: ${reply.status}`);
				}),
			]);
			clock = new Date(start.getTime() + 60_000);
			const first = (await list(body, b)).json;
			expect((await list(body, a)).json.as_of).toBe("2026-11-20T12:00:55.000Z");
			release.resolve();
			expect(JSON.parse((await request).body.toString()).outcome).toBe(
				"linked",
			);
			const second = (await list({ ...body, cursor: first.next_cursor }, b))
				.json;
			expect([...first.rows, ...second.rows].map((row) => row.actor)).toEqual([
				"u-first",
				hex(14),
			]);
			expect(second.next_cursor).toBeNull();
			expect(first.as_of).toBe(start.toISOString());
			expect(second.as_of).toBe(first.as_of);
			expect(await names({ range: body.range }, b)).toEqual([
				"u-first",
				"u-late",
			]);
		} finally {
			release.resolve();
			vi.useRealTimers();
			session = previousSession;
			spy.mockRestore();
			current.mockRestore();
			open.mockRestore();
			clock = start;
			await request;
		}
	});
});
