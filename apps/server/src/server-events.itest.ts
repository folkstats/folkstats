import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { runMigrations } from "./db/migrate.js";
import { createEventBuffer, type EventBuffer } from "./event-buffer.js";
import { PgEventStore } from "./store/pg-event-store.js";
import { PgKeyStore } from "./store/pg-key-store.js";
import { PgOwnerStore } from "./store/pg-owner-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import { PgTrackingPlanStore } from "./store/pg-tracking-plan-store.js";
import type { Site } from "./store/site-store.js";
import {
	captureLogger,
	get,
	ownerSession,
	serveApp,
	type TestSession,
	testKey,
	testOptions,
} from "./test-helpers.js";
import { useScratchDatabase } from "./testing/scratch.js";
import { createVisitorResolver } from "./visitors.js";

/**
 * Server events (#73) from a request to the stored rows and the reports, on a
 * real database. The clock the routes read is set by the test, so the time
 * window is driven to its edges without waiting.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../db/migrations");

let port = 0;
let close: () => Promise<void> = async () => {};
let buffer: EventBuffer;
let session: TestSession;
let ingestHeaders: { authorization: string };
let readHeaders: { authorization: string };
let onlyBHeaders: { authorization: string };
let a: Site;
let b: Site;
let clock = new Date("2026-12-09T12:00:00.000Z");

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	const owners = new PgOwnerStore(scratch().pool);
	session = await ownerSession(owners);
	const sites = new PgSiteStore(scratch().pool);
	const base = {
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: { analytics_mode: "extended" as const },
	};
	a = await sites.create({
		...base,
		slug: "a",
		name: "A",
		hostnames: ["a.test"],
		settings: { analytics_mode: "extended", excluded_paths: ["/admin/*"] },
	});
	b = await sites.create({
		...base,
		slug: "b",
		name: "B",
		hostnames: ["b.test"],
	});
	const keys = new PgKeyStore(scratch().pool);
	ingestHeaders = (await testKey(keys, { scopes: ["ingest"] })).headers;
	readHeaders = (await testKey(keys, { scopes: ["read", "manage"] })).headers;
	onlyBHeaders = (await testKey(keys, { scopes: ["ingest"], siteId: b.id }))
		.headers;
	const store = new PgEventStore(scratch().pool);
	buffer = createEventBuffer({ store, logger: captureLogger().logger });
	const app = createApp(
		testOptions({
			owners,
			keys,
			dashboardOrigin: "http://127.0.0.1:9",
			store,
			sink: buffer,
			planStore: new PgTrackingPlanStore(scratch().pool),
			sites,
			visitors: createVisitorResolver({ store }),
			now: () => clock,
		}),
	);
	const served = await serveApp(app);
	port = served.port;
	close = served.close;
});
afterAll(async () => {
	await close();
	await buffer.drain();
});

const json = (body: unknown) => {
	const text = JSON.stringify(body);
	return {
		"content-type": "application/json",
		"content-length": String(Buffer.byteLength(text)),
		text,
	};
};

async function send(
	events: unknown[],
	headers: Record<string, string> = ingestHeaders,
) {
	const { text, ...rest } = json({ events });
	const res = await get(port, "/v1/events", {
		method: "POST",
		headers: { ...rest, ...headers },
		body: text,
	});
	return {
		status: res.status,
		body: JSON.parse(res.body.toString() || "null"),
	};
}

/** The counts of the plan and the caps (#196) when they refused and removed nothing. */
const NOTHING_JUDGED = {
	refused: { undeclared_event: 0, event_name_cap: 0 },
	properties_removed: {
		undeclared_property: 0,
		property_type: 0,
		property_key_cap: 0,
		property_key_reserved: 0,
	},
};

const event = (site: Site, extra: Record<string, unknown> = {}) => ({
	site: site.siteKey,
	type: "event",
	name: "signup",
	user_id: "acct_1",
	idempotency_key: randomUUID(),
	...extra,
});

async function rows(site: Site) {
	return (
		await scratch().pool.query(
			`select name, origin, user_id, visitor_id, session_id, received_at, path, properties
			 from events where site_id = $1 order by received_at, id`,
			[site.id],
		)
	).rows;
}

