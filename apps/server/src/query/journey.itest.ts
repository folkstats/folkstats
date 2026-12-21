import { resolve } from "node:path";
import { normalizeTrackingPlan } from "@folkstats/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { runMigrations } from "../db/migrate.js";
import type { NewEvent, SessionRecord } from "../store/event-store.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgOwnerStore } from "../store/pg-owner-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import { PgTrackingPlanStore } from "../store/pg-tracking-plan-store.js";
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

/**
 * The journey (#74) on a real database, with a fixture worked out by hand.
 * Every expected journey below is written out, and none is computed by the
 * code under test.
 *
 * Site A is in UTC. The clock is 2026-11-20 12:00, so a journey is taken at
 * 11:59:55. Each session is written with its events, and a link is made
 * through the store's one way to make one (`linkSession`).
 *
 *   S1  v1  11-10 09:00  page view `/`, `signup` at 09:10 with a declared
 *           `plan` and an undeclared `note`, page view `/account` at 09:20.
 *           Linked to u-alice at 09:10 by the backend.
 *   S4  v1  11-10 11:00  page view. No link, so it is v1's and nobody's.
 *   S2  v2  11-11 15:00  page views at 15:00 and 15:05. Linked to u-alice at
 *           15:01 by a browser proof.
 *   S3  v3  11-11 15:00  the same start as S2. `click` at 15:00 is written
 *           before a page view at 15:00, so it has the lower id, then a page
 *           view at 15:02. Linked to u-alice at 15:00:30. Written before S2.
 *   S6  v5  11-12 09:00  linked to u-carol.
 *   S7  v5  11-12 10:00  linked to u-dave, which marks v5 shared.
 *   S8  v5  11-12 11:00  no link, and none can be made.
 *   S9  v9  started 60 seconds before the clock, page views at 60 and 50
 *           seconds before, and one 2 seconds before, after `as_of`. Linked
 *           to u-erin 55 seconds before the clock.
 *   S10 v10 started 120 seconds before the clock, linked to u-erin 3 seconds
 *           before it, after `as_of`.
 *
 * Server events of u-alice: `during` at 11-10 09:05, `tie` at 11-11 15:00,
 * and `zeta` then `alpha` at 11-12 08:00, written in that order.
 *
 * Site B holds a session of v1 (the same bytes) at 11-10 10:00 linked to
 * u-alice, and a server event of u-alice. Neither reaches A.
 *
 * u-alice's journey on A, in order:
 *
 *   S1 (09:00)  page view, signup, page view
 *   during      server event at 09:05, after S1 and all of its steps
 *   S2 (15:00)  page view, page view
 *   S3 (15:00)  click, page view at 15:00, page view at 15:02
 *   tie         server event at 15:00, after both sessions of that instant
 *   zeta, alpha server events at 08:00 the next day, by id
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
let port = 0;
let close: () => Promise<void> = async () => {};
const START = new Date("2026-11-20T12:00:00Z");
let clock = START;
const { logger } = captureLogger();

const hex = (n: number) => Buffer.alloc(16, n).toString("hex");
const uuid = (n: number) =>
	`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const at = (time: string) => new Date(`2026-${time}Z`);
const before = (seconds: number) => new Date(START.getTime() - seconds * 1000);

interface Step {
	at: Date;
	type: "pageview" | "event";
	name?: string;
	path?: string;
	properties?: Record<string, string | number | boolean>;
}

/** One session and its events, in the order given. */
function sessionEvents(
	site: Site,
	n: number,
	visitor: number,
	steps: Step[],
	source: { channel: "search" | "direct"; source?: string } = {
		channel: "direct",
	},
): NewEvent[] {
	const visitorId = Buffer.alloc(16, visitor);
	const times = steps.map((step) => step.at.getTime());
	const record: SessionRecord = {
		id: uuid(n),
		siteId: site.id,
		visitorId,
		startedAt: new Date(Math.min(...times)),
		lastActivityAt: new Date(Math.max(...times)),
		entryPage: steps[0]?.path ?? "/",
		exitPage: "/",
		pageviews: steps.filter((step) => step.type === "pageview").length,
		events: steps.length,
		source: {
			channel: source.channel,
			source: source.source ?? null,
			referrerHost: source.source === undefined ? null : "www.google.com",
			utmSource: null,
			utmMedium: null,
			utmCampaign: source.source === undefined ? null : "winter",
			utmTerm: null,
			utmContent: null,
			landingPage: steps[0]?.path ?? "/",
			rulesVersion: 1,
		},
	};
	return steps.map((step) => ({
		siteId: site.id,
		type: step.type,
		name: step.type === "event" ? (step.name ?? "custom") : null,
		receivedAt: step.at,
		properties: step.properties ?? {},
		hostname: "a.test",
		path: step.path ?? "/",
		params: {},
		hasClickId: false,
		visitorId,
		sessionId: record.id,
		session: record,
	}));
}

