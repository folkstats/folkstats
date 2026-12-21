import { resolve } from "node:path";
import { errorBodySchema } from "@folkstats/core";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { runMigrations } from "../db/migrate.js";
import { createQueryPool, QUERY_POOL_SIZE } from "../db/pool.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgOwnerStore } from "../store/pg-owner-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import { PgTrackingPlanStore } from "../store/pg-tracking-plan-store.js";
import type { Site } from "../store/site-store.js";
import {
	BROWSER_USER_AGENT,
	captureLogger,
	ownerSession,
	get as plainGet,
	serveApp,
	type TestSession,
	testOptions,
} from "../test-helpers.js";
import { eventsOf, LEGACY_AT, SESSIONS } from "../testing/query-fixture.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { stopAutovacuum, vacuumForPlans } from "../testing/vacuum.js";

/**
 * The query API on a real database, with a fixture worked out by hand.
 *
 * Site A is in Europe/Stockholm, which is UTC+2 until 01:00 UTC on Sunday
 * 2026-10-25 and UTC+1 after it (the clocks go back, so 2026-10-25 has 25
 * hours), and UTC+1 until 01:00 UTC on Sunday 2026-03-29 and UTC+2 after it
 * (so 2026-03-29 has 23 hours). Site B is in UTC and has other numbers.
 * Every time below is written in UTC, with the local time beside it, so no
 * test works a zone out with the code it tests.
 *
 * Local day boundaries of A, in UTC.
 *   Oct 24 00:00 CEST = Oct 23 22:00Z    Oct 25 00:00 CEST = Oct 24 22:00Z
 *   Oct 26 00:00 CET  = Oct 25 23:00Z    Oct 27 00:00 CET  = Oct 26 23:00Z
 *   so local Oct 25 is [Oct 24 22:00Z, Oct 25 23:00Z), 25 hours.
 *   Mar 28 00:00 CET = Mar 27 23:00Z     Mar 29 00:00 CET = Mar 28 23:00Z
 *   Mar 30 00:00 CEST = Mar 29 22:00Z    so local Mar 29 is 23 hours.
 *
 * A session is counted by its start (`started_at`). An event is counted by
 * the time the server received it. A visitor is a distinct visitor id.
 */
const scratch = useScratchDatabase();

/**
 * Since #47 /v1 needs the owner's session. A test-only helper writes an owner
 * and a session row into the scratch database, and `get` sends the session's
 * cookie and CSRF token. Each app reads the same database through `owners()`.
 */
let session: TestSession | undefined;
const owners = () => new PgOwnerStore(scratch().pool);
const get: typeof plainGet = (port, path, options = {}) =>
	plainGet(port, path, {
		...options,
		headers: { ...session?.headers, ...options.headers },
	});
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

let a: Site;
let b: Site;
let empty: Site;
let store: PgEventStore;
let sites: PgSiteStore;
let port = 0;
let close: () => Promise<void> = async () => {};
let clock = new Date("2026-10-28T10:00:00Z");
const { logger, lines } = captureLogger();