async function totals(site: Site, body: Record<string, unknown> = {}) {
	const { text, ...rest } = json({
		range: { preset: "7d" },
		metrics: ["visitors", "sessions", "pageviews", "events"],
		...body,
	});
	const res = await get(port, `/v1/sites/${site.id}/query/totals`, {
		method: "POST",
		headers: { ...rest, ...session.headers },
		body: text,
	});
	expect(res.status, res.body.toString()).toBe(200);
	return JSON.parse(res.body.toString());
}

async function breakdown(site: Site, body: Record<string, unknown>) {
	const { text, ...rest } = json({
		range: { preset: "7d" },
		...body,
	});
	const res = await get(port, `/v1/sites/${site.id}/query/breakdown`, {
		method: "POST",
		headers: { ...rest, ...session.headers },
		body: text,
	});
	expect(res.status, res.body.toString()).toBe(200);
	return JSON.parse(res.body.toString());
}

async function browserView(site: Site, path: string, agent: string) {
	const text = JSON.stringify({
		site: site.siteKey,
		type: "pageview",
		url: `https://${site.hostnames[0]}${path}`,
	});
	const res = await get(port, "/api/event", {
		method: "POST",
		headers: {
			"content-type": "text/plain",
			"content-length": String(Buffer.byteLength(text)),
			"user-agent": agent,
		},
		body: text,
	});
	expect(res.status).toBe(202);
}

describe("an ingest key", () => {
	it("writes a server event that holds the user id, no visitor and no session", async () => {
		clock = new Date("2026-12-09T12:00:00.000Z");
		const res = await send([
			event(a, {
				user_id: "agent-7",
				url: "https://a.test/api/signup?utm_source=x&token=hidden",
				properties: { plan: "pro" },
			}),
		]);
		expect(res).toEqual({
			status: 202,
			body: { accepted: 1, duplicates: 0, dropped: 0, ...NOTHING_JUDGED },
		});
		const stored = await rows(a);
		expect(stored).toHaveLength(1);
		expect(stored[0]).toMatchObject({
			name: "signup",
			origin: "server",
			user_id: "agent-7",
			visitor_id: null,
			session_id: null,
			path: "/api/signup",
			properties: { plan: "pro" },
		});
		expect(stored[0].received_at).toEqual(clock);
	});

	it("is refused when it lacks the ingest scope, and nothing is written", async () => {
		const before = (await rows(a)).length;
		const res = await send([event(a)], readHeaders);
		expect(res.status).toBe(403);
		expect(res.body.error.code).toBe("forbidden");
		expect((await rows(a)).length).toBe(before);
	});

	it("restricted to a site is refused for another site's event, and nothing of the request is written", async () => {
		const before = { a: (await rows(a)).length, b: (await rows(b)).length };
		const res = await send([event(b), event(a)], onlyBHeaders);
		expect(res.status).toBe(403);
		expect(res.body.error.code).toBe("forbidden");
		expect({ a: (await rows(a)).length, b: (await rows(b)).length }).toEqual(
			before,
		);
		// Its own site is written.
		expect((await send([event(b)], onlyBHeaders)).body.accepted).toBe(1);
		expect((await rows(b)).length).toBe(before.b + 1);
	});
});