const pv = (time: Date, path = "/"): Step => ({
	at: time,
	type: "pageview",
	path,
});

async function link(
	site: Site,
	n: number,
	visitor: number,
	userId: string,
	time: Date,
	proof: "backend" | "browser_proof" = "backend",
) {
	return store.linkSession({
		siteId: site.id,
		sessionId: uuid(n),
		visitorId: Buffer.alloc(16, visitor),
		userId,
		proof,
		at: time,
	});
}

async function serverEvents(
	site: Site,
	userId: string,
	events: [string, Date][],
) {
	await store.insertServerEvents(
		events.map(([name, time]) => ({
			siteId: site.id,
			userId,
			type: "event",
			name,
			receivedAt: time,
			properties: {},
			hostname: null,
			path: null,
			params: {},
			hasClickId: false,
			idempotencyKey: `fixture-${site.slug}-${name}-${time.getTime()}`,
		})),
		events[0]?.[1] ?? START,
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
	const planStore = new PgTrackingPlanStore(pool);
	await planStore.replace(
		a.id,
		normalizeTrackingPlan({
			events: {
				signup: {
					description: "A sign-up.",
					properties: { plan: { type: "string", description: "The plan." } },
				},
				zeta: { description: "A server event." },
			},
		}),
	);
	// S3 is written before S2, so the order of their ids is not the order
	// they were written in.
	await store.insertBatch(
		sessionEvents(a, 3, 3, [
			{ at: at("11-11T15:00:00"), type: "event", name: "click" },
			pv(at("11-11T15:00:00"), "/s3"),
			pv(at("11-11T15:02:00"), "/s3-next"),
		]),
	);
	await store.insertBatch([
		...sessionEvents(
			a,
			1,
			1,
			[
				pv(at("11-10T09:00:00")),
				{
					at: at("11-10T09:10:00"),
					type: "event",
					name: "signup",
					path: "/signup",
					properties: { plan: "pro", note: "hi" },
				},
				pv(at("11-10T09:20:00"), "/account"),
			],
			{ channel: "search", source: "google" },
		),
		...sessionEvents(a, 4, 1, [pv(at("11-10T11:00:00"), "/later")]),
		...sessionEvents(a, 2, 2, [
			pv(at("11-11T15:00:00"), "/s2"),
			pv(at("11-11T15:05:00"), "/s2-next"),
		]),
		...sessionEvents(a, 6, 5, [pv(at("11-12T09:00:00"))]),
		...sessionEvents(a, 7, 5, [pv(at("11-12T10:00:00"))]),
		...sessionEvents(a, 8, 5, [pv(at("11-12T11:00:00"), "/anonymous")]),
		...sessionEvents(a, 9, 9, [pv(before(60)), pv(before(50)), pv(before(2))]),
		...sessionEvents(a, 10, 10, [pv(before(120))]),
		...sessionEvents(b, 20, 1, [pv(at("11-10T10:00:00"), "/on-b")]),
	]);
	const outcomes = [
		await link(a, 1, 1, "u-alice", at("11-10T09:10:00")),
		await link(a, 2, 2, "u-alice", at("11-11T15:01:00"), "browser_proof"),
		await link(a, 3, 3, "u-alice", at("11-11T15:00:30")),
		await link(a, 6, 5, "u-carol", at("11-12T09:01:00")),
		await link(a, 7, 5, "u-dave", at("11-12T10:01:00")),
		await link(a, 9, 9, "u-erin", before(55)),
		await link(a, 10, 10, "u-erin", before(3)),
		await link(b, 20, 1, "u-alice", at("11-10T10:01:00")),
	].map((result) => result.outcome);
	expect(outcomes).toEqual([
		"linked",
		"linked",
		"linked",
		"linked",
		"shared",
		"linked",
		"linked",
		"linked",
	]);
	await serverEvents(a, "u-alice", [
		["during", at("11-10T09:05:00")],
		["tie", at("11-11T15:00:00")],
	]);
	await serverEvents(a, "u-alice", [
		["zeta", at("11-12T08:00:00")],
		["alpha", at("11-12T08:00:00")],
	]);
	await serverEvents(b, "u-alice", [["on_b", at("11-12T20:00:00")]]);
	const app = createApp(
		testOptions({
			owners: owners(),
			dashboardOrigin: "http://127.0.0.1:9",
			store,
			sites,
			planStore,
			logger,
			now: () => clock,
		}),
	);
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

async function journey(body: object, site: Site = a): Promise<Reply> {
	const payload = JSON.stringify(body);
	const res = await get(port, `/v1/sites/${site.id}/query/journey`, {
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

const user = (actor: string) => ({ type: "user", actor });
const visitor = (n: number) => ({ type: "visitor", actor: hex(n) });

// biome-ignore lint/suspicious/noExplicitAny: an item as the API answers it
type Item = any;

/**
 * A journey as one word for each thing in it, in order: `S1` for a session's
 * header, `S1>…` for a step (its path or its name), and the name of a server
 * event. A header repeated on a later page is `S1+`.
 */
function words(items: Item[]): string[] {
	const out: string[] = [];
	for (const item of items) {
		if (item.kind === "server_event") {
			out.push(item.name);
			continue;
		}
		const n = Number(item.session_id.slice(-12));
		out.push(item.continued ? `S${n}+` : `S${n}`);
		for (const step of item.steps) {
			out.push(`S${n}>${step.type === "event" ? step.name : step.path}`);
		}
	}
	return out;
}

/** Every page of a journey, `limit` at a time, calling `between` after each page. */
async function pages(
	body: object,
	limit: number,
	between: (page: number) => Promise<void> = async () => {},
): Promise<Item[][]> {
	const all: Item[][] = [];
	let cursor: string | null = null;
	for (let page = 0; page < 100; page++) {
		const reply = await journey({
			...body,
			limit,
			...(cursor === null ? {} : { cursor }),
		});
		expect(reply.status, reply.text).toBe(200);
		all.push(reply.json.items);
		cursor = reply.json.next_cursor;
		if (cursor === null) return all;
		await between(page);
	}
	throw new Error("The journey did not end.");
}

const ALICE = [
	"S1",
	"S1>/",
	"S1>signup",
	"S1>/account",
	"during",
	"S2",
	"S2>/s2",
	"S2>/s2-next",
	"S3",
	"S3>click",
	"S3>/s3",
	"S3>/s3-next",
	"tie",
	"zeta",
	"alpha",
];

describe("session automation evidence (#112)", () => {
	it("unions signs within and across batches, without changing ordinary sessions", async () => {
		const events = sessionEvents(a, 81, 81, [
			pv(before(900)),
			pv(before(875)),
			pv(before(850)),
			pv(before(825)),
		]);
		await store.insertBatch(
			events
				.slice(0, 2)
				.map((e, i) => (i === 0 ? { ...e, automation: ["webdriver"] } : e)),
		);
		expect((await journey(visitor(81))).json.items[0]).toMatchObject({
			automation: ["webdriver"],
		});
		await store.insertBatch(
			events.slice(2, 3).map((e) => ({ ...e, automation: ["headless"] })),
		);
		await store.insertBatch(events.slice(3));
		expect((await journey(visitor(81))).json.items[0]).toMatchObject({
			automation: ["webdriver", "headless"],
		});
		expect((await journey(visitor(1))).json.items[0]).toMatchObject({
			automation: [],
		});
	});
});
describe("the order", () => {
	it("puts sessions by start and id, steps by time and id, and server events in place by time, after a session of the same instant", async () => {
		const reply = await journey({ ...user("u-alice"), limit: 200 });
		expect(reply.status, reply.text).toBe(200);
		expect(words(reply.json.items)).toEqual(ALICE);
		expect(reply.json.next_cursor).toBeNull();
		expect(reply.json.as_of).toBe("2026-11-20T11:59:55.000Z");
		// The ties are broken by id: S3's click was written first, and `zeta`
		// before `alpha`.
		const s3 = reply.json.items[3];
		expect(Number(s3.steps[0].event_id)).toBeLessThan(
			Number(s3.steps[1].event_id),
		);
		expect(s3.steps[0].at).toBe(s3.steps[1].at);
		const [zeta, alpha] = reply.json.items.slice(-2);
		expect(zeta.at).toBe(alpha.at);
		expect(BigInt(zeta.event_id) < BigInt(alpha.event_id)).toBe(true);
	});

	it("gives each session its source, its counts and its link with the time and the proof", async () => {
		const items = (await journey({ ...user("u-alice"), limit: 200 })).json
			.items;
		expect(items[0]).toMatchObject({
			kind: "session",
			session_id: uuid(1),
			continued: false,
			started_at: "2026-11-10T09:00:00.000Z",
			ended_at: "2026-11-10T09:20:00.000Z",
			pageviews: 2,
			events: 3,
			channel: "search",
			source: "google",
			referrer_host: "www.google.com",
			utm_campaign: "winter",
			landing_page: "/",
			link: {
				user: "u-alice",
				linked_at: "2026-11-10T09:10:00.000Z",
				proof: "backend",
			},
		});
		expect(items[2].link).toEqual({
			user: "u-alice",
			linked_at: "2026-11-11T15:01:00.000Z",
			proof: "browser_proof",
		});
		expect(items[1]).toEqual({
			kind: "server_event",
			actor_kind: "person",
			event_id: expect.stringMatching(/^\d+$/),
			at: "2026-11-10T09:05:00.000Z",
			name: "during",
			declared: false,
			path: null,
			hostname: null,
			properties: [],
		});
	});

	it("marks each event and property against the site's tracking plan", async () => {
		const items = (await journey({ ...user("u-alice"), limit: 200 })).json
			.items;
		const signup = items[0].steps[1];
		expect(signup).toMatchObject({
			type: "event",
			name: "signup",
			declared: true,
			path: "/signup",
			hostname: "a.test",
			properties: [
				{ key: "note", value: "hi", declared: false },
				{ key: "plan", value: "pro", declared: true },
			],
		});
		expect(items[0].steps[0]).toMatchObject({
			type: "pageview",
			name: null,
			declared: null,
		});
		expect(items[3].steps[0]).toMatchObject({ name: "click", declared: false });
		expect(items.at(-2)).toMatchObject({ name: "zeta", declared: true });
		expect(items.at(-1)).toMatchObject({ name: "alpha", declared: false });
	});
});

describe("whose sessions", () => {
	it("keeps two people behind one network apart, each with the session linked to them", async () => {
		const carol = (await journey(user("u-carol"))).json;
		const dave = (await journey(user("u-dave"))).json;
		expect(words(carol.items)).toEqual(["S6", "S6>/"]);
		expect(words(dave.items)).toEqual(["S7", "S7>/"]);
		expect(carol.shared).toBe(false);
		expect(dave.shared).toBe(false);
	});

	it("puts none of a shared visitor's anonymous sessions in a user's journey, and flags the visitor's own journey as shared", async () => {
		for (const name of ["u-carol", "u-dave"]) {
			const text = (await journey(user(name))).text;
			expect(text, name).not.toContain(uuid(8));
			expect(text, name).not.toContain("/anonymous");
		}
		const v5 = (await journey(visitor(5))).json;
		expect(v5.shared).toBe(true);
		expect(v5.type).toBe("visitor");
		expect(v5.actor).toBe(hex(5));
		expect(words(v5.items)).toEqual(["S8", "S8>/anonymous"]);
		expect(v5.items[0].link).toBeNull();
	});

	it("takes a user's sessions by their links only, never by the visitor id of a linked session", async () => {
		// S4 has the visitor id of S1, which is linked to u-alice. It is v1's.
		const alice = (await journey({ ...user("u-alice"), limit: 200 })).text;
		expect(alice).not.toContain(uuid(4));
		expect(alice).not.toContain("/later");
		const v1 = (await journey(visitor(1))).json;
		expect(words(v1.items)).toEqual(["S4", "S4>/later"]);
		expect(v1.shared).toBe(false);
	});

	it("leaves out what came after as_of: the steps of an open session, its counts and a later link", async () => {
		const erin = (await journey(user("u-erin"))).json;
		expect(words(erin.items)).toEqual(["S9", "S9>/", "S9>/"]);
		expect(erin.items[0]).toMatchObject({
			started_at: before(60).toISOString(),
			ended_at: before(50).toISOString(),
			pageviews: 2,
			events: 2,
		});
		// S10's link came after as_of, so S10 is still v10's then.
		expect(words((await journey(visitor(10))).json.items)).toEqual([
			"S10",
			"S10>/",
		]);
	});

	it("answers an actor with nothing as an empty journey", async () => {
		const reply = await journey(user("u-nobody"));
		expect(reply.status, reply.text).toBe(200);
		expect(reply.json.items).toEqual([]);
		expect(reply.json.next_cursor).toBeNull();
		expect((await journey(visitor(77))).json.items).toEqual([]);
	});

	it("never reaches another site, which holds the same visitor id and the same user id", async () => {
		const onB = (await journey(user("u-alice"), b)).json;
		expect(words(onB.items)).toEqual(["S20", "S20>/on-b", "on_b"]);
		const onA = (await journey({ ...user("u-alice"), limit: 200 }, a)).text;
		expect(onA).not.toContain("/on-b");
		expect(onA).not.toContain("on_b");
		expect(onA).not.toContain(uuid(20));
		expect(words((await journey(visitor(1), b)).json.items)).toEqual([]);
	});
});

describe("paging", () => {
	it("covers the journey at every page size with no gap and no repeat, repeating the header of a cut session", async () => {
		for (let limit = 1; limit <= ALICE.length + 1; limit++) {
			const all = await pages(user("u-alice"), limit);
			const seen = all.flatMap(words);
			// Without the repeated headers, the pages are the journey.
			expect(
				seen.filter((word) => !word.endsWith("+")),
				`limit ${limit}`,
			).toEqual(ALICE);
			for (const [i, page] of all.entries()) {
				const counted = words(page).filter((word) => !word.endsWith("+"));
				const last = i === all.length - 1;
				expect(counted.length, `limit ${limit} page ${i}`).toBe(
					last ? counted.length : limit,
				);
				expect(counted.length).toBeLessThanOrEqual(limit);
				// A header is repeated only at the top of a page, and only for a
				// session the page before cut, with its next steps.
				for (const [j, item] of page.entries()) {
					if (!item.continued) continue;
					expect(j).toBe(0);
					expect(i).toBeGreaterThan(0);
					const previous = words(all[i - 1] ?? []);
					const n = item.session_id.slice(-12).replace(/^0+/, "");
					expect(previous.at(-1)?.startsWith(`S${n}`)).toBe(true);
					expect(item.steps.length).toBeGreaterThan(0);
				}
			}
		}
	});

	it("repeats a cut session's header with its source and link", async () => {
		const all = await pages(user("u-alice"), 2);
		// S1, S1>/ on the first page, then S1+ with signup.
		expect(words(all[0] ?? [])).toEqual(["S1", "S1>/"]);
		expect(words(all[1] ?? [])).toEqual(["S1+", "S1>signup", "S1>/account"]);
		const first = all[0]?.[0];
		const again = all[1]?.[0];
		const { steps: _a, continued: _b, ...header } = first;
		const { steps: _c, continued: _d, ...repeated } = again;
		expect(repeated).toEqual(header);
	});

	it("shows the journey as it was at the first page while sessions, links and server events arrive", async () => {
		const seen: string[] = [];
		let n = 100;
		const all = await pages(user("u-alice"), 3, async (page) => {
			clock = new Date(START.getTime() + (page + 1) * 60_000);
			const now = new Date(clock.getTime() - 1000);
			await store.insertBatch(
				sessionEvents(a, n, 40 + page, [pv(now, "/new")]),
			);
			await link(a, n, 40 + page, "u-alice", now);
			n++;
			await serverEvents(a, "u-alice", [[`late_${page}`, now]]);
		});
		for (const page of all) seen.push(...words(page));
		expect(seen.filter((word) => !word.endsWith("+"))).toEqual(ALICE);
		// A new first page, taken after them, sees them.
		clock = new Date(START.getTime() + 60 * 60_000);
		const fresh = (await journey({ ...user("u-alice"), limit: 200 })).text;
		expect(fresh).toContain("/new");
		expect(fresh).toContain("late_0");
		clock = START;
	});
});