beforeAll(async () => {
	const pool = scratch().pool;
	await runMigrations({ pool, directory });
	session = await ownerSession(owners());
	// The migration makes partitions from the current month on. The fixture
	// lives in March and October 2026.
	for (const [name, from, to] of [
		["events_2026_03", "2026-03-01T00:00:00Z", "2026-04-01T00:00:00Z"],
		["events_2026_10", "2026-10-01T00:00:00Z", "2026-11-01T00:00:00Z"],
	] as const) {
		await pool.query(
			`create table ${name} partition of events for values from ('${from}') to ('${to}')`,
		);
	}
	sites = new PgSiteStore(pool);
	store = new PgEventStore(pool);
	const base = {
		baseCurrency: "USD",
		settings: { analytics_mode: "extended" as const },
	};
	a = await sites.create({
		...base,
		slug: "a",
		name: "A",
		hostnames: ["a.test"],
		timeZone: "Europe/Stockholm",
	});
	b = await sites.create({
		...base,
		slug: "b",
		name: "B",
		hostnames: ["b.test"],
		timeZone: "UTC",
	});
	empty = await sites.create({
		...base,
		slug: "empty",
		name: "Empty",
		hostnames: ["empty.test"],
		timeZone: "America/New_York",
	});
	const events = SESSIONS.flatMap((sess) =>
		eventsOf(sess.site === "A" ? a : b, sess).map((row) => {
			if (row.session) row.session.country = sess.n === 1 ? "SE" : "unknown";
			if (row.session && sess.n === 1)
				row.session.agent = {
					device: "mobile",
					browser: "Safari",
					browserMajor: 17,
					os: "iOS",
					osMajor: 17,
				};
			return row;
		}),
	);
	events.push({
		siteId: a.id,
		type: "pageview",
		name: null,
		receivedAt: new Date(LEGACY_AT),
		properties: {},
		hostname: "example.test",
		path: "/old",
		params: {},
		hasClickId: false,
	});
	await store.insertBatch(events);
	const app = createApp(
		testOptions({
			owners: owners(),
			dashboardOrigin: "http://127.0.0.1:9",
			store,
			sites,
			planStore: new PgTrackingPlanStore(pool),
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

async function post(path: string, body: unknown): Promise<Reply> {
	const payload = typeof body === "string" ? body : JSON.stringify(body);
	const res = await get(port, path, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"content-length": String(Buffer.byteLength(payload)),
		},
		body: payload,
	});
	const text = res.body.toString();
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		json = undefined;
	}
	return { status: res.status, text, json };
}

const totals = (site: Site, body: unknown) =>
	post(`/v1/sites/${site.id}/query/totals`, body);
const series = (site: Site, body: unknown) =>
	post(`/v1/sites/${site.id}/query/timeseries`, body);
const breakdown = (site: Site, body: unknown) =>
	post(`/v1/sites/${site.id}/query/breakdown`, body);

const ALL = [
	"visitors",
	"sessions",
	"pageviews",
	"events",
	"bounce_rate",
	"avg_session_duration",
	"views_per_session",
];
const days = (from: string, to: string) => ({ range: { from, to } });

function ok(res: Reply) {
	expect(res.status, res.text).toBe(200);
	return res.json;
}

function refused(res: Reply, code = "validation_failed", status = 400) {
	expect(res.status, res.text).toBe(status);
	expect(errorBodySchema.safeParse(res.json).success).toBe(true);
	expect(res.json.error.code).toBe(code);
	return res.json.error;
}

describe("totals, worked by hand, site A", () => {
	// Range Oct 24 to Oct 26 (3 local days): [Oct 23 22:00Z, Oct 26 23:00Z).
	//
	// Events in it: S1 3 (e1-e3), S2 1, S3 3, S4 1, S5 2, S6 3, and the
	// legacy page view = 14. Page views: S1 3 + S2 1 + S3 2 + S4 1 + S5 1 +
	// S6 2 = 10, plus the legacy one = 11. Custom events: signup, signup,
	// download = 3. 11 + 3 = 14.
	// Visitors: v1 v2 v3 v4 v5 v6 = 6. The legacy row has no visitor id and is
	// not counted. v1 has three events and counts once.
	// Sessions started in it: S1 to S6 = 6 (S5 starts Oct 25 23:30Z, inside).
	// Bounces: S2 and S4 = 2, so 2/6.
	// Durations: 4200 + 0 + 300 + 0 + 900 + 720 = 6120, so 6120/6 = 1020.
	// Page views of the sessions: 3+1+2+1+1+2 = 10, so 10/6 views per session.
	// (Not 11/6. The legacy page view belongs to no session.)
	const W1 = days("2026-10-24", "2026-10-26");

	it("answers every metric for the range, and says which range it cut", async () => {
		const body = ok(await totals(a, { ...W1, metrics: ALL }));
		expect(body.site_id).toBe(a.id);
		expect(body.metrics).toEqual({
			visitors: 6,
			sessions: 6,
			pageviews: 11,
			events: 14,
			bounce_rate: 2 / 6,
			avg_session_duration: 1020,
			views_per_session: 10 / 6,
		});
		expect(body.range).toEqual({
			from: "2026-10-23T22:00:00.000Z",
			to: "2026-10-26T23:00:00.000Z",
			from_date: "2026-10-24",
			to_date: "2026-10-26",
			time_zone: "Europe/Stockholm",
		});
		expect(body.comparison).toBeNull();
		// The latest event of site A is S9's, Oct 27 12:00Z.
		expect(body.freshness).toEqual({
			state: "fresh",
			as_of: "2026-10-28T10:00:00.000Z",
			stale_after_minutes: 2880,
			last_event_at: "2026-10-27T12:00:00.000Z",
			last_test_event_at: null,
			kinds: {
				browser: { state: "fresh", last_event_at: "2026-10-27T12:00:00.000Z" },
				server: { state: "never", last_event_at: null },
				request: { state: "never", last_event_at: null },
			},
		});
	});

	it("answers only the metrics asked for", async () => {
		const body = ok(await totals(a, { ...W1, metrics: ["pageviews"] }));
		expect(body.metrics).toEqual({ pageviews: 11 });
	});

	it("compares with the three days before, cut in the same zone", async () => {
		// Previous: Oct 21 to Oct 23, [Oct 20 22:00Z, Oct 23 22:00Z).
		// Events: S7 2 (Oct 22), S8 1 (Oct 23 08:00Z) = 3, all page views.
		// Visitors v7 v8 = 2. Sessions S7 S8 = 2. Bounce: S8 only, 1/2.
		// Durations 1800 + 0 = 1800, 900. Page views 2 + 1 = 3, so 3/2.
		const body = ok(await totals(a, { ...W1, metrics: ALL, compare: true }));
		expect(body.comparison.range).toEqual({
			from: "2026-10-20T22:00:00.000Z",
			to: "2026-10-23T22:00:00.000Z",
			from_date: "2026-10-21",
			to_date: "2026-10-23",
			time_zone: "Europe/Stockholm",
		});
		expect(body.comparison.metrics).toEqual({
			visitors: 2,
			sessions: 2,
			pageviews: 3,
			events: 3,
			bounce_rate: 1 / 2,
			avg_session_duration: 900,
			views_per_session: 3 / 2,
		});
		expect(body.metrics.pageviews).toBe(11);
	});

	it("compares across the day the clocks change, by calendar days", async () => {
		// Current: Oct 26 to Oct 28, [Oct 25 23:00Z, Oct 28 23:00Z), 72 hours.
		// Events: S5 2, S6 3, legacy 1, S9 1 = 7. Page views: 1 + 2 + 1 + 1 = 5.
		// Visitors v5 v6 v9 = 3. Sessions S5 S6 S9 = 3. Bounce: S9, 1/3.
		// Durations 900 + 720 + 0 = 1620, 540. Page views 1+2+1 = 4, so 4/3.
		//
		// Previous: Oct 23 to Oct 25, [Oct 22 22:00Z, Oct 25 23:00Z), 73 hours,
		// because Oct 25 has 25. Events: S8 1, S1 3, S2 1, S3 3, S4 1 = 9.
		// Page views: 1 + 3 + 1 + 2 + 1 = 8. Visitors v8 v1 v2 v3 v4 = 5.
		// Sessions S8 S1 S2 S3 S4 = 5. Bounces S8 S2 S4 = 3, so 3/5.
		// Durations 0 + 4200 + 0 + 300 + 0 = 4500, so 900. Page views 8, 8/5.
		const body = ok(
			await totals(a, {
				...days("2026-10-26", "2026-10-28"),
				metrics: ALL,
				compare: true,
			}),
		);
		expect(body.range.from).toBe("2026-10-25T23:00:00.000Z");
		expect(body.range.to).toBe("2026-10-28T23:00:00.000Z");
		expect(body.metrics).toEqual({
			visitors: 3,
			sessions: 3,
			pageviews: 5,
			events: 7,
			bounce_rate: 1 / 3,
			avg_session_duration: 540,
			views_per_session: 4 / 3,
		});
		expect(body.comparison.range.from).toBe("2026-10-22T22:00:00.000Z");
		expect(body.comparison.range.to).toBe("2026-10-25T23:00:00.000Z");
		expect(body.comparison.metrics).toEqual({
			visitors: 5,
			sessions: 5,
			pageviews: 8,
			events: 9,
			bounce_rate: 3 / 5,
			avg_session_duration: 900,
			views_per_session: 8 / 5,
		});
	});

	it("reads the seven day preset from the clock, and its comparison", async () => {
		// Clock Oct 28 10:00Z is Oct 28 11:00 CET. 7d is Oct 22 to Oct 28,
		// [Oct 21 22:00Z, Oct 28 23:00Z).
		// Events: W1's 14 + S7 2 + S8 1 + S9 1 = 18. Page views 11 + 2 + 1 + 1
		// = 15. Visitors 6 + v7 v8 v9 = 9. Sessions 6 + 3 = 9.
		// Bounces S2 S4 S8 S9 = 4, so 4/9. Durations 6120 + 1800 = 7920, so 880.
		// Page views of sessions 10 + 2 + 1 + 1 = 14, so 14/9.
		// Previous: Oct 15 to Oct 21, [Oct 14 22:00Z, Oct 21 22:00Z). Only S10.
		clock = new Date("2026-10-28T10:00:00Z");
		const body = ok(
			await totals(a, {
				range: { preset: "7d" },
				metrics: ALL,
				compare: true,
			}),
		);
		expect(body.range.from_date).toBe("2026-10-22");
		expect(body.range.to_date).toBe("2026-10-28");
		expect(body.metrics).toEqual({
			visitors: 9,
			sessions: 9,
			pageviews: 15,
			events: 18,
			bounce_rate: 4 / 9,
			avg_session_duration: 880,
			views_per_session: 14 / 9,
		});
		expect(body.comparison.range.from_date).toBe("2026-10-15");
		expect(body.comparison.range.to_date).toBe("2026-10-21");
		expect(body.comparison.metrics).toEqual({
			visitors: 1,
			sessions: 1,
			pageviews: 1,
			events: 1,
			bounce_rate: 1,
			avg_session_duration: 0,
			views_per_session: 1,
		});
	});

	it("cuts today and yesterday in the site's zone, at a clock near midnight in UTC", async () => {
		// The clock is Oct 26 22:30Z, which is Oct 26 23:30 CET: still Oct 26
		// in Stockholm and Oct 26 in UTC. At 23:30Z it is Oct 27 00:30 in
		// Stockholm and still Oct 26 in UTC.
		clock = new Date("2026-10-26T23:30:00Z");
		const today = ok(
			await totals(a, { range: { preset: "today" }, metrics: ["pageviews"] }),
		);
		expect(today.range.from_date).toBe("2026-10-27");
		expect(today.range.from).toBe("2026-10-26T23:00:00.000Z");
		expect(today.range.to).toBe("2026-10-27T23:00:00.000Z");
		// Oct 27 holds S9's page view only.
		expect(today.metrics.pageviews).toBe(1);
		const yesterday = ok(
			await totals(a, {
				range: { preset: "yesterday" },
				metrics: ["pageviews", "events"],
			}),
		);
		expect(yesterday.range.from_date).toBe("2026-10-26");
		expect(yesterday.range.to_date).toBe("2026-10-26");
		// Oct 26 holds S5 (page view and signup), S6 (2 + download), the legacy
		// view: 6 events, 4 page views.
		expect(yesterday.metrics).toEqual({ pageviews: 4, events: 6 });
		clock = new Date("2026-10-28T10:00:00Z");
	});

	it("gives the three kinds of range the same totals for the same days", async () => {
		const asDates = ok(
			await totals(a, { ...days("2026-10-22", "2026-10-28"), metrics: ALL }),
		);
		const asPreset = ok(
			await totals(a, { range: { preset: "7d" }, metrics: ALL }),
		);
		expect(asPreset.metrics).toEqual(asDates.metrics);
	});
});

describe("filters, one of each operator, site A, Oct 24 to Oct 26", () => {
	const W1 = days("2026-10-24", "2026-10-26");
	const f = (
		dimension: string,
		operator: string,
		value: string | string[],
		property_key?: string,
	) => ({
		dimension,
		operator,
		...(Array.isArray(value) ? { values: value } : { value }),
		...(property_key === undefined ? {} : { property_key }),
	});

	it("eq keeps the sessions of one channel", async () => {
		// search: S1 (4200 s) and S6 (720 s). Neither is a bounce. 2460 s.
		const body = ok(
			await totals(a, {
				...W1,
				metrics: ["sessions", "bounce_rate", "avg_session_duration"],
				filters: [f("channel", "eq", "search")],
			}),
		);
		expect(body.metrics).toEqual({
			sessions: 2,
			bounce_rate: 0,
			avg_session_duration: 2460,
		});
	});

	it("neq keeps the others, and a row with no value is one of them", async () => {
		// Not search: S2 S3 S4 S5 = 4.
		const body = ok(
			await totals(a, {
				...W1,
				metrics: ["sessions"],
				filters: [f("channel", "neq", "search")],
			}),
		);
		expect(body.metrics).toEqual({ sessions: 4 });
		// utm_medium is null for five sessions and cpc for S4. Not cpc: 5.
		const nulls = ok(
			await totals(a, {
				...W1,
				metrics: ["sessions"],
				filters: [f("utm_medium", "neq", "cpc")],
			}),
		);
		expect(nulls.metrics).toEqual({ sessions: 5 });
	});

	it("contains matches part of a value, without regard to case", async () => {
		// Sources: Google (S1 S4), Reddit, blog.example.net, Bing, none. "OOG"
		// is in "Google" only.
		const body = ok(
			await totals(a, {
				...W1,
				metrics: ["sessions"],
				filters: [f("source", "contains", "OOG")],
			}),
		);
		expect(body.metrics).toEqual({ sessions: 2 });
	});

	it("in keeps any of a list", async () => {
		// direct S2, social S3. "bogus" is no channel and matches nothing.
		const body = ok(
			await totals(a, {
				...W1,
				metrics: ["sessions"],
				filters: [f("channel", "in", ["direct", "social", "bogus"])],
			}),
		);
		expect(body.metrics).toEqual({ sessions: 2 });
	});

	it("joins filters with and", async () => {
		// search or paid: S1 S4 S6. Not cpc: drops S4. Left S1 and S6 = 2.
		const body = ok(
			await totals(a, {
				...W1,
				metrics: ["sessions"],
				filters: [
					f("channel", "in", ["search", "paid"]),
					f("utm_medium", "neq", "cpc"),
				],
			}),
		);
		expect(body.metrics).toEqual({ sessions: 2 });
	});

	it("filters event metrics by an event dimension", async () => {
		// Page views on /pricing: S1 e2, S3 e6, S6 first = 3.
		const path = ok(
			await totals(a, {
				...W1,
				metrics: ["pageviews"],
				filters: [f("page_path", "eq", "/pricing")],
			}),
		);
		expect(path.metrics).toEqual({ pageviews: 3 });
		// Visitors who sent signup: v3 and v5 = 2.
		const name = ok(
			await totals(a, {
				...W1,
				metrics: ["visitors"],
				filters: [f("event_name", "eq", "signup")],
			}),
		);
		expect(name.metrics).toEqual({ visitors: 2 });
		// Events with plan pro: S3's signup = 1. Without it: 14 - 1 = 13, and a
		// page view with no plan at all is one of them.
		const pro = ok(
			await totals(a, {
				...W1,
				metrics: ["events"],
				filters: [f("event_property", "eq", "pro", "plan")],
			}),
		);
		expect(pro.metrics).toEqual({ events: 1 });
		const notPro = ok(
			await totals(a, {
				...W1,
				metrics: ["events"],
				filters: [f("event_property", "neq", "pro", "plan")],
			}),
		);
		expect(notPro.metrics).toEqual({ events: 13 });
	});

	it("filters event metrics by a session dimension, through the session", async () => {
		// Page views of search sessions: S1 3 + S6 2 = 5.
		const body = ok(
			await totals(a, {
				...W1,
				metrics: ["pageviews", "visitors"],
				filters: [f("channel", "eq", "search")],
			}),
		);
		expect(body.metrics).toEqual({ pageviews: 5, visitors: 2 });
	});

	it("treats % and _ in a contains value as plain characters", async () => {
		// March: S11 to S14 have path / and S15 has /50%_off. Five page views.
		const march = days("2026-03-01", "2026-03-31");
		const count = async (needle: string) =>
			ok(
				await totals(a, {
					...march,
					metrics: ["pageviews"],
					filters: [f("page_path", "contains", needle)],
				}),
			).metrics.pageviews;
		expect(await count("/")).toBe(5);
		expect(await count("%")).toBe(1);
		expect(await count("_off")).toBe(1);
		expect(await count("50%")).toBe(1);
		// If _ were a wildcard, "5_" would match "50". If % were, "%off" would.
		expect(await count("5_")).toBe(0);
		expect(await count("%off")).toBe(0);
		expect(await count("\\")).toBe(0);
	});
});

describe("time series, worked by hand, site A", () => {
	it("cuts day buckets in the site's zone, either side of local midnight", async () => {
		// Oct 24 to Oct 26. Bucket Oct 24 is [Oct 23 22:00Z, Oct 24 22:00Z).
		//
		// Oct 24: events e1 (21:30Z, 23:30 CEST) and e2 (21:40Z). The third
		// event of S1 (22:40Z) and S2 (22:30Z) are 00:40 and 00:30 on Oct 25,
		// the same UTC day. Events 2, page views 2, visitors {v1} = 1.
		// Sessions started: S1 = 1. Bounce 0. 4200 s. 3 views.
		// Oct 25: S1's third, S2, S3's three, S4 = 6 events. Page views 5.
		// Visitors v1 v2 v3 v4 = 4. Sessions started: S2 S3 S4 = 3. Bounces S2
		// S4 = 2/3. Durations 0 + 300 + 0, so 100. Views 1+2+1 = 4, 4/3.
		// Oct 26: S5 2, S6 3, legacy 1 = 6 events. Page views 4. Visitors v5
		// v6 = 2. Sessions S5 S6. Bounce 0. (900 + 720)/2 = 810. Views 3/2.
		// Visitors by bucket add up to 7 and not 6, because v1 is in two.
		const body = ok(
			await series(a, { ...days("2026-10-24", "2026-10-26"), metrics: ALL }),
		);
		expect(body.interval).toBe("day");
		expect(body.points).toEqual([
			{
				start: "2026-10-23T22:00:00.000Z",
				end: "2026-10-24T22:00:00.000Z",
				label: "2026-10-24",
				metrics: {
					visitors: 1,
					sessions: 1,
					pageviews: 2,
					events: 2,
					bounce_rate: 0,
					avg_session_duration: 4200,
					views_per_session: 3,
				},
			},
			{
				start: "2026-10-24T22:00:00.000Z",
				end: "2026-10-25T23:00:00.000Z",
				label: "2026-10-25",
				metrics: {
					visitors: 4,
					sessions: 3,
					pageviews: 5,
					events: 6,
					bounce_rate: 2 / 3,
					avg_session_duration: 100,
					views_per_session: 4 / 3,
				},
			},
			{
				start: "2026-10-25T23:00:00.000Z",
				end: "2026-10-26T23:00:00.000Z",
				label: "2026-10-26",
				metrics: {
					visitors: 2,
					sessions: 2,
					pageviews: 4,
					events: 6,
					bounce_rate: 0,
					avg_session_duration: 810,
					views_per_session: 3 / 2,
				},
			},
		]);
		expect(body.comparison).toBeNull();
	});

	it("puts an event at 23:30 and one at 00:30 local on two days that are one UTC day", async () => {
		// Oct 25 23:30 CET (22:30Z, S4) is local Oct 25. Oct 26 00:30 CET
		// (23:30Z, S5) is local Oct 26. Both are Oct 25 in UTC.
		const body = ok(
			await series(a, {
				...days("2026-10-25", "2026-10-26"),
				metrics: ["pageviews"],
				interval: "day",
			}),
		);
		// Oct 25: e3 S2 S3 (2 page views: blog, pricing) S4 = 5, wait, S1's
		// third view too: /docs, S2 /, S3 /blog /pricing, S4 / = 5.
		// Oct 26: S5 1, S6 2, legacy 1 = 4.
		expect(
			body.points.map((p: { metrics: { pageviews: number } }) => p.metrics),
		).toEqual([{ pageviews: 5 }, { pageviews: 4 }]);
	});

	it("has 25 hourly buckets on the day the clocks go back, with the repeated hour told apart", async () => {
		// Oct 25 is [Oct 24 22:00Z, Oct 25 23:00Z). Bucket i starts at 22:00Z
		// plus i hours. Local labels: 00:00 01:00 02:00 (CEST) 02:00 (CET)
		// 03:00 ... 23:00. The change is at 01:00Z, which is bucket 3.
		// Events: bucket 0 holds S1's third (22:40Z) and S2 (22:30Z) = 2 page
		// views, visitors v1 v2. Bucket 12 (10:00Z, 11:00 CET) holds S3: 3
		// events, 2 page views, 1 visitor. Bucket 24 (22:00Z, 23:00 CET) holds
		// S4: 1.
		const body = ok(
			await series(a, {
				...days("2026-10-25", "2026-10-25"),
				metrics: ["pageviews", "events", "visitors", "sessions"],
			}),
		);
		expect(body.interval).toBe("hour");
		expect(body.points).toHaveLength(25);
		const labels = body.points.map((p: { label: string }) => p.label);
		expect(labels.slice(0, 5)).toEqual([
			"2026-10-25T00:00",
			"2026-10-25T01:00",
			"2026-10-25T02:00",
			"2026-10-25T02:00",
			"2026-10-25T03:00",
		]);
		expect(labels[12]).toBe("2026-10-25T11:00");
		expect(labels[24]).toBe("2026-10-25T23:00");
		expect(body.points[0].start).toBe("2026-10-24T22:00:00.000Z");
		expect(body.points[3].start).toBe("2026-10-25T01:00:00.000Z");
		expect(body.points[24].end).toBe("2026-10-25T23:00:00.000Z");
		const filled = body.points
			.map((p: { metrics: Record<string, number> }, i: number) => [
				i,
				p.metrics,
			])
			.filter(([, m]: [number, Record<string, number>]) =>
				Object.values(m).some((n) => n !== 0),
			);
		expect(filled).toEqual([
			[0, { pageviews: 2, events: 2, visitors: 2, sessions: 1 }],
			[12, { pageviews: 2, events: 3, visitors: 1, sessions: 1 }],
			[24, { pageviews: 1, events: 1, visitors: 1, sessions: 1 }],
		]);
	});

	it("has 23 hourly buckets on the day the clocks go forward, and no 02:00", async () => {
		// Mar 29 is [Mar 28 23:00Z, Mar 29 22:00Z). v12 (23:30Z) is in bucket
		// 0 (00:00 CET). v13 (Mar 29 21:30Z, 23:30 CEST) is in bucket 22.
		const body = ok(
			await series(a, {
				...days("2026-03-29", "2026-03-29"),
				metrics: ["pageviews"],
				interval: "hour",
			}),
		);
		expect(body.points).toHaveLength(23);
		const labels = body.points.map((p: { label: string }) => p.label);
		expect(labels.slice(0, 4)).toEqual([
			"2026-03-29T00:00",
			"2026-03-29T01:00",
			"2026-03-29T03:00",
			"2026-03-29T04:00",
		]);
		expect(labels[22]).toBe("2026-03-29T23:00");
		const counts = body.points.map(
			(p: { metrics: { pageviews: number } }) => p.metrics.pageviews,
		);
		expect(counts.reduce((x: number, y: number) => x + y, 0)).toBe(2);
		expect(counts[0]).toBe(1);
		expect(counts[22]).toBe(1);
	});

	it("has day buckets of 23 hours across the spring change", async () => {
		// Mar 28 [Mar 27 23:00Z, Mar 28 23:00Z): v11 (22:30Z) = 1.
		// Mar 29 [Mar 28 23:00Z, Mar 29 22:00Z): v12, v13 = 2.
		// Mar 30 [Mar 29 22:00Z, Mar 30 22:00Z): v14 (22:30Z) = 1.
		const body = ok(
			await series(a, {
				...days("2026-03-28", "2026-03-30"),
				metrics: ["pageviews", "sessions"],
			}),
		);
		expect(body.points.map((p: { start: string }) => p.start)).toEqual([
			"2026-03-27T23:00:00.000Z",
			"2026-03-28T23:00:00.000Z",
			"2026-03-29T22:00:00.000Z",
		]);
		expect(body.points.map((p: { end: string }) => p.end)).toEqual([
			"2026-03-28T23:00:00.000Z",
			"2026-03-29T22:00:00.000Z",
			"2026-03-30T22:00:00.000Z",
		]);
		expect(body.points.map((p: { metrics: unknown }) => p.metrics)).toEqual([
			{ pageviews: 1, sessions: 1 },
			{ pageviews: 2, sessions: 2 },
			{ pageviews: 1, sessions: 1 },
		]);
	});

	it("has empty buckets as zeros, and a rate of an empty bucket as null", async () => {
		// Oct 26 to Oct 28. Oct 27 holds S9 and Oct 28 holds nothing.
		const body = ok(
			await series(a, {
				...days("2026-10-26", "2026-10-28"),
				metrics: ["pageviews", "visitors", "sessions", "bounce_rate"],
			}),
		);
		expect(body.points.map((p: { metrics: unknown }) => p.metrics)).toEqual([
			{ pageviews: 4, visitors: 2, sessions: 2, bounce_rate: 0 },
			{ pageviews: 1, visitors: 1, sessions: 1, bounce_rate: 1 },
			{ pageviews: 0, visitors: 0, sessions: 0, bounce_rate: null },
		]);
	});

	it("chooses hours for up to two days and days for more, and honours a request", async () => {
		const two = ok(
			await series(a, {
				...days("2026-10-26", "2026-10-27"),
				metrics: ["pageviews"],
			}),
		);
		expect(two.interval).toBe("hour");
		expect(two.points).toHaveLength(48);
		const three = ok(
			await series(a, {
				...days("2026-10-26", "2026-10-28"),
				metrics: ["pageviews"],
			}),
		);
		expect(three.interval).toBe("day");
		const asked = ok(
			await series(a, {
				...days("2026-10-26", "2026-10-28"),
				metrics: ["pageviews"],
				interval: "hour",
			}),
		);
		expect(asked.points).toHaveLength(72);
	});

	it("cuts the comparison period's buckets in the same zone, across the change", async () => {
		// Current Oct 26 to Oct 28. Previous Oct 23 to Oct 25.
		// Previous Oct 23 [Oct 22 22:00Z, Oct 23 22:00Z): S8 = 1 page view.
		// Oct 24 [Oct 23 22:00Z, Oct 24 22:00Z): S1's first two = 2.
		// Oct 25 [Oct 24 22:00Z, Oct 25 23:00Z), 25 hours: 5 page views,
		// 6 events, 4 visitors, S2 S3 S4 started, bounce 2/3.
		const body = ok(
			await series(a, {
				...days("2026-10-26", "2026-10-28"),
				metrics: ["pageviews", "events", "visitors", "sessions", "bounce_rate"],
				compare: true,
			}),
		);
		expect(body.comparison.interval).toBe("day");
		expect(
			body.comparison.points.map((p: { start: string }) => p.start),
		).toEqual([
			"2026-10-22T22:00:00.000Z",
			"2026-10-23T22:00:00.000Z",
			"2026-10-24T22:00:00.000Z",
		]);
		expect(body.comparison.points[2].end).toBe("2026-10-25T23:00:00.000Z");
		expect(
			body.comparison.points.map((p: { metrics: unknown }) => p.metrics),
		).toEqual([
			{ pageviews: 1, events: 1, visitors: 1, sessions: 1, bounce_rate: 1 },
			{ pageviews: 2, events: 2, visitors: 1, sessions: 1, bounce_rate: 0 },
			{
				pageviews: 5,
				events: 6,
				visitors: 4,
				sessions: 3,
				bounce_rate: 2 / 3,
			},
		]);
	});

	it("filters a series", async () => {
		// Search sessions on Oct 24 to Oct 26: S1 (Oct 24, 3 views) and S6
		// (Oct 26, 2 views).
		const body = ok(
			await series(a, {
				...days("2026-10-24", "2026-10-26"),
				metrics: ["pageviews"],
				filters: [{ dimension: "channel", operator: "eq", value: "search" }],
			}),
		);
		// S1's views: 21:30Z and 21:40Z are Oct 24, 22:40Z is Oct 25.
		expect(body.points.map((p: { metrics: unknown }) => p.metrics)).toEqual([
			{ pageviews: 2 },
			{ pageviews: 1 },
			{ pageviews: 2 },
		]);
	});
});

describe("breakdown, worked by hand, site A, Oct 24 to Oct 26", () => {
	const W1 = days("2026-10-24", "2026-10-26");
	const rows = (body: {
		rows: { value: string | null; metrics: Record<string, number | null> }[];
	}) => body.rows.map((r) => [r.value, r.metrics]);

	it("breaks sessions down by kind and respects a narrower kind filter (#113)", async () => {
		const query = { ...W1, dimension: "kind", metrics: ["sessions"] };
		const body = ok(await breakdown(a, query));
		expect(body.dimension).toBe("kind");
		expect(rows(body)).toEqual([["person", { sessions: 6 }]]);
		const bots = ok(
			await breakdown(a, {
				...query,
				filters: [{ dimension: "kind", operator: "eq", value: "bot" }],
			}),
		);
		expect(bots.rows).toEqual([]);
	});

	it("includes non-person server events in a breakdown by kind (#113)", async () => {
		const site = await sites.create({
			slug: "kinds",
			name: "Kinds",
			hostnames: ["kinds.test"],
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: { analytics_mode: "extended" as const },
		});
		const at = new Date("2026-10-25T12:00:00Z");
		await store.insertServerEvents(
			(["person", "agent", "agent"] as const).map((kind, i) => ({
				siteId: site.id,
				type: "event",
				name: "signup",
				receivedAt: at,
				properties: {},
				userId: kind,
				idempotencyKey: `event-${i}`,
				kind,
			})),
			at,
		);
		const query = { ...W1, metrics: ["events"] };
		expect(ok(await totals(site, query)).metrics).toEqual({ events: 1 });
		expect(
			rows(ok(await breakdown(site, { ...query, dimension: "kind" }))),
		).toEqual([
			["agent", { events: 2 }],
			["person", { events: 1 }],
		]);
	});

	it("breaks sessions down by channel, sorted, ties by value", async () => {
		// search S1 S6 = 2 (bounce 0). direct S2, paid S4 (bounces), social S3,
		// referral S5 (not). Ties at 1 sort by the value in byte order:
		// direct, paid, referral, social.
		const body = ok(
			await breakdown(a, {
				...W1,
				dimension: "channel",
				metrics: ["sessions", "bounce_rate"],
			}),
		);
		expect(body.dimension).toBe("channel");
		expect(rows(body)).toEqual([
			["search", { sessions: 2, bounce_rate: 0 }],
			["direct", { sessions: 1, bounce_rate: 1 }],
			["paid", { sessions: 1, bounce_rate: 1 }],
			["referral", { sessions: 1, bounce_rate: 0 }],
			["social", { sessions: 1, bounce_rate: 0 }],
		]);
		expect(body.has_more).toBe(false);
		expect(body.freshness.last_event_at).toBe("2026-10-27T12:00:00.000Z");
	});

	it("breaks sessions down by source, with a null row last among ties and uppercase before lowercase", async () => {
		// Google S1 S4 = 2. Then Bing, Reddit, blog.example.net and the null of
		// S2 at 1 each. Byte order: "Bing" "Reddit" "blog.example.net".
		const body = ok(
			await breakdown(a, {
				...W1,
				dimension: "source",
				metrics: ["sessions"],
			}),
		);
		expect(rows(body)).toEqual([
			["Google", { sessions: 2 }],
			["Bing", { sessions: 1 }],
			["Reddit", { sessions: 1 }],
			["blog.example.net", { sessions: 1 }],
			[null, { sessions: 1 }],
		]);
	});

	it("breaks sessions down by referrer host, the campaign fields and the landing and exit pages", async () => {
		const by = async (dimension: string) =>
			rows(ok(await breakdown(a, { ...W1, dimension, metrics: ["sessions"] })));
		// S1 and S4 come from www.google.com.
		expect(await by("referrer_host")).toEqual([
			["www.google.com", { sessions: 2 }],
			["blog.example.net", { sessions: 1 }],
			["www.bing.com", { sessions: 1 }],
			["www.reddit.com", { sessions: 1 }],
			[null, { sessions: 1 }],
		]);
		// Only S4 has campaign fields. The other five have none.
		expect(await by("utm_source")).toEqual([
			[null, { sessions: 5 }],
			["google", { sessions: 1 }],
		]);
		expect(await by("utm_medium")).toEqual([
			[null, { sessions: 5 }],
			["cpc", { sessions: 1 }],
		]);
		expect(await by("utm_campaign")).toEqual([
			[null, { sessions: 5 }],
			["spring", { sessions: 1 }],
		]);
		expect(await by("utm_term")).toEqual([
			[null, { sessions: 5 }],
			["shoes", { sessions: 1 }],
		]);
		expect(await by("utm_content")).toEqual([
			[null, { sessions: 5 }],
			["a", { sessions: 1 }],
		]);
		// Landing: S1 S2 S4 S5 at /, S3 /blog, S6 /pricing.
		expect(await by("landing_page")).toEqual([
			["/", { sessions: 4 }],
			["/blog", { sessions: 1 }],
			["/pricing", { sessions: 1 }],
		]);
		// Exit: S2 S4 S5 at /, S1 /docs, S3 /pricing, S6 /signup.
		expect(await by("exit_page")).toEqual([
			["/", { sessions: 3 }],
			["/docs", { sessions: 1 }],
			["/pricing", { sessions: 1 }],
			["/signup", { sessions: 1 }],
		]);
	});

	it("breaks page views down by page path", async () => {
		// /: S1 first, S2, S4, S5 = 4. /pricing: S1 second, S3 second, S6 first
		// = 3. /blog 1, /docs 1, /old 1 (the legacy view), /signup 1 (S6).
		// 4 + 3 + 4 = 11 page views.
		const body = ok(
			await breakdown(a, {
				...W1,
				dimension: "page_path",
				metrics: ["pageviews"],
			}),
		);
		expect(rows(body)).toEqual([
			["/", { pageviews: 4 }],
			["/pricing", { pageviews: 3 }],
			["/blog", { pageviews: 1 }],
			["/docs", { pageviews: 1 }],
			["/old", { pageviews: 1 }],
			["/signup", { pageviews: 1 }],
		]);
	});

	it("counts the visitors of a path from every event that has it", async () => {
		// /: v1 v2 v4 v5 (S5's signup is also at /) = 4. /pricing: v1 v3 v6 = 3
		// (S3's signup is at /pricing). /blog v3, /docs v1, /signup v6 (a page
		// view and the download) = 1 each. /old has no visitor id = 0.
		const body = ok(
			await breakdown(a, {
				...W1,
				dimension: "page_path",
				metrics: ["visitors"],
			}),
		);
		expect(rows(body)).toEqual([
			["/", { visitors: 4 }],
			["/pricing", { visitors: 3 }],
			["/blog", { visitors: 1 }],
			["/docs", { visitors: 1 }],
			["/signup", { visitors: 1 }],
			["/old", { visitors: 0 }],
		]);
	});

	it("uses the current plan of this site for event-name rows (#100)", async () => {
		const plans = new PgTrackingPlanStore(scratch().pool);
		const read = async () =>
			ok(
				await breakdown(a, {
					...W1,
					dimension: "event_name",
					metrics: ["events"],
				}),
			).rows;
		const plan = {
			events: {
				signup: {
					description: "A declaration",
					conversion: false,
					properties: {},
				},
			},
			page_properties: {},
		};
		const expected = (declared: boolean) => [
			{ value: "signup", declared, metrics: { events: 2 } },
			{ value: "download", declared: false, metrics: { events: 1 } },
		];
		const blank = { events: {}, page_properties: {} };
		try {
			await plans.replace(b.id, plan);
			expect(await read()).toEqual(expected(false));
			await plans.replace(a.id, plan);
			expect(await read()).toEqual(expected(true));
			await plans.replace(a.id, blank);
			expect(await read()).toEqual(expected(false));
		} finally {
			await plans.replace(a.id, blank);
			await plans.replace(b.id, blank);
		}
	});
	it("breaks events down by event name, custom events only", async () => {
		// signup: S3 and S5 = 2. download: S6 = 1. Page views have no name.
		const body = ok(
			await breakdown(a, {
				...W1,
				dimension: "event_name",
				metrics: ["events", "visitors"],
			}),
		);
		expect(rows(body)).toEqual([
			["signup", { events: 2, visitors: 2 }],
			["download", { events: 1, visitors: 1 }],
		]);
	});

	it("breaks events down by one property, whose key is a request value", async () => {
		// plan: pro (S3), free (S5), one each, in byte order free then pro.
		const plan = ok(
			await breakdown(a, {
				...W1,
				dimension: "event_property",
				property_key: "plan",
				metrics: ["events"],
			}),
		);
		expect(plan.property_key).toBe("plan");
		expect(rows(plan)).toEqual([
			["free", { events: 1 }],
			["pro", { events: 1 }],
		]);
		const file = ok(
			await breakdown(a, {
				...W1,
				dimension: "event_property",
				property_key: "file",
				metrics: ["events"],
			}),
		);
		expect(rows(file)).toEqual([["guide.pdf", { events: 1 }]]);
		const none = ok(
			await breakdown(a, {
				...W1,
				dimension: "event_property",
				property_key: "no-such-key",
				metrics: ["events"],
			}),
		);
		expect(none.rows).toEqual([]);
	});

	it("breaks page views and visitors down by channel, through the session", async () => {
		// Page views: search S1 3 + S6 2 = 5; social S3 2; direct S2 1; paid S4
		// 1; referral S5 1; none: the legacy view 1. 5+2+1+1+1+1 = 11.
		// Visitors: search v1 v6 = 2; one each for direct, social, paid and
		// referral; none 0 (no visitor id).
		const pageviews = ok(
			await breakdown(a, {
				...W1,
				dimension: "channel",
				metrics: ["pageviews"],
			}),
		);
		expect(rows(pageviews)).toEqual([
			["search", { pageviews: 5 }],
			["social", { pageviews: 2 }],
			["direct", { pageviews: 1 }],
			["paid", { pageviews: 1 }],
			["referral", { pageviews: 1 }],
			[null, { pageviews: 1 }],
		]);
		const visitors = ok(
			await breakdown(a, {
				...W1,
				dimension: "channel",
				metrics: ["visitors"],
			}),
		);
		expect(rows(visitors)).toEqual([
			["search", { visitors: 2 }],
			["direct", { visitors: 1 }],
			["paid", { visitors: 1 }],
			["referral", { visitors: 1 }],
			["social", { visitors: 1 }],
			[null, { visitors: 0 }],
		]);
	});

	it("gives a session with no label a null row", async () => {
		// The seven day range holds S8, from before migration 0007.
		clock = new Date("2026-10-28T10:00:00Z");
		const body = ok(
			await breakdown(a, {
				range: { preset: "7d" },
				dimension: "channel",
				metrics: ["sessions"],
			}),
		);
		// search S1 S6 S7 = 3. direct S2 S9 = 2. paid, referral, social 1 each.
		// null S8 = 1.
		expect(rows(body)).toEqual([
			["search", { sessions: 3 }],
			["direct", { sessions: 2 }],
			["paid", { sessions: 1 }],
			["referral", { sessions: 1 }],
			["social", { sessions: 1 }],
			[null, { sessions: 1 }],
		]);
	});

	it("sorts by a metric in either direction, or by the value", async () => {
		const sorted = async (extra: Record<string, unknown>) =>
			ok(
				await breakdown(a, {
					...W1,
					dimension: "page_path",
					metrics: ["pageviews", "visitors"],
					...extra,
				}),
			).rows.map((r: { value: string }) => r.value);
		expect(await sorted({ sort_by: "value", direction: "asc" })).toEqual([
			"/",
			"/blog",
			"/docs",
			"/old",
			"/pricing",
			"/signup",
		]);
		expect(await sorted({ sort_by: "value", direction: "desc" })).toEqual([
			"/signup",
			"/pricing",
			"/old",
			"/docs",
			"/blog",
			"/",
		]);
		// Ascending by page views: the four ones in byte order, then 3, then 4.
		expect(await sorted({ sort_by: "pageviews", direction: "asc" })).toEqual([
			"/blog",
			"/docs",
			"/old",
			"/signup",
			"/pricing",
			"/",
		]);
	});

	it("filters a breakdown", async () => {
		// Page views by path for search sessions only: S1: /, /pricing, /docs.
		// S6: /pricing, /signup. So /pricing 2, then /, /docs, /signup.
		const body = ok(
			await breakdown(a, {
				...W1,
				dimension: "page_path",
				metrics: ["pageviews"],
				filters: [{ dimension: "channel", operator: "eq", value: "search" }],
			}),
		);
		expect(rows(body)).toEqual([
			["/pricing", { pageviews: 2 }],
			["/", { pageviews: 1 }],
			["/docs", { pageviews: 1 }],
			["/signup", { pageviews: 1 }],
		]);
	});
});

describe("paging a breakdown", () => {
	const W1 = days("2026-10-24", "2026-10-26");
	let wide: Site;
	const widePaths = Array.from(
		{ length: 120 },
		(_, i) => `/p${String(i).padStart(3, "0")}`,
	);
	beforeAll(async () => {
		wide = await sites.create({
			slug: "wide",
			name: "Wide",
			hostnames: ["wide.test"],
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: { analytics_mode: "extended" as const },
		});
		await store.insertBatch(
			[...widePaths].reverse().map((path, i) => ({
				siteId: wide.id,
				type: "pageview",
				name: null,
				receivedAt: new Date(Date.UTC(2026, 9, 26, 12, 0, i)),
				properties: {},
				hostname: "wide.test",
				path,
				params: {},
				hasClickId: false,
			})),
		);
	});
	const base = {
		...W1,
		dimension: "page_path",
		metrics: ["pageviews"],
	};

	it("pages by an offset, in a stable order when rows tie", async () => {
		// Six rows: 4, 3, then four ties at 1 in byte order of the path.
		const first = ok(await breakdown(a, { ...base, limit: 2, offset: 0 }));
		const second = ok(await breakdown(a, { ...base, limit: 2, offset: 2 }));
		const third = ok(await breakdown(a, { ...base, limit: 2, offset: 4 }));
		expect(first.rows.map((r: { value: string }) => r.value)).toEqual([
			"/",
			"/pricing",
		]);
		expect(first.has_more).toBe(true);
		expect(first.limit).toBe(2);
		expect(first.offset).toBe(0);
		expect(second.rows.map((r: { value: string }) => r.value)).toEqual([
			"/blog",
			"/docs",
		]);
		expect(second.has_more).toBe(true);
		expect(third.rows.map((r: { value: string }) => r.value)).toEqual([
			"/old",
			"/signup",
		]);
		expect(third.has_more).toBe(false);
	});

	it("answers an offset past the end with no rows", async () => {
		const body = ok(await breakdown(a, { ...base, limit: 10, offset: 900 }));
		expect(body.rows).toEqual([]);
		expect(body.has_more).toBe(false);
	});

	it("never repeats or drops a row across pages when a hundred and twenty rows tie", async () => {
		// Site W has 120 page views on 120 different paths, one each, so every
		// row ties. Pages of 50 must add up to the 120 paths in byte order.
		const seen: string[] = [];
		for (const offset of [0, 50, 100]) {
			const page = ok(
				await breakdown(wide, {
					...W1,
					dimension: "page_path",
					metrics: ["pageviews"],
					limit: 50,
					offset,
				}),
			);
			seen.push(...page.rows.map((r: { value: string }) => r.value));
		}
		expect(seen).toEqual(widePaths);
	});

	it("caps one page and the rows reachable at all", async () => {
		const tooMany = refused(
			await breakdown(a, { ...base, limit: 101, offset: 0 }),
		);
		expect(tooMany.fields).toContain("limit");
		const tooDeep = refused(
			await breakdown(a, { ...base, limit: 100, offset: 901 }),
		);
		expect(tooDeep.fields).toContain("offset");
		refused(await breakdown(a, { ...base, limit: 0 }));
		refused(await breakdown(a, { ...base, offset: -1 }));
		refused(await breakdown(a, { ...base, limit: 1.5 }));
		// The last page that is allowed.
		ok(await breakdown(a, { ...base, limit: 100, offset: 900 }));
	});

	it("holds the store to the row limit as well, whatever the route lets through", async () => {
		const result = await store.breakdown({
			siteId: wide.id,
			timeZone: "UTC",
			range: { startDate: "2026-10-26", endDate: "2026-10-27" },
			dimension: "page_path",
			propertyKey: null,
			metrics: ["pageviews"],
			filters: [],
			sortBy: "pageviews",
			direction: "desc",
			limit: 100_000,
			offset: 0,
		});
		expect(result.rows).toHaveLength(100);
		expect(result.hasMore).toBe(true);
	});
});

describe("site B and the walls between sites", () => {
	// Site B, in UTC, Oct 24 to Oct 26.
	// Events: S21 2, S22 2, S23 1, S24 3 = 8. Page views 2 + 1 + 1 + 3 = 7.
	// Visitors 4. Sessions 4. Bounce S23 = 1/4. Durations S21 300 s (12:00 to
	// 12:05), S22 60 s, S23 0, S24 120 s = 480, so 120. Views 7/4.
	const W1 = days("2026-10-24", "2026-10-26");

	it("answers its own numbers", async () => {
		const body = ok(await totals(b, { ...W1, metrics: ALL }));
		expect(body.metrics).toEqual({
			visitors: 4,
			sessions: 4,
			pageviews: 7,
			events: 8,
			bounce_rate: 1 / 4,
			avg_session_duration: 120,
			views_per_session: 7 / 4,
		});
		expect(body.range.time_zone).toBe("UTC");
		expect(body.range.from).toBe("2026-10-24T00:00:00.000Z");
		expect(body.freshness.last_event_at).toBe("2026-10-26T08:02:00.000Z");
	});

	it("cuts B's days in UTC", async () => {
		// Oct 24: S21 2 events, 2 page views, 1 visitor. Oct 25: S22 2 (one page
		// view) and S23 1 = 3 events, 2 page views, 2 visitors. Oct 26: S24 = 3.
		const body = ok(
			await series(b, {
				...W1,
				metrics: ["events", "pageviews", "visitors"],
			}),
		);
		expect(body.points.map((p: { metrics: unknown }) => p.metrics)).toEqual([
			{ events: 2, pageviews: 2, visitors: 1 },
			{ events: 3, pageviews: 2, visitors: 2 },
			{ events: 3, pageviews: 3, visitors: 1 },
		]);
	});

	it("never counts a row of the other site, on a value both sites hold", async () => {
		// A and B both hold channel search, source Google, campaign spring, path
		// /, event signup and plan pro. A's numbers are as worked above.
		const check = async (
			site: Site,
			path: "breakdown" | "totals",
			body: Record<string, unknown>,
		) => (path === "totals" ? totals(site, body) : breakdown(site, body));
		const channel = ok(
			await check(a, "breakdown", {
				...W1,
				dimension: "channel",
				metrics: ["sessions"],
			}),
		);
		expect(channel.rows[0]).toEqual({
			value: "search",
			metrics: { sessions: 2 },
		});
		const campaign = ok(
			await check(a, "breakdown", {
				...W1,
				dimension: "utm_campaign",
				metrics: ["sessions"],
			}),
		);
		expect(campaign.rows).toEqual([
			{ value: null, metrics: { sessions: 5 } },
			{ value: "spring", metrics: { sessions: 1 } },
		]);
		const plan = ok(
			await check(a, "breakdown", {
				...W1,
				dimension: "event_property",
				property_key: "plan",
				metrics: ["events"],
			}),
		);
		expect(plan.rows).toEqual([
			{ value: "free", metrics: { events: 1 } },
			{ value: "pro", metrics: { events: 1 } },
		]);
		const signup = ok(
			await check(a, "breakdown", {
				...W1,
				dimension: "event_name",
				metrics: ["events"],
			}),
		);
		expect(signup.rows[0]).toEqual({
			value: "signup",
			declared: false,
			metrics: { events: 2 },
		});
		const filtered = ok(
			await check(a, "totals", {
				...W1,
				metrics: ["pageviews", "visitors"],
				filters: [{ dimension: "page_path", operator: "eq", value: "/" }],
			}),
		);
		// A: / is S1 first, S2, S4, S5 = 4 page views, 4 visitors. B has more.
		expect(filtered.metrics).toEqual({ pageviews: 4, visitors: 4 });
		// A value only B holds is invisible to A.
		const onlyB = ok(
			await check(a, "breakdown", {
				...W1,
				dimension: "page_path",
				metrics: ["pageviews"],
				filters: [{ dimension: "page_path", operator: "eq", value: "/b-only" }],
			}),
		);
		expect(onlyB.rows).toEqual([]);
		for (const reply of [channel, campaign, plan, signup, filtered]) {
			expect(JSON.stringify(reply)).not.toContain("b-only");
		}
		// And the other way: B's page paths hold nothing of A's.
		const bPaths = ok(
			await check(b, "breakdown", {
				...W1,
				dimension: "page_path",
				metrics: ["pageviews"],
			}),
		);
		expect(bPaths.rows).toEqual([
			{ value: "/", metrics: { pageviews: 5 } },
			{ value: "/b-only", metrics: { pageviews: 1 } },
			{ value: "/pricing", metrics: { pageviews: 1 } },
		]);
		const aPaths = JSON.stringify(
			ok(
				await check(a, "breakdown", {
					...W1,
					dimension: "page_path",
					metrics: ["pageviews"],
				}),
			),
		);
		expect(aPaths).not.toContain("b-only");
	});

	it("reads an archived site", async () => {
		const arch = await sites.create({
			slug: "arch",
			name: "Arch",
			hostnames: ["arch.test"],
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: { analytics_mode: "extended" as const },
		});
		await store.insertBatch([
			{
				siteId: arch.id,
				type: "pageview",
				name: null,
				receivedAt: new Date("2026-10-25T12:00:00Z"),
				properties: {},
				hostname: "arch.test",
				path: "/",
				params: {},
				hasClickId: false,
			},
		]);
		await sites.update(arch.id, { archived: true });
		const body = ok(await totals(arch, { ...W1, metrics: ["pageviews"] }));
		expect(body.metrics).toEqual({ pageviews: 1 });
	});

	it("answers as the sites routes do for an unknown or malformed site id", async () => {
		const unknown = await post(
			"/v1/sites/00000000-0000-4000-8000-00000000ffff/query/totals",
			{ ...W1, metrics: ["pageviews"] },
		);
		refused(unknown, "not_found", 404);
		const malformed = await post("/v1/sites/not-an-id/query/totals", {
			...W1,
			metrics: ["pageviews"],
		});
		const err = refused(malformed);
		expect(err.fields).toEqual(["id"]);
		expect(malformed.text).not.toContain("not-an-id");
	});
});

const NEVER = {
	state: "never",
	last_event_at: null,
	last_test_event_at: null,
	kinds: {
		browser: { state: "never", last_event_at: null },
		server: { state: "never", last_event_at: null },
		request: { state: "never", last_event_at: null },
	},
};

describe("a site with no events", () => {
	const W = days("2026-10-24", "2026-10-26");

	it("has zero counts, null rates and a freshness of never, which is not stale", async () => {
		const body = ok(await totals(empty, { ...W, metrics: ALL }));
		expect(body.metrics).toEqual({
			visitors: 0,
			sessions: 0,
			pageviews: 0,
			events: 0,
			bounce_rate: null,
			avg_session_duration: null,
			views_per_session: null,
		});
		expect(body.freshness).toMatchObject(NEVER);
		// New York is UTC-4 until Nov 1. Oct 24 00:00 is 04:00Z.
		expect(body.range.from).toBe("2026-10-24T04:00:00.000Z");
	});

	it("has every bucket, as zeros", async () => {
		const body = ok(
			await series(empty, { ...W, metrics: ["pageviews", "bounce_rate"] }),
		);
		expect(body.points).toHaveLength(3);
		expect(body.points.map((p: { metrics: unknown }) => p.metrics)).toEqual([
			{ pageviews: 0, bounce_rate: null },
			{ pageviews: 0, bounce_rate: null },
			{ pageviews: 0, bounce_rate: null },
		]);
		expect(body.freshness).toMatchObject(NEVER);
	});

	it("has no breakdown rows", async () => {
		const body = ok(
			await breakdown(empty, {
				...W,
				dimension: "channel",
				metrics: ["sessions"],
			}),
		);
		expect(body.rows).toEqual([]);
		expect(body.has_more).toBe(false);
		expect(body.freshness).toMatchObject(NEVER);
	});
});

describe("what the routes refuse", () => {
	const W = days("2026-10-24", "2026-10-26");
	const MARK = "zq9marker";

	const fixedMessage = (res: Reply) => {
		expect(res.text).not.toContain(MARK);
	};

	it("refuses an unknown metric, dimension, operator and sort, naming the field only", async () => {
		const metric = await totals(a, { ...W, metrics: [`${MARK}`] });
		expect(refused(metric).fields).toEqual(["metrics[]"]);
		fixedMessage(metric);
		const dimension = await breakdown(a, {
			...W,
			dimension: MARK,
			metrics: ["sessions"],
		});
		expect(refused(dimension).fields).toEqual(["dimension"]);
		fixedMessage(dimension);
		const field = await totals(a, {
			...W,
			metrics: ["sessions"],
			filters: [{ dimension: MARK, operator: "eq", value: "x" }],
		});
		expect(refused(field).fields).toEqual(["filters[].dimension"]);
		fixedMessage(field);
		const operator = await totals(a, {
			...W,
			metrics: ["sessions"],
			filters: [{ dimension: "channel", operator: MARK, value: "x" }],
		});
		expect(refused(operator).fields).toEqual(["filters[].operator"]);
		fixedMessage(operator);
		const sort = await breakdown(a, {
			...W,
			dimension: "channel",
			metrics: ["sessions"],
			sort_by: MARK,
		});
		expect(refused(sort).fields).toEqual(["sort_by"]);
		fixedMessage(sort);
		const direction = await breakdown(a, {
			...W,
			dimension: "channel",
			metrics: ["sessions"],
			direction: MARK,
		});
		expect(refused(direction).fields).toEqual(["direction"]);
		fixedMessage(direction);
	});

	it("refuses a sort by a metric that was not asked for", async () => {
		const res = await breakdown(a, {
			...W,
			dimension: "channel",
			metrics: ["sessions"],
			sort_by: "visitors",
		});
		expect(refused(res).fields).toEqual(["sort_by"]);
	});

	it("breaks down the opening device across session and event grains, scoped to site and selected kinds", async () => {
		for (const [dimension, value] of [
			["device", "mobile"],
			["browser", "Safari"],
			["os", "iOS"],
			["country", "SE"],
		]) {
			const filters = [{ dimension, operator: "eq", value }];
			expect(
				ok(await breakdown(a, { ...W, dimension, metrics: ["sessions"] })).rows,
			).toEqual([
				{ value: "unknown", metrics: { sessions: 5 } },
				{ value, metrics: { sessions: 1 } },
			]);
			expect(
				ok(
					await totals(a, {
						...W,
						filters,
						metrics: ["sessions", "pageviews", "visitors"],
					}),
				).metrics,
			).toEqual({ sessions: 1, pageviews: 3, visitors: 1 });
			expect(
				ok(
					await totals(b, {
						...W,
						filters,
						metrics: ["sessions", "pageviews"],
					}),
				).metrics,
			).toEqual({ sessions: 0, pageviews: 0 });
			const all = [
				...filters,
				{ dimension: "kind", operator: "in", values: ["person", "bot"] },
			];
			expect(
				ok(
					await breakdown(a, {
						...W,
						dimension,
						metrics: ["pageviews"],
						filters: all,
					}),
				).rows,
			).toEqual([{ value, metrics: { pageviews: 3 } }]);
		}
	});
	it("refuses a metric and a dimension that do not go together", async () => {
		// The table of allowed pairs is in the pull request and in
		// docs/architecture.md. Session metrics take session dimensions only.
		for (const [metric, dimension] of [
			["bounce_rate", "page_path"],
			["sessions", "event_name"],
			["avg_session_duration", "event_property"],
			["views_per_session", "event_name"],
			["pageviews", "event_name"],
		]) {
			const res = await breakdown(a, {
				...W,
				dimension,
				property_key: dimension === "event_property" ? "plan" : undefined,
				metrics: [metric],
			});
			const err = refused(res);
			expect(err.message).toBe(
				"This metric cannot be asked with this dimension.",
			);
		}
		// The same table decides a filter.
		const filtered = await totals(a, {
			...W,
			metrics: ["sessions"],
			filters: [{ dimension: "page_path", operator: "eq", value: "/" }],
		});
		expect(refused(filtered).message).toBe(
			"This metric cannot be asked with this dimension.",
		);
		// A breakdown does not mix event metrics with session metrics.
		const mixed = await breakdown(a, {
			...W,
			dimension: "channel",
			metrics: ["visitors", "sessions"],
		});
		refused(mixed);
	});

	it("refuses a property key that is missing, or given for another dimension", async () => {
		refused(
			await breakdown(a, {
				...W,
				dimension: "event_property",
				metrics: ["events"],
			}),
		);
		refused(
			await breakdown(a, {
				...W,
				dimension: "channel",
				property_key: "plan",
				metrics: ["sessions"],
			}),
		);
		refused(
			await totals(a, {
				...W,
				metrics: ["events"],
				filters: [{ dimension: "event_property", operator: "eq", value: "x" }],
			}),
		);
	});

	it("caps the filters, the values of an in list and the length of a value", async () => {
		const one = { dimension: "channel", operator: "eq", value: "search" };
		ok(
			await totals(a, {
				...W,
				metrics: ["sessions"],
				filters: Array.from({ length: 10 }, () => one),
			}),
		);
		refused(
			await totals(a, {
				...W,
				metrics: ["sessions"],
				filters: Array.from({ length: 11 }, () => one),
			}),
		);
		const list = (n: number) => ({
			dimension: "channel",
			operator: "in",
			values: Array.from({ length: n }, (_, i) => `v${i}`),
		});
		ok(await totals(a, { ...W, metrics: ["sessions"], filters: [list(50)] }));
		refused(
			await totals(a, { ...W, metrics: ["sessions"], filters: [list(51)] }),
		);
		refused(
			await totals(a, { ...W, metrics: ["sessions"], filters: [list(0)] }),
		);
		const long = (n: number) => ({
			dimension: "source",
			operator: "eq",
			value: "x".repeat(n),
		});
		ok(await totals(a, { ...W, metrics: ["sessions"], filters: [long(512)] }));
		refused(
			await totals(a, { ...W, metrics: ["sessions"], filters: [long(513)] }),
		);
		refused(
			await totals(a, {
				...W,
				metrics: ["sessions"],
				filters: [{ dimension: "source", operator: "eq", value: "" }],
			}),
		);
		// A value for an operator that takes a list, and the other way.
		refused(
			await totals(a, {
				...W,
				metrics: ["sessions"],
				filters: [{ dimension: "source", operator: "in", value: "x" }],
			}),
		);
		refused(
			await totals(a, {
				...W,
				metrics: ["sessions"],
				filters: [{ dimension: "source", operator: "eq", values: ["x"] }],
			}),
		);
	});

	it("caps the range, the hourly range and the property key", async () => {
		// 366 days is the longest. 2026-01-01 to 2026-12-31 is 365.
		ok(
			await totals(a, {
				...days("2026-01-01", "2026-12-31"),
				metrics: ["pageviews"],
			}),
		);
		ok(
			await totals(a, {
				...days("2025-12-31", "2026-12-31"),
				metrics: ["pageviews"],
			}),
		);
		const long = await totals(a, {
			...days("2025-12-30", "2026-12-31"),
			metrics: ["pageviews"],
		});
		expect(refused(long).fields).toEqual(["range"]);
		// The end before the start.
		refused(
			await totals(a, {
				...days("2026-10-26", "2026-10-24"),
				metrics: ["pageviews"],
			}),
		);
		// Hours for up to 31 days.
		ok(
			await series(a, {
				...days("2026-10-01", "2026-10-31"),
				metrics: ["pageviews"],
				interval: "hour",
			}),
		);
		const hours = await series(a, {
			...days("2026-10-01", "2026-11-01"),
			metrics: ["pageviews"],
			interval: "hour",
		});
		expect(refused(hours).fields).toEqual(["interval"]);
		const key = (n: number) => ({
			...W,
			dimension: "event_property",
			property_key: "k".repeat(n),
			metrics: ["events"],
		});
		ok(await breakdown(a, key(64)));
		refused(await breakdown(a, key(65)));
		refused(await breakdown(a, key(0)));
	});

	it("refuses a body that is not what the schema says", async () => {
		refused(await totals(a, { ...W }));
		refused(await totals(a, { ...W, metrics: [] }));
		refused(await totals(a, { ...W, metrics: ["sessions", "sessions"] }));
		refused(await totals(a, { metrics: ["sessions"] }));
		refused(
			await totals(a, {
				range: { preset: "7d", from: "2026-10-24", to: "2026-10-26" },
				metrics: ["sessions"],
			}),
		);
		refused(
			await totals(a, { range: { preset: "forever" }, metrics: ["sessions"] }),
		);
		refused(await totals(a, { ...W, metrics: ["sessions"], extra: 1 }));
		refused(await totals(a, { ...W, metrics: ["sessions"], compare: "yes" }));
		// Comparing is for totals and series.
		refused(
			await breakdown(a, {
				...W,
				dimension: "channel",
				metrics: ["sessions"],
				compare: true,
			}),
		);
		const notJson = await totals(a, "{not json");
		expect(notJson.status).toBe(400);
		expect(notJson.json.error.code).toBe("bad_request");
	});
});

describe("injection", () => {
	const W = days("2026-10-24", "2026-10-26");
	const tables = ["events", "sessions", "sites", "site_hostnames"];

	const countsOf = async () => {
		const out: number[] = [];
		for (const t of tables) {
			const r = await scratch().pool.query(
				`select count(*)::int as n from ${t}`,
			);
			out.push(r.rows[0].n);
		}
		return out;
	};

	// Text a stranger might send, as a name, a key, a value, a date or a limit.
	const hostile = [
		`channel"; drop table sessions; --`,
		`channel) or 1=1 --`,
		`sessions); select pg_sleep(30); --`,
		`'; delete from events; --`,
		`" or ""="`,
		`$1`,
		`\\`,
		"__proto__",
		"constructor",
		"toString",
		"hasOwnProperty",
		"m0; drop table events",
		"1",
		"0 offset 0",
		"é‮",
	];

	it("refuses or treats as data every hostile string, and leaves the tables alone", async () => {
		const before = await countsOf();
		const replies: Reply[] = [];
		for (const text of hostile) {
			replies.push(
				await totals(a, { ...W, metrics: [text] }),
				await breakdown(a, {
					...W,
					dimension: text,
					metrics: ["sessions"],
				}),
				await breakdown(a, {
					...W,
					dimension: "channel",
					metrics: ["sessions"],
					sort_by: text,
				}),
				await breakdown(a, {
					...W,
					dimension: "channel",
					metrics: ["sessions"],
					direction: text,
				}),
				await totals(a, {
					...W,
					metrics: ["sessions"],
					filters: [{ dimension: text, operator: "eq", value: "x" }],
				}),
				await totals(a, {
					...W,
					metrics: ["sessions"],
					filters: [{ dimension: "channel", operator: text, value: "x" }],
				}),
				await series(a, {
					...W,
					metrics: ["sessions"],
					interval: text,
				}),
				await totals(a, { range: { preset: text }, metrics: ["sessions"] }),
				await totals(a, {
					range: { from: text, to: "2026-10-26" },
					metrics: ["sessions"],
				}),
				await totals(a, {
					range: { from: "2026-10-24", to: text },
					metrics: ["sessions"],
				}),
				await breakdown(a, {
					...W,
					dimension: "channel",
					metrics: ["sessions"],
					limit: text,
				}),
				await breakdown(a, {
					...W,
					dimension: "channel",
					metrics: ["sessions"],
					offset: text,
				}),
			);
		}
		for (const reply of replies) {
			// Every one is refused, in the one shape, and none echoes the input.
			refused(reply);
			for (const text of hostile.filter((t) => t.length > 3)) {
				expect(reply.text).not.toContain(text);
			}
		}
		expect(await countsOf()).toEqual(before);
		// And a question still works afterwards.
		expect(
			ok(await totals(a, { ...W, metrics: ["sessions"] })).metrics,
		).toEqual({ sessions: 6 });
	});

	it("treats a hostile filter value, property key and number as data", async () => {
		const before = await countsOf();
		for (const text of hostile) {
			for (const operator of ["eq", "neq", "contains"]) {
				const res = await totals(a, {
					...W,
					metrics: ["sessions"],
					filters: [{ dimension: "source", operator, value: text }],
				});
				const body = ok(res);
				// No source holds this text. eq and contains match nothing, and
				// neq matches every session of site A in the range and none of B.
				expect(body.metrics.sessions).toBe(operator === "neq" ? 6 : 0);
				expect(res.text).not.toContain("b-only");
			}
			const inList = ok(
				await totals(a, {
					...W,
					metrics: ["sessions"],
					filters: [{ dimension: "source", operator: "in", values: [text] }],
				}),
			);
			expect(inList.metrics.sessions).toBe(0);
			const key = ok(
				await breakdown(a, {
					...W,
					dimension: "event_property",
					property_key: text,
					metrics: ["events"],
				}),
			);
			expect(key.rows).toEqual([]);
			const asKey = ok(
				await totals(a, {
					...W,
					metrics: ["events"],
					filters: [
						{
							dimension: "event_property",
							property_key: text,
							operator: "eq",
							value: "pro",
						},
					],
				}),
			);
			expect(asKey.metrics.events).toBe(0);
		}
		// A tautology as a value does not widen the answer.
		const wide = ok(
			await totals(a, {
				...W,
				metrics: ["sessions"],
				filters: [
					{ dimension: "source", operator: "eq", value: "x' or '1'='1" },
				],
			}),
		);
		expect(wide.metrics.sessions).toBe(0);
		expect(await countsOf()).toEqual(before);
	});

	it("refuses a NUL character, which a text column cannot hold, instead of failing in the database", async () => {
		refused(
			await totals(a, {
				...W,
				metrics: ["sessions"],
				filters: [{ dimension: "source", operator: "eq", value: "a\u0000b" }],
			}),
		);
		refused(
			await breakdown(a, {
				...W,
				dimension: "event_property",
				property_key: "a\u0000b",
				metrics: ["events"],
			}),
		);
	});

	it("keeps the site in the address as the only site a query reads", async () => {
		// A body has no field that names a site. A key that tries is refused.
		refused(await totals(a, { ...W, metrics: ["sessions"], site_id: b.id }));
		refused(
			await totals(a, {
				...W,
				metrics: ["sessions"],
				filters: [{ dimension: "site_id", operator: "eq", value: b.id }],
			}),
		);
		const own = ok(await totals(a, { ...W, metrics: ["sessions"] }));
		expect(own.site_id).toBe(a.id);
		expect(own.metrics.sessions).toBe(6);
	});
});

describe("the time limit", () => {
	it("stops a query that waits too long, answers the fixed error and logs class and code only", async () => {
		const pool = scratch().pool;
		const slowPool = createQueryPool(pool.options.connectionString ?? "");
		const slow = new PgEventStore(slowPool, { queryTimeoutMs: 300 });
		const app = createApp(
			testOptions({
				owners: owners(),
				dashboardOrigin: "http://127.0.0.1:9",
				store: slow,
				sites,
				logger,
				now: () => clock,
			}),
		);
		const served = await serveApp(app, logger);
		// Another connection takes the sessions table and holds it, so the
		// query waits on the lock. The wait counts against the time limit.
		const locker = new pg.Client({
			connectionString: pool.options.connectionString,
		});
		await locker.connect();
		await locker.query("begin");
		await locker.query("lock table sessions in access exclusive mode");
		// The lock is held until the answer has come, so only the time limit
		// can end the wait. The timer is a safety net for a broken limit, and
		// the test checks that the answer came before it (#274). A bound in
		// real time failed on a busy machine, where every step is late.
		let released = false;
		const release = setTimeout(() => {
			released = true;
			locker.query("rollback").catch(() => {});
		}, 20_000);
		try {
			const res = await get(served.port, `/v1/sites/${a.id}/query/totals`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					range: { from: "2026-10-24", to: "2026-10-26" },
					metrics: ["sessions"],
				}),
			});
			expect(released).toBe(false);
			const text = res.body.toString();
			expect(res.status, text).toBe(504);
			const body = JSON.parse(text);
			expect(errorBodySchema.safeParse(body).success).toBe(true);
			expect(body.error.code).toBe("query_timeout");
			expect(body.error.message).toBe(
				"The query took too long and was stopped. Try a shorter range or fewer filters.",
			);
			const logged = lines
				.map((line) => JSON.parse(line))
				.filter((e) => e.event === "request" && e.status === 504);
			expect(logged).toHaveLength(1);
			expect(logged[0].route).toBe("/v1/sites/:id/query/totals");
			expect(logged[0].error_class).toBeTypeOf("string");
			expect(logged[0].error_code).toBe("57014");
			expect(JSON.stringify(logged[0])).not.toContain(a.id);
		} finally {
			clearTimeout(release);
			await locker.query("rollback").catch(() => {});
			await locker.end();
			await served.close();
		}
		// The pool still works after a query was cancelled. It is read through
		// a store with the ordinary limit, because a plain query on a busy
		// machine can take longer than 300 ms (#274).
		const again = await new PgEventStore(slowPool).timeSeries({
			siteId: a.id,
			timeZone: "UTC",
			range: { startDate: "2026-10-24", endDate: "2026-10-27" },
			interval: "all",
			metrics: ["sessions"],
			filters: [],
		});
		expect(again.points[0]?.values.sessions).toBe(6);
		// Every connection the two reads took is back in the pool. The pool
		// holds four, so a leaked one would not stop the read above (#218).
		expect(slowPool.idleCount).toBe(slowPool.totalCount);
		await slowPool.end();
	});
});