describe("the idempotency key", () => {
	it("writes one event for two requests with the same key", async () => {
		clock = new Date("2026-12-09T12:00:00.000Z");
		const key = randomUUID();
		const before = (await rows(a)).length;
		const first = await send([event(a, { idempotency_key: key })]);
		const second = await send([event(a, { idempotency_key: key })]);
		expect(first.body).toEqual({
			accepted: 1,
			duplicates: 0,
			dropped: 0,
			...NOTHING_JUDGED,
		});
		expect(second.body).toEqual({
			accepted: 0,
			duplicates: 1,
			dropped: 0,
			...NOTHING_JUDGED,
		});
		expect((await rows(a)).length).toBe(before + 1);
	});

	it("writes one event for a key repeated in one request, and two requests at once", async () => {
		const key = randomUUID();
		const before = (await rows(a)).length;
		const once = await send([
			event(a, { idempotency_key: key }),
			event(a, { idempotency_key: key }),
		]);
		expect(once.body).toEqual({
			accepted: 1,
			duplicates: 1,
			dropped: 0,
			...NOTHING_JUDGED,
		});
		const raced = randomUUID();
		const answers = await Promise.all(
			Array.from({ length: 5 }, () =>
				send([event(a, { idempotency_key: raced })]),
			),
		);
		expect(answers.map((r) => r.body.accepted).sort()).toEqual([0, 0, 0, 0, 1]);
		expect((await rows(a)).length).toBe(before + 2);
	});

	it("takes the same keys from two writers at once in any order without a deadlock", async () => {
		// Two batches of the same 100 keys, one reversed, written at the same
		// time. Each writer locks the keys it inserts, so two orders could wait
		// on each other.
		const store = new PgEventStore(scratch().pool);
		for (let round = 0; round < 8; round++) {
			const keys = Array.from(
				{ length: 100 },
				(_, i) => `deadlock:${round}:${String(i).padStart(3, "0")}`,
			);
			const batch = keys.map((key) => ({
				siteId: b.id,
				type: "event",
				name: "deadlock_probe",
				receivedAt: clock,
				properties: {},
				userId: "u",
				idempotencyKey: key,
			}));
			const results = await Promise.allSettled([
				store.insertServerEvents(batch, clock),
				store.insertServerEvents([...batch].reverse(), clock),
			]);
			const failed = results.flatMap((r) =>
				r.status === "rejected"
					? [String((r.reason as { code?: string }).code ?? r.reason)]
					: [],
			);
			expect(failed, `round ${round}`).toEqual([]);
			const written = results.map((r) =>
				r.status === "fulfilled" ? r.value.inserted : -1,
			);
			expect(written.reduce((x, y) => x + y, 0)).toBe(100);
		}
	});

	it("belongs to one site, so the same key on another site is another event", async () => {
		const key = randomUUID();
		expect(
			(await send([event(a, { idempotency_key: key })])).body.accepted,
		).toBe(1);
		expect(
			(await send([event(b, { idempotency_key: key })])).body.accepted,
		).toBe(1);
	});

	it("stops counting after 48 hours, so a retry then writes again", async () => {
		const key = randomUUID();
		clock = new Date("2026-12-07T10:00:00.000Z");
		expect(
			(await send([event(a, { idempotency_key: key })])).body.accepted,
		).toBe(1);
		clock = new Date("2026-12-09T09:59:59.000Z");
		expect(
			(await send([event(a, { idempotency_key: key })])).body.duplicates,
		).toBe(1);
		clock = new Date("2026-12-09T10:00:01.000Z");
		expect(
			(await send([event(a, { idempotency_key: key })])).body.accepted,
		).toBe(1);
		clock = new Date("2026-12-09T12:00:00.000Z");
	});
});

describe("the time window", () => {
	const now = new Date("2026-12-09T12:00:00.000Z");
	const at = (ms: number) => new Date(now.getTime() + ms);

	async function storedTime(time: Date): Promise<Date> {
		clock = now;
		const name = `timed_${randomUUID().slice(0, 8)}`;
		expect(
			(await send([event(a, { name, time: time.toISOString() })])).status,
		).toBe(202);
		const found = await scratch().pool.query(
			"select received_at from events where site_id = $1 and name = $2",
			[a.id, name],
		);
		return found.rows[0].received_at;
	}

	it("keeps a time at the clock and one exactly 24 hours old", async () => {
		expect(await storedTime(at(0))).toEqual(at(0));
		expect(await storedTime(at(-86_400_000))).toEqual(at(-86_400_000));
	});

	it("replaces a time just older than 24 hours, and one ahead of the clock, with the clock", async () => {
		expect(await storedTime(at(-86_400_001))).toEqual(now);
		expect(await storedTime(at(1))).toEqual(now);
		expect(await storedTime(at(3_600_000))).toEqual(now);
	});
});

