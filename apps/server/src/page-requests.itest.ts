import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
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
	ownerSession,
	requestFromPeer,
	type TestSession,
	testKey,
	testOptions,
} from "./test-helpers.js";
import { useScratchDatabase } from "./testing/scratch.js";
import { createVisitorResolver } from "./visitors.js";

/**
 * Page requests reported by a site's server (#89) on a real database: the
 * rows they leave, the visitor id they share with the script, the rule
 * against counting a page twice, the checks of migration 0028, the freshness
 * of their kind, and the path the issue is for. An agent reads two pages
 * with no script, signs up through the site's API, and the site's backend
 * links its session with the identify of #83, so the page reads and the
 * sign-up are one journey.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../db/migrations");
const logs = captureLogger();
let keys: PgKeyStore;
let app: ReturnType<typeof createApp>;
let buffer: EventBuffer;
let owner: TestSession;
let site: Site;
// The clock of the query routes and of server events. A journey is read at
// five seconds before it, so the journey test moves it on once everything is
// written, instead of waiting.
let ahead = 0;

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	const sites = new PgSiteStore(scratch().pool);
	site = await sites.create({
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: { analytics_mode: "extended" as const },
		slug: "a",
		name: "A",
		hostnames: ["a.test"],
	});
	const store = new PgEventStore(scratch().pool);
	buffer = createEventBuffer({ store, logger: logs.logger });
	const owners = new PgOwnerStore(scratch().pool);
	owner = await ownerSession(owners);
	keys = new PgKeyStore(scratch().pool);
	app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			logger: logs.logger,
			store,
			sink: buffer,
			sites,
			owners,
			keys,
			visitors: createVisitorResolver({ store }),
			// The journey reads the plan to mark its steps.
			planStore: new PgTrackingPlanStore(scratch().pool),
			now: () => new Date(Date.now() + ahead),
		}),
	);
});
afterAll(async () => {
	await buffer.drain();
});
beforeEach(async () => {
	await buffer.settle();
});

async function v1(
	path: string,
	body: unknown,
	headers: Record<string, string> = owner.headers,
) {
	const text = JSON.stringify(body);
	const res = await requestFromPeer(app, "198.51.100.9", path, {
		method: "POST",
		headers: {
			...headers,
			"content-type": "application/json",
			"content-length": String(Buffer.byteLength(text)),
		},
		body: text,
	});
	return { status: res.status, json: (await res.json()) as any };
}

const report = (address: string, agent: string, url: string, on = site) =>
	v1("/v1/page-requests", {
		site: on.siteKey,
		url,
		address,
		user_agent: agent,
	});

async function fromBrowser(
	address: string,
	agent: string,
	url: string,
	on = site,
	automation?: string[],
) {
	const res = await requestFromPeer(app, address, "/api/event", {
		method: "POST",
		headers: { "content-type": "text/plain", "user-agent": agent },
		body: JSON.stringify({
			site: on.siteKey,
			type: "pageview",
			url,
			automation,
		}),
	});
	expect(res.status).toBe(202);
}

async function read(path: string) {
	const res = await requestFromPeer(app, "198.51.100.9", path, {
		method: "GET",
		headers: owner.headers,
	});
	return { status: res.status, json: (await res.json()) as any };
}

/** A site of its own for one test, so no other test's rows move its numbers. */
async function newSite(slug: string) {
	return new PgSiteStore(scratch().pool).create({
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: { analytics_mode: "extended" as const },
		slug,
		name: slug,
		hostnames: [`${slug}.test`],
	});
}

/** What every reading says about one site that runs both (#89). */
async function readings(on: Site) {
	const totals = await v1(`/v1/sites/${on.id}/query/totals`, {
		range: { preset: "7d" },
		metrics: ["visitors", "pageviews", "sessions"],
	});
	const hostnames = await read(`/v1/sites/${on.id}/hostnames`);
	const rows = await scratch().pool.query(
		`select origin, path, received_at, session_id from events
		 where site_id = $1 order by received_at, id`,
		[on.id],
	);
	return { totals: totals.json, hostnames: hostnames.json, rows: rows.rows };
}