describe("a series and the totals agree where the clocks do odd things", () => {
	// Every instant is written in UTC with its local meaning beside it, found
	// by hand from the zone's rules, and each count below is worked from the
	// list, never read from the code under test.
	//
	// A day is cut at local midnight. When midnight happens twice (the clocks
	// go back from 01:00 to 00:00), the day starts at the second one, which is
	// the rule Postgres uses for a local time that is ambiguous, so the first
	// pass through the hour after midnight is counted in the day before. When
	// midnight does not happen (the clocks go forward from 00:00 to 01:00) the
	// day starts at 01:00. An hourly series counts hours from the start of the
	// range and its last bucket ends where the range ends, so it is shorter
	// than an hour when the range is 23.5 or 24.5 hours long.
	interface Case {
		name: string;
		zone: string;
		from: string;
		to: string;
		/** Every instant is a page view and a session start. */
		seed: string[];
		/** In range, so the total. */
		total: number;
		dayLabels: string[];
		dayCounts: number[];
		hours: number;
		/** The index of an hour bucket, and what it holds. */
		hourCounts: Record<number, number>;
		/** The first and the last hour bucket as written in the answer. */
		firstStart: string;
		lastStart: string;
		lastEnd: string;
	}
	const AZORES = [
		"2026-10-24T12:00:00Z",
		"2026-10-25T00:30:00Z",
		"2026-10-25T01:30:00Z",
		"2026-10-25T12:00:00Z",
		"2026-10-26T12:00:00Z",
		"2026-10-27T00:30:00Z",
	];
	const HAVANA_FALL = [
		"2025-11-01T12:00:00Z",
		"2025-11-02T04:30:00Z",
		"2025-11-02T05:30:00Z",
		"2025-11-02T18:00:00Z",
		"2025-11-03T20:00:00Z",
		"2025-11-04T04:30:00Z",
	];
	const HAVANA_SPRING = [
		"2026-03-07T05:00:00Z",
		"2026-03-08T04:59:59Z",
		"2026-03-08T05:00:00Z",
		"2026-03-09T03:59:59Z",
		"2026-03-09T04:00:00Z",
		"2026-03-10T03:00:00Z",
	];
	const LORD_HOWE = [
		"2026-04-04T13:00:00Z",
		"2026-04-04T14:45:00Z",
		"2026-04-04T15:10:00Z",
		"2026-04-05T13:20:00Z",
		"2026-10-03T13:30:00Z",
		"2026-10-03T15:45:00Z",
		"2026-10-04T12:45:00Z",
	];
	const CALCUTTA = [
		"2026-06-09T18:30:00Z",
		"2026-06-10T18:29:59Z",
		"2026-06-10T18:30:00Z",
		"2026-06-11T18:29:59Z",
	];
	const CASES: Case[] = [
		{
			// Local Oct 24 starts 00:00Z (UTC+0). Local Oct 25 starts at the second
			// midnight, 01:00Z, and so do Oct 26 and Oct 27 (UTC-1). The range
			// is 73 hours. The 00:30Z event is local 00:30 on Oct 25, first pass.
			name: "Azores, midnight twice, three days",
			zone: "Atlantic/Azores",
			from: "2026-10-24",
			to: "2026-10-26",
			seed: AZORES,
			total: 6,
			dayLabels: ["2026-10-24", "2026-10-25", "2026-10-26"],
			dayCounts: [2, 2, 2],
			hours: 73,
			hourCounts: { 12: 1, 24: 1, 25: 1, 36: 1, 60: 1, 72: 1 },
			firstStart: "2026-10-24T00:00:00.000Z",
			lastStart: "2026-10-27T00:00:00.000Z",
			lastEnd: "2026-10-27T01:00:00.000Z",
		},
		{
			// The range ends at the second midnight, so the 00:30Z event is in it.
			name: "Azores, midnight twice, the day before it",
			zone: "Atlantic/Azores",
			from: "2026-10-24",
			to: "2026-10-24",
			seed: AZORES,
			total: 2,
			dayLabels: ["2026-10-24"],
			dayCounts: [2],
			hours: 25,
			hourCounts: { 12: 1, 24: 1 },
			firstStart: "2026-10-24T00:00:00.000Z",
			lastStart: "2026-10-25T00:00:00.000Z",
			lastEnd: "2026-10-25T01:00:00.000Z",
		},
		{
			// Local Nov 1 starts 04:00Z (UTC-4). Nov 2 starts at the second
			// midnight, 05:00Z, and Nov 3 and Nov 4 start at 05:00Z (UTC-5).
			name: "Havana, midnight twice, three days",
			zone: "America/Havana",
			from: "2025-11-01",
			to: "2025-11-03",
			seed: HAVANA_FALL,
			total: 6,
			dayLabels: ["2025-11-01", "2025-11-02", "2025-11-03"],
			dayCounts: [2, 2, 2],
			hours: 73,
			hourCounts: { 8: 1, 24: 1, 25: 1, 38: 1, 64: 1, 72: 1 },
			firstStart: "2025-11-01T04:00:00.000Z",
			lastStart: "2025-11-04T04:00:00.000Z",
			lastEnd: "2025-11-04T05:00:00.000Z",
		},
		{
			name: "Havana, midnight twice, the day before it",
			zone: "America/Havana",
			from: "2025-11-01",
			to: "2025-11-01",
			seed: HAVANA_FALL,
			total: 2,
			dayLabels: ["2025-11-01"],
			dayCounts: [2],
			hours: 25,
			hourCounts: { 8: 1, 24: 1 },
			firstStart: "2025-11-01T04:00:00.000Z",
			lastStart: "2025-11-02T04:00:00.000Z",
			lastEnd: "2025-11-02T05:00:00.000Z",
		},
		{
			// Local Mar 8 has no midnight. It starts at 01:00 local, 05:00Z, and has
			// 23 hours. Mar 7 starts 05:00Z (UTC-5), Mar 9 and Mar 10 at 04:00Z.
			name: "Havana, midnight that does not happen",
			zone: "America/Havana",
			from: "2026-03-07",
			to: "2026-03-09",
			seed: HAVANA_SPRING,
			total: 6,
			dayLabels: ["2026-03-07", "2026-03-08", "2026-03-09"],
			dayCounts: [2, 2, 2],
			hours: 71,
			hourCounts: { 0: 1, 23: 1, 24: 1, 46: 1, 47: 1, 70: 1 },
			firstStart: "2026-03-07T05:00:00.000Z",
			lastStart: "2026-03-10T03:00:00.000Z",
			lastEnd: "2026-03-10T04:00:00.000Z",
		},
		{
			// Local Apr 5 starts Apr 4 13:00Z (UTC+11), the clocks go back at 15:00Z
			// from 02:00 to 01:30, and Apr 6 starts Apr 5 13:30Z (UTC+10:30). The
			// day is 24.5 hours, so 25 hourly buckets and the last is 30 minutes.
			name: "Lord Howe, a day of 24.5 hours",
			zone: "Australia/Lord_Howe",
			from: "2026-04-05",
			to: "2026-04-05",
			seed: LORD_HOWE,
			total: 4,
			dayLabels: ["2026-04-05"],
			dayCounts: [4],
			hours: 25,
			hourCounts: { 0: 1, 1: 1, 2: 1, 24: 1 },
			firstStart: "2026-04-04T13:00:00.000Z",
			lastStart: "2026-04-05T13:00:00.000Z",
			lastEnd: "2026-04-05T13:30:00.000Z",
		},
		{
			// Local Oct 4 starts Oct 3 13:30Z (UTC+10:30), the clocks go forward at
			// 15:30Z from 02:00 to 02:30, and Oct 5 starts Oct 4 13:00Z (UTC+11).
			// The day is 23.5 hours, so 24 hourly buckets and the last is 30 minutes.
			name: "Lord Howe, a day of 23.5 hours",
			zone: "Australia/Lord_Howe",
			from: "2026-10-04",
			to: "2026-10-04",
			seed: LORD_HOWE,
			total: 3,
			dayLabels: ["2026-10-04"],
			dayCounts: [3],
			hours: 24,
			hourCounts: { 0: 1, 2: 1, 23: 1 },
			firstStart: "2026-10-03T13:30:00.000Z",
			lastStart: "2026-10-04T12:30:00.000Z",
			lastEnd: "2026-10-04T13:00:00.000Z",
		},
		{
			// A fixed offset of +5:30. Local Jun 10 is [Jun 9 18:30Z, Jun 10 18:30Z).
			name: "Calcutta, a fixed half hour offset",
			zone: "Asia/Calcutta",
			from: "2026-06-10",
			to: "2026-06-11",
			seed: CALCUTTA,
			total: 4,
			dayLabels: ["2026-06-10", "2026-06-11"],
			dayCounts: [2, 2],
			hours: 48,
			hourCounts: { 0: 1, 23: 1, 24: 1, 47: 1 },
			firstStart: "2026-06-09T18:30:00.000Z",
			lastStart: "2026-06-11T17:30:00.000Z",
			lastEnd: "2026-06-11T18:30:00.000Z",
		},
		{
			// A fixed offset of +5:30. Local Jun 10 is [Jun 9 18:30Z, Jun 10 18:30Z).
			name: "Kolkata, the name #19 made valid, a fixed half hour offset",
			zone: "Asia/Kolkata",
			from: "2026-06-10",
			to: "2026-06-11",
			seed: CALCUTTA,
			total: 4,
			dayLabels: ["2026-06-10", "2026-06-11"],
			dayCounts: [2, 2],
			hours: 48,
			hourCounts: { 0: 1, 23: 1, 24: 1, 47: 1 },
			firstStart: "2026-06-09T18:30:00.000Z",
			lastStart: "2026-06-11T17:30:00.000Z",
			lastEnd: "2026-06-11T18:30:00.000Z",
		},
	];

	const seeded = new Map<string, Site>();
	async function siteFor(zone: string, seed: string[]): Promise<Site> {
		const key = `${zone}:${seed.length}:${seed[0]}`;
		const held = seeded.get(key);
		if (held !== undefined) return held;
		const pool = scratch().pool;
		for (const [name, from, to] of [
			["events_2025_11", "2025-11-01T00:00:00Z", "2025-12-01T00:00:00Z"],
			["events_2026_04", "2026-04-01T00:00:00Z", "2026-05-01T00:00:00Z"],
			["events_2026_06", "2026-06-01T00:00:00Z", "2026-07-01T00:00:00Z"],
		] as const) {
			await pool.query(
				`create table if not exists ${name} partition of events for values from ('${from}') to ('${to}')`,
			);
		}
		const site = await sites.create({
			slug: `odd-${seeded.size}`,
			name: "Odd",
			hostnames: [`odd${seeded.size}.test`],
			timeZone: zone,
			baseCurrency: "USD",
			settings: { analytics_mode: "extended" as const },
		});
		await pool.query(
			`insert into events (received_at, type, site_id, name, properties, hostname, path, visitor_id, session_id)
			 select t::timestamptz, 'pageview', $1::uuid, null, '{}'::jsonb, 'odd.test', '/',
			        decode(lpad(to_hex(i::int), 32, '0'), 'hex'), null
			 from unnest($2::text[]) with ordinality as u(t, i)`,
			[site.id, seed],
		);
		await pool.query(
			`insert into sessions (id, site_id, visitor_id, started_at, last_activity_at, entry_page, exit_page, pageviews, events, duration_seconds, bounce, channel, source, landing_page, rules_version)
			 select gen_random_uuid(), $1::uuid, decode(lpad(to_hex(i::int), 32, '0'), 'hex'),
			        t::timestamptz, t::timestamptz, '/', '/', 1, 1, 0, true, 'direct', null, '/', 1
			 from unnest($2::text[]) with ordinality as u(t, i)`,
			[site.id, seed],
		);
		seeded.set(key, site);
		return site;
	}

	for (const c of CASES) {
		it(`${c.name}: the day series, the hour series and the totals agree`, async () => {
			const site = await siteFor(c.zone, c.seed);
			const range = { range: { from: c.from, to: c.to } };
			const metrics = ["pageviews", "sessions"];
			const sum = (points: { metrics: Record<string, number> }[], m: string) =>
				points.reduce((n, p) => n + (p.metrics[m] as number), 0);

			const whole = ok(await totals(site, { ...range, metrics }));
			expect(whole.metrics).toEqual({
				pageviews: c.total,
				sessions: c.total,
			});

			const day = ok(
				await series(site, { ...range, metrics, interval: "day" }),
			);
			expect(day.points.map((p: { label: string }) => p.label)).toEqual(
				c.dayLabels,
			);
			expect(
				day.points.map(
					(p: { metrics: { pageviews: number } }) => p.metrics.pageviews,
				),
			).toEqual(c.dayCounts);
			expect(sum(day.points, "pageviews")).toBe(whole.metrics.pageviews);
			expect(sum(day.points, "sessions")).toBe(whole.metrics.sessions);

			const hour = ok(
				await series(site, { ...range, metrics, interval: "hour" }),
			);
			expect(hour.points).toHaveLength(c.hours);
			expect(sum(hour.points, "pageviews")).toBe(whole.metrics.pageviews);
			expect(sum(hour.points, "sessions")).toBe(whole.metrics.sessions);
			const counts = hour.points.map(
				(p: { metrics: { pageviews: number } }) => p.metrics.pageviews,
			);
			for (const [index, count] of counts.entries()) {
				expect(count, `hour ${index}`).toBe(c.hourCounts[index] ?? 0);
			}
			// The buckets cover the range with no gap and no overlap.
			expect(hour.points[0].start).toBe(c.firstStart);
			expect(hour.points[0].start).toBe(hour.range.from);
			for (let i = 1; i < hour.points.length; i++) {
				expect(hour.points[i].start, `bucket ${i}`).toBe(
					hour.points[i - 1].end,
				);
			}
			const last = hour.points[hour.points.length - 1];
			expect(last.start).toBe(c.lastStart);
			expect(last.end).toBe(c.lastEnd);
			expect(last.end).toBe(hour.range.to);
			for (let i = 1; i < day.points.length; i++) {
				expect(day.points[i].start).toBe(day.points[i - 1].end);
			}
			expect(day.points[0].start).toBe(day.range.from);
			expect(day.points[day.points.length - 1].end).toBe(day.range.to);
		});
	}
});