describe("a server-only actor", () => {
	it("leaves visitors, sessions and page views as they were, and counts in events", async () => {
		// The browser's events take the real time, so the clock is the real one.
		clock = new Date();
		await browserView(b, "/", "agent one");
		await browserView(b, "/pricing", "agent two");
		await buffer.drain();
		const before = await totals(b);
		const channelsBefore = await breakdown(b, {
			dimension: "channel",
			metrics: ["visitors"],
		});
		const pagesBefore = await breakdown(b, {
			dimension: "page_path",
			metrics: ["visitors", "pageviews"],
		});
		const res = await send([
			event(b, { user_id: "ai-agent-1", name: "agent_signup" }),
			event(b, {
				user_id: "ai-agent-1",
				name: "agent_signup",
				url: "https://b.test/only-the-server",
			}),
		]);
		expect(res.body.accepted).toBe(2);
		const after = await totals(b);
		expect(after.metrics).toEqual({
			...before.metrics,
			events: before.metrics.events + 2,
		});
		// Every row of a breakdown of visitors or page views is as it was. A
		// value that only server events have is a row of zeros, as for any event
		// with no visitor, and the dashboard leaves such a row out.
		const counted = (answer: {
			rows: { value: string | null; metrics: Record<string, number> }[];
		}) => {
			const zeros = answer.rows.filter((row) =>
				Object.values(row.metrics).every((n) => n === 0),
			);
			return {
				rows: answer.rows.filter((row) => !zeros.includes(row)),
				zeros: zeros.map((row) => row.value),
			};
		};
		expect(
			counted(
				await breakdown(b, { dimension: "channel", metrics: ["visitors"] }),
			),
		).toEqual({ rows: counted(channelsBefore).rows, zeros: [null] });
		expect(
			counted(
				await breakdown(b, {
					dimension: "page_path",
					metrics: ["visitors", "pageviews"],
				}),
			),
		).toEqual({
			rows: counted(pagesBefore).rows,
			zeros: expect.arrayContaining([
				...counted(pagesBefore).zeros,
				"/only-the-server",
			]),
		});
		const names = await breakdown(b, {
			dimension: "event_name",
			metrics: ["events"],
		});
		expect(names.rows).toContainEqual({
			value: "agent_signup",
			declared: false,
			metrics: { events: 2 },
		});
		const actor = (
			await scratch().pool.query(
				"select user_id, visitor_id, session_id from events where site_id = $1 and user_id = 'ai-agent-1'",
				[b.id],
			)
		).rows;
		expect(actor).toEqual([
			{ user_id: "ai-agent-1", visitor_id: null, session_id: null },
			{ user_id: "ai-agent-1", visitor_id: null, session_id: null },
		]);
		const sessions = await scratch().pool.query(
			"select count(*)::int as n from sessions where site_id = $1",
			[b.id],
		);
		expect(sessions.rows[0].n).toBe(before.metrics.sessions);
	});
});

describe("what is dropped", () => {
	it("counts an event on an excluded path, an unknown site key and an archived site as dropped", async () => {
		clock = new Date("2026-12-09T12:00:00.000Z");
		const sites = new PgSiteStore(scratch().pool);
		const archived = await sites.create({
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: { analytics_mode: "extended" as const },
			slug: "gone",
			name: "Gone",
			hostnames: ["gone.test"],
		});
		await sites.update(archived.id, { archived: true });
		const before = (await rows(a)).length;
		const res = await send([
			event(a, { url: "https://a.test/admin/users" }),
			{ ...event(a), site: `mm_${"0".repeat(32)}` },
			event(archived),
			event(a),
		]);
		expect(res.body).toEqual({
			accepted: 1,
			duplicates: 0,
			dropped: 3,
			...NOTHING_JUDGED,
		});
		expect((await rows(a)).length).toBe(before + 1);
		expect(await rows(archived)).toEqual([]);
	});
});

describe("freshness", () => {
	it("has a server kind, never until a server event arrives and then fresh, apart from the browser kind", async () => {
		const sites = new PgSiteStore(scratch().pool);
		const c = await sites.create({
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: { analytics_mode: "extended" as const },
			slug: "c",
			name: "C",
			hostnames: ["c.test"],
		});
		clock = new Date();
		const hourAgo = new Date(clock.getTime() - 3_600_000).toISOString();
		let body = await totals(c);
		expect(body.freshness.kinds).toEqual({
			browser: { state: "never", last_event_at: null },
			server: { state: "never", last_event_at: null },
			request: { state: "never", last_event_at: null },
		});
		await send([event(c, { time: hourAgo })]);
		body = await totals(c);
		expect(body.freshness.state).toBe("fresh");
		expect(body.freshness.last_event_at).toBe(hourAgo);
		expect(body.freshness.kinds).toEqual({
			browser: { state: "never", last_event_at: null },
			server: { state: "fresh", last_event_at: hourAgo },
			request: { state: "never", last_event_at: null },
		});
		await browserView(c, "/", "agent three");
		await buffer.drain();
		body = await totals(c);
		expect(body.freshness.kinds.browser.state).toBe("fresh");
		expect(body.freshness.kinds.server.last_event_at).toBe(hourAgo);
	});
});