describe("a page request a site's server reports, on Postgres", () => {
	it("shares the visitor and the session of the script, and counts a page once", async () => {
		const address = "203.0.113.21";
		const agent = "Mozilla/5.0 (parity)";
		// The site has reported a page before, for another visitor. Only a site
		// that reports keeps the marks the rule reads.
		await report("203.0.113.20", "Other/1", "https://a.test/other");
		await fromBrowser(address, agent, "https://a.test/");
		const same = await report(address, agent, "https://a.test/");
		expect(same.json).toEqual({
			outcome: "duplicate",
			reason: "duplicate_page_view",
		});
		const next = await report(address, agent, "https://a.test/pricing");
		expect(next.json).toEqual({ outcome: "stored", reason: null });
		await buffer.settle();
		const rows = await scratch().pool.query(
			`select origin, path, encode(visitor_id, 'hex') as visitor, session_id
			 from events where site_id = $1 and path <> '/other'
			 order by received_at, id`,
			[site.id],
		);
		expect(rows.rows.map((r) => [r.origin, r.path])).toEqual([
			["browser", "/"],
			["request", "/pricing"],
		]);
		expect(new Set(rows.rows.map((r) => r.visitor)).size).toBe(1);
		expect(new Set(rows.rows.map((r) => r.session_id)).size).toBe(1);
		const session = await scratch().pool.query(
			"select pageviews from sessions where id = $1",
			[rows.rows[0].session_id],
		);
		expect(session.rows[0].pageviews).toBe(2);
	});

	it("keeps the script's row when the server reports first and the request is stored already, and every reading says the script ran", async () => {
		const dual = await newSite("dual-stored");
		const address = "203.0.113.31";
		const agent = "Mozilla/5.0 (server first)";
		expect(
			(await report(address, agent, "https://dual-stored.test/p", dual)).json,
		).toEqual({ outcome: "stored", reason: null });
		await buffer.settle();
		const reportedAt = (await readings(dual)).rows[0].received_at.getTime();
		await fromBrowser(address, agent, "https://dual-stored.test/p", dual, [
			"headless",
		]);
		await buffer.settle();
		const seen = await readings(dual);
		// One row, the script's, at the time the server received the request.
		expect(seen.rows.map((r) => [r.origin, r.path])).toEqual([
			["browser", "/p"],
		]);
		expect(seen.rows[0].received_at.getTime()).toBe(reportedAt);
		// The page counts once.
		expect(seen.totals.metrics).toEqual({
			visitors: 1,
			pageviews: 1,
			sessions: 1,
		});
		// The freshness of the script, and of the server's reports.
		expect(seen.totals.freshness.kinds.browser.state).toBe("fresh");
		expect(seen.totals.freshness.kinds.request.state).toBe("fresh");
		// The host the script was seen on.
		expect(seen.hostnames.hostnames).toEqual([
			expect.objectContaining({ hostname: "dual-stored.test", state: "fresh" }),
		]);
		// The session says the script ran in it.
		const script = await scratch().pool.query(
			"select count(*)::int as n from events where session_id = $1 and origin = 'browser'",
			[seen.rows[0].session_id],
		);
		expect(script.rows[0].n).toBe(1);
		const flags = await scratch().pool.query(
			"select automation from sessions where id = $1",
			[seen.rows[0].session_id],
		);
		expect(flags.rows[0].automation).toBe(2);
	});

	it("keeps the script's row when both arrive in one write of the buffer", async () => {
		const dual = await newSite("dual-batch");
		const address = "203.0.113.32";
		const agent = "Mozilla/5.0 (one batch)";
		await report(address, agent, "https://dual-batch.test/p", dual);
		await fromBrowser(address, agent, "https://dual-batch.test/p", dual);
		await buffer.settle();
		const seen = await readings(dual);
		expect(seen.rows.map((r) => [r.origin, r.path])).toEqual([
			["browser", "/p"],
		]);
		expect(seen.totals.metrics.pageviews).toBe(1);
		expect(seen.totals.freshness.kinds.browser.state).toBe("fresh");
	});

	it("keeps the script's row when the script sends first, and drops the server's report", async () => {
		const dual = await newSite("dual-browser-first");
		const address = "203.0.113.33";
		const agent = "Mozilla/5.0 (browser first)";
		// The site has reported a page before, for another visitor.
		await report(
			"203.0.113.34",
			"Other/1",
			"https://dual-browser-first.test/o",
			dual,
		);
		await fromBrowser(
			address,
			agent,
			"https://dual-browser-first.test/p",
			dual,
		);
		await buffer.settle();
		const before = new Date();
		const second = await report(
			address,
			agent,
			"https://dual-browser-first.test/p",
			dual,
		);
		expect(second.json).toEqual({
			outcome: "duplicate",
			reason: "duplicate_page_view",
		});
		await buffer.settle();
		const seen = await readings(dual);
		expect(seen.rows.map((r) => [r.origin, r.path])).toEqual([
			["request", "/o"],
			["browser", "/p"],
		]);
		expect(seen.totals.metrics.pageviews).toBe(2);
		// The server reported this page too, so its kind is raised to the
		// report's time though no row of it is stored, and the script is seen.
		const latest = await scratch().pool.query(
			"select at from site_latest_events where site_id = $1 and origin = 'request'",
			[dual.id],
		);
		expect(latest.rows[0].at.getTime()).toBeGreaterThanOrEqual(
			before.getTime(),
		);
		expect(seen.totals.freshness.kinds.request.state).toBe("fresh");
		expect(seen.totals.freshness.kinds.browser.state).toBe("fresh");
		expect(seen.hostnames.hostnames).toEqual([
			expect.objectContaining({
				hostname: "dual-browser-first.test",
				state: "fresh",
			}),
		]);
	});

	it("raises the time of the server's reports for no report a check refused", async () => {
		const quiet = await newSite("refused-reports");
		await new PgSiteStore(scratch().pool).update(quiet.id, {
			settings: { excluded_paths: ["/private/*"] },
		});
		const address = "203.0.113.35";
		const agent = "Mozilla/5.0 (refused)";
		await fromBrowser(address, agent, "https://refused-reports.test/p", quiet);
		const answers = [];
		for (const url of [
			"https://elsewhere.test/p",
			"https://refused-reports.test/private/p",
		]) {
			answers.push((await report(address, agent, url, quiet)).json);
		}
		expect(answers).toEqual([
			{ outcome: "dropped", reason: "hostname_not_allowed" },
			{ outcome: "dropped", reason: "excluded_path" },
		]);
		await buffer.settle();
		const latest = await scratch().pool.query(
			"select origin from site_latest_events where site_id = $1 order by origin",
			[quiet.id],
		);
		expect(latest.rows.map((r) => r.origin)).toEqual(["browser"]);
		const seen = await readings(quiet);
		expect(seen.totals.freshness.kinds.request.state).toBe("never");
	});

	it("writes the script's row when the request it takes the place of was never stored", async () => {
		const dual = await newSite("dual-lost");
		const store = new PgEventStore(scratch().pool);
		const at = new Date();
		const session = {
			id: randomUUID(),
			siteId: dual.id,
			visitorId: Buffer.alloc(16, 7),
			startedAt: at,
			lastActivityAt: at,
			entryPage: "/p",
			exitPage: "/p",
			pageviews: 1,
			events: 1,
			source: null,
		};
		await store.insertBatch([
			{
				siteId: dual.id,
				replacesRequest: true,
				type: "pageview",
				name: null,
				receivedAt: at,
				properties: {},
				hostname: "dual-lost.test",
				path: "/p",
				visitorId: session.visitorId,
				sessionId: session.id,
				session,
			},
		]);
		const seen = await readings(dual);
		expect(seen.rows.map((r) => [r.origin, r.path])).toEqual([
			["browser", "/p"],
		]);
	});

	it("never lowers the stored latest time of a kind when an older event is written after a newer one", async () => {
		const quiet = await newSite("latest-never-lower");
		const store = new PgEventStore(scratch().pool);
		const newer = new Date();
		const older = new Date(newer.getTime() - 3_600_000);
		const event = (at: Date) => ({
			siteId: quiet.id,
			type: "event",
			name: "job_done",
			receivedAt: at,
			properties: {},
			userId: "acct-1",
			idempotencyKey: `job-${at.getTime()}`,
		});
		await store.insertServerEvents([event(newer)], newer);
		await store.insertServerEvents([event(older)], newer);
		const stored = await scratch().pool.query(
			"select origin, at from site_latest_events where site_id = $1",
			[quiet.id],
		);
		expect(stored.rows).toEqual([{ origin: "server", at: newer }]);
	});

	it("raises the stored time of the kind a row is written as, whatever origin the caller passed", async () => {
		const mixed = await newSite("latest-as-written");
		const store = new PgEventStore(scratch().pool);
		const at = new Date();
		// `insertBatch` writes only `request`, and any other origin is stored as
		// a browser event, so its time is a browser time.
		await store.insertBatch([
			{
				siteId: mixed.id,
				origin: "server",
				type: "pageview",
				name: null,
				receivedAt: at,
				properties: {},
				hostname: "latest-as-written.test",
				path: "/p",
			},
		]);
		const stored = await scratch().pool.query(
			"select origin, at from site_latest_events where site_id = $1",
			[mixed.id],
		);
		const rows = await scratch().pool.query(
			"select origin from events where site_id = $1",
			[mixed.id],
		);
		expect(rows.rows).toEqual([{ origin: "browser" }]);
		expect(stored.rows).toEqual([{ origin: "browser", at }]);
	});

	it("holds a page request to a visitor and a session, and a server event to neither, in the table itself", async () => {
		const insert = (origin: string, withVisit: boolean) =>
			scratch().pool.query(
				`insert into events (received_at, site_id, type, origin, visitor_id, session_id)
				 values (now(), $1, 'pageview', $2, $3, $4)`,
				[
					site.id,
					origin,
					withVisit ? Buffer.alloc(16, 1) : null,
					withVisit ? randomUUID() : null,
				],
			);
		await expect(insert("request", false)).rejects.toThrow(
			/events_request_has_visit/,
		);
		await expect(insert("server", true)).rejects.toThrow(
			/events_server_has_no_visit/,
		);
		await expect(insert("crawler", true)).rejects.toThrow(
			/events_origin_check/,
		);
	});

	it("has a freshness kind of its own, and leaves the script's alone", async () => {
		const other = await new PgSiteStore(scratch().pool).create({
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: { analytics_mode: "extended" as const },
			slug: "only-server",
			name: "Only server",
			hostnames: ["only.test"],
		});
		const res = await v1("/v1/page-requests", {
			site: other.siteKey,
			url: "https://only.test/",
			address: "203.0.113.22",
			user_agent: "Mozilla/5.0 (fresh)",
		});
		expect(res.json.outcome).toBe("stored");
		await buffer.settle();
		const totals = await v1(`/v1/sites/${other.id}/query/totals`, {
			range: { preset: "7d" },
			metrics: ["visitors", "pageviews"],
		});
		expect(totals.status).toBe(200);
		expect(totals.json.metrics).toEqual({ visitors: 1, pageviews: 1 });
		expect(totals.json.freshness.state).toBe("fresh");
		expect(totals.json.freshness.kinds.request.state).toBe("fresh");
		expect(totals.json.freshness.kinds.browser.state).toBe("never");
		expect(totals.json.freshness.kinds.server.state).toBe("never");
	});

	it("makes an agent's page reads and its sign-up through the API one journey", async () => {
		const address = "203.0.113.23";
		const agent = "AgentClient/1.0";
		for (const url of ["https://a.test/docs", "https://a.test/pricing"]) {
			expect((await report(address, agent, url)).json.outcome).toBe("stored");
		}
		await buffer.settle();
		// The site's API handles the sign-up and links the request's session.
		const linked = await v1("/v1/identify", {
			site: site.siteKey,
			user_id: "acct-agent-1",
			address,
			user_agent: agent,
		});
		expect(linked.json).toEqual({ outcome: "linked" });
		const signup = await v1("/v1/events", {
			events: [
				{
					site: site.siteKey,
					type: "event",
					name: "signup",
					user_id: "acct-agent-1",
					idempotency_key: "signup-agent-1",
				},
			],
		});
		expect(signup.json.accepted).toBe(1);
		ahead = 6_000;
		const journey = await v1(`/v1/sites/${site.id}/query/journey`, {
			type: "user",
			actor: "acct-agent-1",
			limit: 50,
		});
		expect(journey.status).toBe(200);
		const items = journey.json.items as {
			kind: string;
			name?: string;
			steps?: { path: string }[];
		}[];
		expect(
			items.map((item) =>
				item.kind === "session"
					? (item.steps ?? []).map((step) => step.path)
					: item.name,
			),
		).toEqual([["/docs", "/pricing"], "signup"]);
	});
});