describe("the store holds the limits itself", () => {
	// A caller that is not a route (a test, a script, a later feature) gets the
	// same limits, so the store never runs a series over a century by the hour.
	const base = {
		timeZone: "UTC",
		metrics: ["pageviews"] as ("pageviews" | "sessions")[],
		filters: [],
	};
	it("refuses an hourly series over more days than the limit, and a range over the longest", async () => {
		await expect(
			store.timeSeries({
				...base,
				siteId: a.id,
				range: { startDate: "2000-01-01", endDate: "2100-01-01" },
				interval: "hour",
			}),
		).rejects.toThrow();
		await expect(
			store.timeSeries({
				...base,
				siteId: a.id,
				range: { startDate: "2026-01-01", endDate: "2026-02-15" },
				interval: "hour",
			}),
		).rejects.toThrow();
		await expect(
			store.timeSeries({
				...base,
				siteId: a.id,
				range: { startDate: "2000-01-01", endDate: "2100-01-01" },
				interval: "day",
			}),
		).rejects.toThrow();
		await expect(
			store.breakdown({
				...base,
				siteId: a.id,
				range: { startDate: "2000-01-01", endDate: "2100-01-01" },
				dimension: "page_path",
				propertyKey: null,
				sortBy: "pageviews",
				direction: "desc",
				limit: 10,
				offset: 0,
			}),
		).rejects.toThrow();
		// At the limit it runs.
		const ok = await store.timeSeries({
			...base,
			siteId: a.id,
			range: { startDate: "2026-10-01", endDate: "2026-11-01" },
			interval: "hour",
		});
		expect(ok.points).toHaveLength(31 * 24);
	});

	it("throws on a metric it does not know and never answers no points", async () => {
		await expect(
			store.timeSeries({
				...base,
				siteId: a.id,
				range: { startDate: "2026-10-24", endDate: "2026-10-26" },
				interval: "day",
				// biome-ignore lint/suspicious/noExplicitAny: a caller that broke the types
				metrics: ["nope" as any],
			}),
		).rejects.toThrow();
		await expect(
			store.timeSeries({
				...base,
				siteId: a.id,
				range: { startDate: "2026-10-24", endDate: "2026-10-26" },
				interval: "day",
				metrics: [],
			}),
		).rejects.toThrow();
	});
});

describe("the limit is for the whole request", () => {
	// Statement timeout is per statement. A request that runs several
	// statements, each short, must still be stopped when the request as a
	// whole has taken too long. Every statement here waits 300 ms before it
	// reaches the database, so no statement is slow and the transaction is.
	//
	// The test counts the statements the database answered, not the time the
	// request took (#173). A busy machine makes every step late, so a bound on
	// the time failed there while the limit worked. A busy machine fits fewer
	// statements into the limit, never more, so the count holds on any machine.
	async function slowedRequest(queryTimeoutMs: number) {
		const queryPool = createQueryPool(
			scratch().pool.options.connectionString ?? "",
		);
		let answered = 0;
		const connect = queryPool.connect.bind(queryPool);
		// biome-ignore lint/suspicious/noExplicitAny: a test wraps the driver
		(queryPool as any).connect = async (...args: any[]) => {
			// biome-ignore lint/suspicious/noExplicitAny: a test wraps the driver
			const client: any = await (connect as any)(...args);
			if (client.slowed !== true) {
				client.slowed = true;
				const query = client.query.bind(client);
				// biome-ignore lint/suspicious/noExplicitAny: a test wraps the driver
				client.query = (...q: any[]) =>
					new Promise((r) => setTimeout(r, 300))
						.then(() => query(...q))
						.then((result: unknown) => {
							answered += 1;
							return result;
						});
			}
			return client;
		};
		const slow = new PgEventStore(queryPool, { queryTimeoutMs });
		const app = createApp(
			testOptions({
				owners: owners(),
				dashboardOrigin: "http://127.0.0.1:9",
				store,
				queryStore: slow,
				sites,
				logger,
				now: () => clock,
			}),
		);
		const served = await serveApp(app, logger);
		try {
			const res = await get(served.port, `/v1/sites/${a.id}/query/timeseries`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					range: { from: "2026-10-24", to: "2026-10-26" },
					metrics: ["sessions"],
					compare: true,
				}),
			});
			return { res, answered };
		} finally {
			await served.close();
			await queryPool.end();
		}
	}

	it("stops a request whose statements are each quick and together too long", async () => {
		// The same request with room to finish, to count what it needs in full.
		const whole = await slowedRequest(60_000);
		expect(whole.res.status, whole.res.body.toString()).toBe(200);
		const stopped = await slowedRequest(1_200);
		expect(stopped.res.status, stopped.res.body.toString()).toBe(504);
		expect(JSON.parse(stopped.res.body.toString()).error.code).toBe(
			"query_timeout",
		);
		// Stopped near the limit, not after every statement had run.
		expect(stopped.answered).toBeLessThan(whole.answered);
	});
});