describe("an agent mark from a backend (#250)", () => {
	const signup = (on: Site, user: string) => ({
		site: on.siteKey,
		user_id: user,
		type: "event",
		name: "signup",
		idempotency_key: user,
		kind: "agent",
	});
	const backend = async (on: Site) =>
		(await testKey(keys, { scopes: ["ingest"], siteId: on.id })).headers;
	const identify = (
		on: Site,
		user: string,
		address: string,
		marked = true,
	) => ({
		site: on.siteKey,
		user_id: user,
		address,
		user_agent: "Client/1",
		...(marked ? { kind: "agent" } : {}),
	});

	it("classifies an API-only signup, an agent, a person and a mixed account, retaining earlier visits", async () => {
		const on = await newSite("kinds");
		const key = await backend(on);
		ahead = 0;
		const missing = await v1(
			"/v1/identify",
			identify(on, "api", "203.0.113.250"),
			key,
		);
		expect(missing.json.outcome).toBe("no_session");
		const events = [
			signup(on, "api"),
			signup(on, "agent"),
			signup(on, "mixed"),
		];
		expect((await v1("/v1/events", { events }, key)).json.accepted).toBe(3);
		expect(
			(
				await v1(
					"/v1/events",
					{ events: events.map((event) => ({ ...event, kind: undefined })) },
					key,
				)
			).json.duplicates,
		).toBe(3);
		for (const [n, user, marked] of [
			[1, "agent", true],
			[2, "person", false],
			[3, "mixed", true],
			[4, "mixed", false],
		] as const) {
			const address = `203.0.113.${n}`;
			const body = identify(on, user, address, marked);
			if (marked)
				expect(
					(await report(address, "Client/1", "https://kinds.test/start", on))
						.json.outcome,
				).toBe("stored");
			else
				await fromBrowser(address, "Client/1", "https://kinds.test/start", on);
			expect((await v1("/v1/identify", body, key)).json.outcome).toBe("linked");
			expect(
				(await v1("/v1/identify", identify(on, user, address, false), key)).json
					.outcome,
			).toBe("already_linked");
			await fromBrowser(address, "Client/1", "https://kinds.test/after", on);
		}
		await buffer.settle();
		ahead = 6_000;
		const query = async (route: string, kinds: string[]) => {
			const res = await v1(`/v1/sites/${on.id}/query/${route}`, {
				range: { preset: "7d" },
				filters: kinds.length
					? [{ dimension: "kind", operator: "in", values: kinds }]
					: [],
				...(route === "totals"
					? { metrics: ["events", "sessions", "pageviews", "visitors"] }
					: {}),
			});
			expect(res.status).toBe(200);
			return res.json;
		};
		for (const [kinds, rows, metrics] of [
			[[], ["mixed person 1", "person person 1"], [4, 2, 4, 2]],
			[
				["agent"],
				["agent agent 1", "api agent 0", "mixed agent 1"],
				[7, 2, 4, 2],
			],
			[
				["person", "agent"],
				["agent agent 1", "api agent 0", "mixed person 2", "person person 1"],
				[11, 4, 8, 4],
			],
		] as [string[], string[], number[]][]) {
			const actors = await query("actors", kinds);
			expect(
				actors.rows
					.map((r: { actor: string; kind: string; sessions: number }) =>
						[r.actor, r.kind, r.sessions].join(" "),
					)
					.sort(),
			).toEqual(rows);
			const totals = await query("totals", kinds);
			const [events, sessions, pageviews, visitors] = metrics;
			expect(totals.metrics).toMatchObject({
				events,
				sessions,
				pageviews,
				visitors,
			});
		}
		const journey = await v1(`/v1/sites/${on.id}/query/journey`, {
			type: "user",
			actor: "mixed",
		});
		expect(journey.json.items).toHaveLength(3);
		expect(journey.json.items).toContainEqual(
			expect.objectContaining({ kind: "server_event", name: "signup" }),
		);
	});

	it("only an ingest key on this site may mark a session or event, and only as agent", async () => {
		const on = await newSite("key-wall");
		const key = await backend(on);
		const body = identify(on, "guard", "203.0.113.12");
		const entry = signup(on, "guard");
		for (const headers of [
			owner.headers,
			await backend(site),
			(await testKey(keys, { scopes: ["read", "manage"] })).headers,
		]) {
			expect((await v1("/v1/identify", body, headers)).status).toBe(403);
			expect(
				(await v1("/v1/events", { events: [entry] }, headers)).status,
			).toBe(403);
		}
		for (const kind of ["person", "bot", true]) {
			expect((await v1("/v1/identify", { ...body, kind }, key)).status).toBe(
				400,
			);
			expect(
				(await v1("/v1/events", { events: [{ ...entry, kind }] }, key)).status,
			).toBe(400);
		}
		expect((await v1("/v1/identify", body, key)).json.outcome).toBe(
			"no_session",
		);
		expect(
			(await v1("/v1/events", { events: [entry] }, key)).json.accepted,
		).toBe(1);
	});

	it("can mark a previous link to the same account, never another account's session", async () => {
		const on = await newSite("relink");
		const key = await backend(on);
		for (const [address, user, expected] of [
			["203.0.113.15", "first", "agent"],
			["203.0.113.16", "second", "person"],
		] as const) {
			await fromBrowser(address, "Client/1", `https://relink.test/${user}`, on);
			expect(
				(await v1("/v1/identify", identify(on, "first", address, false), key))
					.json.outcome,
			).toBe("linked");
			expect(
				(await v1("/v1/identify", identify(on, user, address), key)).json
					.outcome,
			).toBe(user === "first" ? "already_linked" : "shared");
			const rows = await scratch().pool.query(
				"select s.kind, e.kind as event from sessions s join events e on e.session_id=s.id where s.site_id=$1 and e.path=$2",
				[on.id, `/${user}`],
			);
			expect(rows.rows).toEqual([{ kind: expected, event: expected }]);
		}
	});
});