/** When the pool-busy test gives one held connection back (#218). */
const FREE_ONE_MS = 15_000;
/** The most a refusal for a busy pool may take in real time (#218). */
const BUSY_BOUND_MS = 3_000;

describe("query traffic and ingest", () => {
	// The query routes have a pool of their own. When every connection of it is
	// busy, a query waits a short time and then answers 503 busy. Ingest, the
	// site routes and /health use the other pool and never notice.
	it("a full query pool leaves ingest, sites and health alone and refuses a query with busy", async () => {
		const mainPool = scratch().pool;
		const queryPool = createQueryPool(mainPool.options.connectionString ?? "", {
			waitMs: 300,
		});
		const reads = new PgEventStore(queryPool);
		const app = createApp(
			testOptions({
				owners: owners(),
				dashboardOrigin: "http://127.0.0.1:9",
				store,
				queryStore: reads,
				sites,
				logger,
				now: () => clock,
				probes: {
					database: async () => {
						await mainPool.query("select 1");
						return true;
					},
					dashboard: async () => true,
				},
			}),
		);
		const served = await serveApp(app, logger);
		const held = await Promise.all(
			Array.from({ length: QUERY_POOL_SIZE }, () => queryPool.connect()),
		);
		let freeOne: ReturnType<typeof setTimeout> | undefined;
		const marker = `/pool-${Date.now()}`;
		try {
			const text = JSON.stringify({
				site: a.siteKey,
				type: "pageview",
				url: `https://a.test${marker}`,
			});
			const sent = await get(served.port, "/api/event", {
				method: "POST",
				headers: {
					"content-type": "text/plain",
					"user-agent": BROWSER_USER_AGENT,
					"content-length": String(Buffer.byteLength(text)),
				},
				body: text,
			});
			expect(sent.status).toBe(202);
			let stored = 0;
			for (let i = 0; i < 50 && stored === 0; i++) {
				const found = await mainPool.query(
					"select count(*)::int as n from events where site_id = $1 and path = $2",
					[a.id, marker],
				);
				stored = found.rows[0].n;
				if (stored === 0) await new Promise((r) => setTimeout(r, 40));
			}
			expect(stored).toBe(1);
			expect((await get(served.port, "/v1/sites")).status).toBe(200);
			expect((await get(served.port, "/health")).status).toBe(200);
			// One held connection is given back after FREE_ONE_MS, well after
			// the wait of 300 ms and after BUSY_BOUND_MS, so a slow refusal shows
			// as the bound below first. A query still waiting then gets it and
			// answers 200, so a wait that never gives up fails the 503 below,
			// however slow the machine, and inside the limit of 30 s (#218).
			freeOne = setTimeout(() => held.shift()?.release(), FREE_ONE_MS);
			const started = Date.now();
			const extra = await get(served.port, `/v1/sites/${a.id}/query/totals`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					range: { from: "2026-10-24", to: "2026-10-26" },
					metrics: ["sessions"],
				}),
			});
			const took = Date.now() - started;
			const body = JSON.parse(extra.body.toString());
			expect(extra.status, extra.body.toString()).toBe(503);
			expect(errorBodySchema.safeParse(body).success).toBe(true);
			expect(body.error.code).toBe("busy");
			expect(body.error.message).toBe(
				"The server is busy with other queries. Try again in a moment.",
			);
			// It waited for a connection before it gave up, and it gave up soon
			// after. Only a bound in real time sees a refusal made late, after
			// the wait. The refusal took 308 to 312 ms in ten runs alone at a
			// load average of 39 to 45, and BUSY_BOUND_MS is about ten times
			// that (#274, #218).
			expect(took).toBeGreaterThanOrEqual(250);
			expect(took).toBeLessThan(BUSY_BOUND_MS);
			const logged = lines
				.map((line) => JSON.parse(line))
				.filter((e) => e.event === "request" && e.status === 503);
			expect(logged).toHaveLength(1);
			expect(logged[0].error_class).toBe("QueryBusyError");
			expect(JSON.stringify(logged[0])).not.toContain(a.id);
		} finally {
			clearTimeout(freeOne);
			for (const client of held) client.release();
			await served.close();
		}
		// The pool serves again when the connections are free.
		const after = await reads.timeSeries({
			siteId: a.id,
			timeZone: "UTC",
			range: { startDate: "2026-10-24", endDate: "2026-10-27" },
			interval: "all",
			metrics: ["sessions"],
			filters: [],
		});
		expect(after.points[0]?.values.sessions).toBe(6);
		await queryPool.end();
	});

	it("a compare request holds one connection at a time", async () => {
		const queryPool = createQueryPool(
			scratch().pool.options.connectionString ?? "",
			{ waitMs: 300 },
		);
		let inUse = 0;
		let most = 0;
		queryPool.on("acquire", () => {
			inUse += 1;
			most = Math.max(most, inUse);
		});
		queryPool.on("release", () => {
			inUse -= 1;
		});
		const app = createApp(
			testOptions({
				owners: owners(),
				dashboardOrigin: "http://127.0.0.1:9",
				store,
				queryStore: new PgEventStore(queryPool),
				sites,
				logger,
				now: () => clock,
			}),
		);
		const served = await serveApp(app, logger);
		try {
			for (const route of ["totals", "timeseries"]) {
				const res = await get(served.port, `/v1/sites/${a.id}/query/${route}`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						range: { from: "2026-10-24", to: "2026-10-26" },
						metrics: ["sessions"],
						compare: true,
					}),
				});
				expect(res.status, res.body.toString()).toBe(200);
				expect(JSON.parse(res.body.toString()).comparison).not.toBeNull();
			}
			// Both periods were read, and never on two connections at once.
			expect(most).toBe(1);
		} finally {
			await served.close();
			await queryPool.end();
		}
	});
});

describe("the plans", () => {
	// A site with enough rows that the planner has a reason to use an index
	// and to leave the other partitions alone. 40,000 page views of site G
	// across October 2026, with 10,000 sessions, and as many rows of the other
	// sites in the same month so the site is a small share of the table.
	const seenSql: { text: string; values: unknown[] }[] = [];
	let g: Site;
	let spyStore: PgEventStore;
	let spyServed: { port: number; close: () => Promise<void> };

	beforeAll(async () => {
		const pool = scratch().pool;
		await stopAutovacuum(pool, ["events", "sessions"]);
		g = await sites.create({
			slug: "big",
			name: "Big",
			hostnames: ["big.test"],
			timeZone: "Europe/Stockholm",
			baseCurrency: "USD",
			settings: { analytics_mode: "extended" as const },
		});
		const filler = await sites.create({
			slug: "filler",
			name: "Filler",
			hostnames: ["filler.test"],
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: { analytics_mode: "extended" as const },
		});
		for (const [siteId, tag, rows] of [
			[g.id, "g", 40000],
			[filler.id, "o", 160000],
		] as const) {
			await pool.query(
				`insert into events (received_at, type, site_id, name, properties, hostname, path, visitor_id, session_id)
				 select '2026-10-01T00:00:00Z'::timestamptz + (i * (2500000.0 / $3::int)) * interval '1 second',
				        'pageview', $1::uuid, null, '{}'::jsonb, 'big.test', '/' || ($2::text || (i % 50)),
				        decode(lpad(to_hex(i % 5000), 32, '0'), 'hex'), null
				 from generate_series(1, $3::int) as i`,
				[siteId, tag, rows],
			);
		}
		await pool.query(
			`insert into sessions (id, site_id, visitor_id, started_at, last_activity_at, entry_page, exit_page, pageviews, events, duration_seconds, bounce, channel, source, landing_page, rules_version)
			 select gen_random_uuid(), $1::uuid, decode(lpad(to_hex(i), 32, '0'), 'hex'),
			        '2026-10-01T00:00:00Z'::timestamptz + (i * interval '256 seconds'),
			        '2026-10-01T00:00:00Z'::timestamptz + (i * interval '256 seconds'),
			        '/', '/', 1, 1, 0, true,
			        (array['search','direct','social'])[1 + i % 3], 'Google', '/', 1
			 from generate_series(1, 10000) as i`,
			[g.id],
		);
		await pool.query(
			`insert into sessions (id, site_id, visitor_id, started_at, last_activity_at, entry_page, exit_page, pageviews, events, duration_seconds, bounce, channel, source, landing_page, rules_version)
			 select gen_random_uuid(), $1::uuid, decode(lpad(to_hex(i), 32, '0'), 'hex'),
			        '2026-10-01T00:00:00Z'::timestamptz + (i * interval '256 seconds' / 4),
			        '2026-10-01T00:00:00Z'::timestamptz + (i * interval '256 seconds' / 4),
			        '/', '/', 1, 1, 0, true, 'direct', null, '/', 1
			 from generate_series(1, 40000) as i`,
			[filler.id],
		);
		// Vacuumed, as autovacuum leaves a table that is only written to. The
		// indexes of the reports (0011) carry the columns a report counts, and
		// Postgres reads such an index alone only for rows a vacuum has seen.
		// Without it the planner has no reason to prefer them and takes the
		// smallest index that holds the site and the time. The file stops here
		// when a page is left unmarked (#276).
		await vacuumForPlans(pool, ["events", "sessions"]);
		// A pool that writes down what it is asked, so the test can ask the
		// database to explain the statements the routes really send.
		const spy = {
			connect: async () => {
				const client = await pool.connect();
				const original = client.query.bind(client) as (
					...args: unknown[]
				) => unknown;
				// biome-ignore lint/suspicious/noExplicitAny: wraps the driver's overloads
				(client as any).query = (...args: unknown[]) => {
					const first = args[0];
					if (typeof first === "string") {
						seenSql.push({ text: first, values: (args[1] as unknown[]) ?? [] });
					} else if (first && typeof first === "object") {
						const c = first as { text?: string; values?: unknown[] };
						if (c.text) seenSql.push({ text: c.text, values: c.values ?? [] });
					}
					return original(...args);
				};
				return client;
			},
			end: async () => {},
		};
		// biome-ignore lint/suspicious/noExplicitAny: the dialect needs only connect and end
		spyStore = new PgEventStore(spy as any);
		spyServed = await serveApp(
			createApp(
				testOptions({
					owners: owners(),
					dashboardOrigin: "http://127.0.0.1:9",
					store: spyStore,
					sites,
					logger,
					now: () => clock,
				}),
			),
			logger,
		);
	});
	afterAll(async () => {
		await spyServed.close();
	});

	interface PlanNode {
		"Node Type": string;
		"Relation Name"?: string;
		"Index Name"?: string;
		Plans?: PlanNode[];
	}
	const nodes = (plan: PlanNode, out: PlanNode[] = []): PlanNode[] => {
		out.push(plan);
		for (const child of plan.Plans ?? []) nodes(child, out);
		return out;
	};

	async function planOf(
		run: () => Promise<Reply>,
		table: "events" | "sessions",
	) {
		seenSql.length = 0;
		// The helpers post to the module's port. Point it at the app that
		// writes down its statements for the length of the call.
		const main = port;
		port = spyServed.port;
		try {
			ok(await run());
		} finally {
			port = main;
		}
		// Since #249 a report reads the rows of the kinds it asks for, as
		// `(select * from events where kind = 'person') e`.
		const wanted = new RegExp(
			`(?:from|,) ${table} [a-z]\\b|\\bfrom ${table} where kind\\b`,
		);
		// The freshness statements of #73 read the latest event of each kind
		// of source by its origin, through an index of their own. They are not
		// the report, so they are left out.
		const hit = seenSql.filter(
			(s) =>
				wanted.test(s.text) &&
				/received_at|started_at/.test(s.text) &&
				!/\borigin = '/.test(s.text),
		);
		expect(hit.length).toBeGreaterThan(0);
		const found = hit[0] as { text: string; values: unknown[] };
		const explained = await scratch().pool.query(
			`explain (format json) ${found.text}`,
			found.values,
		);
		const root = (explained.rows[0]["QUERY PLAN"] as { Plan: PlanNode }[])[0]
			?.Plan as PlanNode;
		return nodes(root);
	}

	const range = days("2026-10-05", "2026-10-11");

	function expectIndexed(all: PlanNode[], relation: RegExp, index: RegExp) {
		const indexes = all
			.map((n) => n["Index Name"])
			.filter((name): name is string => name !== undefined);
		console.log(`indexes: ${indexes.join(", ")}`);
		// The index that serves the site and the time range is in the plan.
		expect(
			indexes.some((name) => index.test(name)),
			indexes.join(", "),
		).toBe(true);
		const scans = all.filter((n) => n["Relation Name"] !== undefined);
		const kinds = scans.map(
			(n) => `${n["Node Type"]} ${n["Relation Name"]} ${n["Index Name"] ?? ""}`,
		);
		console.log(`plan: ${kinds.join(" | ")}`);
		expect(scans.length).toBeGreaterThan(0);
		for (const n of scans) {
			expect(n["Node Type"], kinds.join(" | ")).not.toBe("Seq Scan");
			expect(n["Relation Name"]).toMatch(relation);
		}
		// Only the month in the range is read. No other partition appears.
		expect(
			scans.some((n) =>
				/events_2026_(03|12)|events_default/.test(n["Relation Name"] ?? ""),
			),
		).toBe(false);
	}

	it("reads the totals by an index of the site and time", async () => {
		const all = await planOf(
			() =>
				totals(g, { ...range, metrics: ["pageviews", "visitors", "events"] }),
			"events",
		);
		expectIndexed(
			all,
			/^events_2026_10$/,
			/^events_2026_10_site_id_received_at_visitor_id_session_id_ty_idx$/,
		);
	});

	it("reads the time series by an index of the site and time", async () => {
		const all = await planOf(
			() => series(g, { ...range, metrics: ["pageviews"] }),
			"events",
		);
		expectIndexed(
			all,
			/^events_2026_10$/,
			/^events_2026_10_site_id_received_at_visitor_id_session_id_ty_idx$/,
		);
	});

	it("reads a breakdown of events by an index of the site and time", async () => {
		const all = await planOf(
			() =>
				breakdown(g, {
					...range,
					dimension: "page_path",
					metrics: ["pageviews"],
				}),
			"events",
		);
		expectIndexed(
			all,
			/^events_2026_10$/,
			/^events_2026_10_site_id_received_at_visitor_id_session_id_ty_idx$/,
		);
	});

	it("counts visitors by channel from the index of the sessions, and reads no other month of events", async () => {
		// The statement of #158 that reads session rows in place of events. Its
		// sessions come from the index by site and start, and the events it
		// checks the cut sessions against come from October alone.
		const all = await planOf(
			() =>
				breakdown(g, { ...range, dimension: "channel", metrics: ["visitors"] }),
			"sessions",
		);
		expectIndexed(
			all,
			/^(sessions|events_2026_10)$/,
			/^sessions_site_started_cover$/,
		);
		const indexes = all.map((n) => n["Index Name"] ?? "");
		// The events with no session, through the index that holds only them.
		expect(
			indexes.some((name) =>
				/^events_2026_10_site_id_received_at_visitor_id_idx$/.test(name),
			),
		).toBe(true);
	});

	it("reads the sessions by the index of the site and start", async () => {
		const all = await planOf(
			() =>
				breakdown(g, {
					...range,
					dimension: "channel",
					metrics: ["sessions", "bounce_rate"],
				}),
			"sessions",
		);
		expectIndexed(all, /^sessions$/, /^sessions_site_started_cover$/);
	});

	it("counts visitors by entry page and by exit page from an index of its own each", async () => {
		// A page is too wide to sit in one index entry with every other
		// dimension (`index-row-size.test.ts`), so each page has a narrow index.
		for (const [dimension, index] of [
			["landing_page", /^sessions_site_landing_page$/],
			["exit_page", /^sessions_site_exit_page$/],
		] as const) {
			const all = await planOf(
				() => breakdown(g, { ...range, dimension, metrics: ["visitors"] }),
				"sessions",
			);
			expectIndexed(all, /^(sessions|events_2026_10)$/, index);
			// Read from the index alone, with no visit to the table.
			expect(
				all.some(
					(n) =>
						n["Relation Name"] === "sessions" &&
						n["Node Type"] === "Index Only Scan" &&
						index.test(n["Index Name"] ?? ""),
				),
				dimension,
			).toBe(true);
		}
	});
});
it("counts distinct event actors and the top property values within the same filters (#59)", async () => {
	const query = {
		...days("2026-10-24", "2026-10-26"),
		dimension: "event_name",
		metrics: ["events"],
		event_details: true,
		limit: 1,
	};
	const page = ok(await breakdown(a, query));
	expect(page.rows).toEqual([
		{
			value: "signup",
			declared: false,
			metrics: { events: 2 },
			details: {
				actors: 2,
				properties: [
					{
						key: "plan",
						count: 2,
						values: [
							{ value: "free", count: 1 },
							{ value: "pro", count: 1 },
						],
					},
				],
			},
		},
	]);
	expect(page.has_more).toBe(true);
	const filtered = ok(
		await breakdown(a, {
			...query,
			filters: [{ dimension: "page_path", operator: "eq", value: "/pricing" }],
		}),
	);
	expect(filtered.rows[0].details).toEqual({
		actors: 1,
		properties: [
			{ key: "plan", count: 1, values: [{ value: "pro", count: 1 }] },
		],
	});
	expect(
		(await breakdown(a, { ...query, dimension: "page_path" })).status,
	).toBe(400);
});
it("unifies two linked signup visits without returning the account or leaking another site (#59)", async () => {
	const pool = scratch().pool;
	try {
		await pool.query(
			`insert into identity_links(session_id,site_id,visitor_id,user_id,linked_at,proof)
 select session_id,site_id,visitor_id,'private-event-owner',received_at,'backend'
 from events where site_id=$1 and name='signup'`,
			[a.id],
		);
		const data = ok(
			await breakdown(a, {
				...days("2026-10-24", "2026-10-26"),
				dimension: "event_name",
				metrics: ["events", "visitors"],
				event_details: true,
				history: "native",
			}),
		);
		expect(data.rows[0]).toMatchObject({
			value: "signup",
			metrics: { events: 2, visitors: 2 },
			details: { actors: 1 },
		});
		expect(JSON.stringify(data)).not.toContain("private-event-owner");
	} finally {
		await pool.query(
			"delete from identity_links where site_id=$1 and user_id='private-event-owner'",
			[a.id],
		);
	}
});
