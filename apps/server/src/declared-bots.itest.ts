import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { createBotCounter } from "./bots/counter.js";
import { EMPTY_USER_AGENT } from "./bots/rules.js";
import { runMigrations } from "./db/migrate.js";
import { createDropCounter } from "./drops.js";
import { createEventBuffer } from "./event-buffer.js";
import { PgBotCountStore } from "./store/pg-bot-count-store.js";
import { PgDropStore } from "./store/pg-drop-store.js";
import { PgEventStore } from "./store/pg-event-store.js";
import { PgOwnerStore } from "./store/pg-owner-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import { PgTrackingPlanStore } from "./store/pg-tracking-plan-store.js";
import type { Site } from "./store/site-store.js";
import {
	BROWSER_USER_AGENT,
	captureLogger,
	ownerSession,
	requestFromPeer,
	testOptions,
} from "./test-helpers.js";
import { useScratchDatabase } from "./testing/scratch.js";

/**
 * Declared bots on Postgres (#57). Events go through the real app, the real
 * buffer, the real counters and the real tables. A site that receives bot
 * traffic on top of the same people as another site answers every report
 * with the same numbers, even with sessionless crawler events in keep
 * mode (#213). The counts are added by site, day, bot and path, hold the
 * path cap across restarts, and are read back by the route.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../db/migrations");
let people: Site;
let withBots: Site;
let dropping: Site;
let kept: Site;

/** The UTC day of a time, moved by some days. */
const dayOf = (at: Date, days = 0) =>
	new Date(at.getTime() + days * 86_400_000).toISOString().slice(0, 10);
let sentFrom = new Date();
let sentTo = new Date();
const FIREFOX =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:146.0) Gecko/20100101 Firefox/146.0";
const GOOGLEBOT =
	"Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
const GPTBOT =
	"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.3; +https://openai.com/gptbot)";

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	const sites = new PgSiteStore(scratch().pool);
	const make = (slug: string, settings: Partial<Site["settings"]> = {}) =>
		sites.create({
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: { analytics_mode: "extended", ...settings },
			slug,
			name: slug,
			hostnames: [`${slug}.test`],
		});
	people = await make("people");
	withBots = await make("bots");
	dropping = await make("dropping", { declared_bots: "drop" });
	kept = await make("kept", { declared_bots: "keep" });
});

/** One process of the server, with its own buffer and counters. */
function boot() {
	const { logger } = captureLogger();
	const pool = scratch().pool;
	const store = new PgEventStore(pool);
	const dropStore = new PgDropStore(pool);
	const drops = createDropCounter({ store: dropStore, logger });
	const buffer = createEventBuffer({ store, logger, drops });
	const botCountStore = new PgBotCountStore(pool);
	const botCounts = createBotCounter({ store: botCountStore, logger });
	const owners = new PgOwnerStore(pool);
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			logger,
			store,
			sink: buffer,
			sites: new PgSiteStore(pool),
			planStore: new PgTrackingPlanStore(pool),
			owners,
			drops,
			dropStore,
			botCounts,
			botCountStore,
		}),
	);
	const send = async (
		site: Site,
		body: Record<string, unknown>,
		userAgent: string,
		peer: string,
	) => {
		const res = await requestFromPeer(app, peer, "/api/event", {
			method: "POST",
			headers: { "content-type": "text/plain", "user-agent": userAgent },
			body: JSON.stringify({ site: site.siteKey, ...body }),
		});
		expect(res.status).toBe(202);
	};
	const settle = async () => {
		await buffer.drain();
		await drops.drain();
		await botCounts.drain();
	};
	return { app, owners, send, settle, botCountStore };
}

const view = (site: Site, path: string) => ({
	type: "pageview",
	url: `https://${site.slug}.test${path}`,
});

describe("declared bots in count mode (#57)", () => {
	let process: ReturnType<typeof boot>;
	let headers: Record<string, string>;

	beforeAll(async () => {
		process = boot();
		headers = (await ownerSession(process.owners)).headers;
		sentFrom = new Date();
		// The same people on all three sites, with the same addresses and agents.
		const traffic: [string, string, string][] = [
			["/", BROWSER_USER_AGENT, "198.51.100.1"],
			["/pricing", BROWSER_USER_AGENT, "198.51.100.1"],
			["/", FIREFOX, "198.51.100.2"],
			["/docs", FIREFOX, "198.51.100.2"],
			["/pricing", FIREFOX, "198.51.100.3"],
		];
		for (const site of [people, withBots, kept]) {
			for (const [path, agent, peer] of traffic) {
				await process.send(site, view(site, path), agent, peer);
			}
			await process.send(
				site,
				{ type: "event", name: "signup", url: `https://${site.slug}.test/` },
				FIREFOX,
				"198.51.100.2",
			);
		}
		// First add counted bots, from the same addresses as its people too.
		for (const path of ["/", "/pricing", "/docs", "/pricing"]) {
			await process.send(
				withBots,
				view(withBots, path),
				GOOGLEBOT,
				"203.0.113.9",
			);
		}
		await process.send(
			withBots,
			view(withBots, "/pricing"),
			GPTBOT,
			"198.51.100.1",
		);
		await process.send(
			withBots,
			{ type: "event", name: "made_up", url: "https://bots.test/docs" },
			GPTBOT,
			"198.51.100.1",
		);
		await process.send(withBots, view(withBots, "/"), "", "198.51.100.2");
		for (const user_agent of [GOOGLEBOT, GPTBOT]) {
			const address = "198.51.100.1";
			await process.send(
				kept,
				view(kept, "/pricing?utm_source=x"),
				user_agent,
				address,
			);
			const response = await requestFromPeer(
				process.app,
				"127.0.0.1",
				"/v1/page-requests",
				{
					method: "POST",
					headers: { ...headers, "content-type": "application/json" },
					body: JSON.stringify({
						site: kept.siteKey,
						url: "https://kept.test/pricing",
						address,
						user_agent,
					}),
				},
			);
			expect(await response.json()).toEqual({
				outcome: "stored",
				reason: null,
			});
		}
		await process.send(
			kept,
			{ type: "event", name: "signup", properties: { variant: "a" } },
			GPTBOT,
			"198.51.100.1",
		);
		await process.settle();
		sentTo = new Date();
	});

	afterAll(async () => {
		await scratch().pool.query("delete from declared_bot_counts");
	});

	const query = async (site: Site, path: string, body: unknown) => {
		const res = await requestFromPeer(
			process.app,
			"127.0.0.1",
			`/v1/sites/${site.id}${path}`,
			{
				method: "POST",
				headers: { ...headers, "content-type": "application/json" },
				body: JSON.stringify(body),
			},
		);
		expect(res.status, await res.clone().text()).toBe(200);
		// biome-ignore lint/suspicious/noExplicitAny: an answer read by a test
		const json: any = await res.json();
		// The site's id differs, and so does its freshness block, which names
		// the time of its latest event of any kind.
		delete json.site_id;
		delete json.freshness;
		return json;
	};

	it("answers every report of the site with bots exactly as for the site without", async () => {
		// The events carry the real time, so the range is the UTC days from the
		// one before the first event to the one after the last, which a run
		// across midnight cannot miss.
		const range = { from: dayOf(sentFrom, -1), to: dayOf(sentTo, 1) };
		const metrics = [
			"visitors",
			"sessions",
			"pageviews",
			"events",
			"bounce_rate",
			"avg_session_duration",
			"views_per_session",
		];
		const both = async (path: string, body: unknown) => {
			const control = await query(people, path, body);
			expect(await query(kept, path, body), path).toEqual(control);
			return [control, await query(withBots, path, body)];
		};
		const [a, b] = await both("/query/totals", { range, metrics });
		expect(b).toEqual(a);
		// The people really are there, so the comparison is not of two zeros.
		expect(a.metrics).toMatchObject({ visitors: 3, pageviews: 5, events: 6 });
		const [sa, sb] = await both("/query/timeseries", {
			range,
			metrics: ["visitors", "pageviews", "events"],
		});
		expect(sb).toEqual(sa);
		const breakdowns: [string, string[]][] = [
			["page_path", ["visitors", "pageviews"]],
			["event_name", ["events"]],
			["channel", ["sessions", "bounce_rate"]],
			["landing_page", ["sessions"]],
		];
		for (const [dimension, asked] of breakdowns) {
			const [ba, bb] = await both("/query/breakdown", {
				range,
				metrics: asked,
				dimension,
			});
			expect(bb, dimension).toEqual(ba);
		}
		const rows = await scratch().pool.query(
			"select site_id, count(*)::int as n from events group by site_id",
		);
		const bySite = Object.fromEntries(rows.rows.map((r) => [r.site_id, r.n]));
		expect(bySite[withBots.id]).toBe(6);
		expect(bySite[people.id]).toBe(6);
		const sessions = await scratch().pool.query(
			"select site_id, count(*)::int as n from sessions group by site_id",
		);
		const sessionsBySite = Object.fromEntries(
			sessions.rows.map((r) => [r.site_id, r.n]),
		);
		expect(sessionsBySite[withBots.id]).toBe(sessionsBySite[people.id]);
	});

	it("keeps the rules label and origin, isolated from people on both paths (#213)", async () => {
		const range = { from: dayOf(sentFrom, -1), to: dayOf(sentTo, 1) };
		const filters = [
			{ dimension: "kind", operator: "in", values: ["crawler"] },
		];
		const totals = await query(kept, "/query/totals", {
			range,
			filters,
			metrics: ["visitors", "sessions", "events", "pageviews"],
		});
		expect(totals.metrics).toMatchObject({
			visitors: 0,
			sessions: 0,
			events: 5,
			pageviews: 4,
		});
		const byName = await query(kept, "/query/breakdown", {
			range,
			filters,
			metrics: ["events"],
			dimension: "event_name",
		});
		expect(byName.rows).toHaveLength(1);
		const pool = scratch().pool;
		const { rows } = await pool.query(
			"select declared_bot,origin,visitor_id,session_id,user_id,properties,params,has_click_id from events where site_id=$1 and kind='crawler'",
			[kept.id],
		);
		expect(rows).toHaveLength(5);
		for (const row of rows)
			expect(row).toMatchObject({
				visitor_id: null,
				session_id: null,
				user_id: null,
				properties: {},
				params: {},
				has_click_id: false,
			});
		expect(
			rows.map((r) => [r.declared_bot, r.origin].join("/")).sort(),
		).toEqual([
			"GPTBot/browser",
			"GPTBot/browser",
			"GPTBot/request",
			"Googlebot/browser",
			"Googlebot/request",
		]);
		const get = async (route: string) =>
			await (
				await requestFromPeer(
					process.app,
					"127.0.0.1",
					`/v1/sites/${kept.id}/${route}?from=${range.from}&to=${range.to}`,
					{ headers },
				)
			).json();
		expect(await get("bots")).toMatchObject({
			declared_bots: "keep",
			total: 5,
		});
		expect(await get("traffic-rules")).toMatchObject({
			stored_events: 11,
			stored_browser_events: 9,
			stored_declared_bots: 5,
		});
	});

	it("counts the bots by day, bot and path, and the route reads them", async () => {
		const stored = await scratch().pool.query(
			"select bot, path, count::int as count from declared_bot_counts where site_id = $1 order by bot, path",
			[withBots.id],
		);
		expect(stored.rows).toEqual([
			{ bot: EMPTY_USER_AGENT, path: "/", count: 1 },
			{ bot: "GPTBot", path: "/docs", count: 1 },
			{ bot: "GPTBot", path: "/pricing", count: 1 },
			{ bot: "Googlebot", path: "/", count: 1 },
			{ bot: "Googlebot", path: "/docs", count: 1 },
			{ bot: "Googlebot", path: "/pricing", count: 2 },
		]);
		const none = await scratch().pool.query(
			"select count(*)::int as n from declared_bot_counts where site_id = $1",
			[people.id],
		);
		expect(none.rows[0].n).toBe(0);
		const res = await requestFromPeer(
			process.app,
			"127.0.0.1",
			`/v1/sites/${withBots.id}/bots`,
			{ headers },
		);
		expect(res.status).toBe(200);
		// biome-ignore lint/suspicious/noExplicitAny: an answer read by a test
		const body: any = await res.json();
		expect(body).toMatchObject({ total: 7, declared_bots: "count" });
		expect(body.bots).toEqual([
			{ bot: "Googlebot", group: "search", count: 4 },
			{ bot: "GPTBot", group: "ai", count: 2 },
			{ bot: EMPTY_USER_AGENT, group: "empty", count: 1 },
		]);
		expect(body.paths[0]).toEqual({
			bot: "Googlebot",
			path: "/pricing",
			count: 2,
		});
		expect(body.counter).toMatchObject({ complete: true });
	});

	it("stores no user agent anywhere", async () => {
		const tables = await scratch().pool.query(
			"select table_name, column_name from information_schema.columns where table_schema = 'public' and data_type in ('text', 'jsonb', 'character varying')",
		);
		for (const { table_name, column_name } of tables.rows) {
			const found = await scratch().pool.query(
				`select count(*)::int as n from ${JSON.stringify(table_name)} where ${JSON.stringify(column_name)}::text ilike '%gptbot/1.3%' or ${JSON.stringify(column_name)}::text ilike '%googlebot/2.1%'`,
			);
			expect(found.rows[0].n, `${table_name}.${column_name}`).toBe(0);
		}
	});
});

describe("declared bots in drop mode (#57)", () => {
	it("stores nothing and counts each as declared_bot", async () => {
		const process = boot();
		await process.send(dropping, view(dropping, "/"), GOOGLEBOT, "203.0.113.9");
		await process.send(dropping, view(dropping, "/a"), GPTBOT, "203.0.113.9");
		await process.send(dropping, view(dropping, "/b"), "", "203.0.113.9");
		await process.send(dropping, view(dropping, "/c"), FIREFOX, "198.51.100.7");
		await process.settle();
		const drops = await scratch().pool.query(
			"select reason, count::int as count from ingest_drops where site_id = $1",
			[dropping.id],
		);
		expect(drops.rows).toEqual([{ reason: "declared_bot", count: 3 }]);
		const counts = await scratch().pool.query(
			"select count(*)::int as n from declared_bot_counts where site_id = $1",
			[dropping.id],
		);
		expect(counts.rows[0].n).toBe(0);
		const events = await scratch().pool.query(
			"select path from events where site_id = $1",
			[dropping.id],
		);
		expect(events.rows).toEqual([{ path: "/c" }]);
	});
});

describe("the stored counts of declared bots (#57)", () => {
	const store = () => new PgBotCountStore(scratch().pool);
	const rows = async (siteId: string) =>
		(
			await scratch().pool.query(
				"select bot, path, count::int as count from declared_bot_counts where site_id = $1 order by bot, path nulls last",
				[siteId],
			)
		).rows;
	const row = (
		siteId: string,
		bot: string,
		path: string | null,
		count = 1,
	) => ({
		siteId,
		day: "2026-12-10",
		bot,
		path,
		count,
	});

	it("hold the path cap against what is stored, across writes and restarts, most counted first", async () => {
		await scratch().pool.query("delete from declared_bot_counts");
		const id = withBots.id;
		await store().addBotCounts(
			[row(id, "GPTBot", "/a"), row(id, "GPTBot", "/b")],
			3,
		);
		// As if a new process wrote: it does not know /a and /b are stored.
		await store().addBotCounts(
			[
				row(id, "GPTBot", "/c", 1),
				row(id, "GPTBot", "/d", 5),
				row(id, "GPTBot", "/a", 2),
				row(id, "GPTBot", null, 1),
				row(id, "ClaudeBot", "/e", 1),
			],
			3,
		);
		expect(await rows(id)).toEqual([
			{ bot: "ClaudeBot", path: "/e", count: 1 },
			{ bot: "GPTBot", path: "/a", count: 3 },
			{ bot: "GPTBot", path: "/b", count: 1 },
			{ bot: "GPTBot", path: "/d", count: 5 },
			{ bot: "GPTBot", path: null, count: 2 },
		]);
		// Full now: a new path goes to other, a stored one keeps its row.
		await store().addBotCounts(
			[row(id, "GPTBot", "/z"), row(id, "GPTBot", "/b")],
			3,
		);
		expect(await rows(id)).toEqual([
			{ bot: "ClaudeBot", path: "/e", count: 1 },
			{ bot: "GPTBot", path: "/a", count: 3 },
			{ bot: "GPTBot", path: "/b", count: 2 },
			{ bot: "GPTBot", path: "/d", count: 5 },
			{ bot: "GPTBot", path: null, count: 3 },
		]);
	});

	it("are read by range, by bot and with a limit that says when it cut", async () => {
		await scratch().pool.query("delete from declared_bot_counts");
		const id = withBots.id;
		await store().addBotCounts(
			[
				row(id, "GPTBot", "/a", 4),
				row(id, "GPTBot", "/b", 1),
				row(id, "Googlebot", "/a", 2),
				{ ...row(id, "Googlebot", "/a", 9), day: "2026-11-01" },
			],
			200,
		);
		const read = await store().listBotCounts({
			siteId: id,
			from: "2026-12-01",
			to: "2026-12-10",
			pathLimit: 2,
		});
		expect(read).toEqual({
			bots: [
				{ bot: "GPTBot", count: 5 },
				{ bot: "Googlebot", count: 2 },
			],
			days: [
				{ day: "2026-12-10", bot: "GPTBot", count: 5 },
				{ day: "2026-12-10", bot: "Googlebot", count: 2 },
			],
			paths: [
				{ bot: "GPTBot", path: "/a", count: 4 },
				{ bot: "Googlebot", path: "/a", count: 2 },
			],
			pathsComplete: false,
		});
		const one = await store().listBotCounts({
			siteId: id,
			from: "2026-11-01",
			to: "2026-12-10",
			bot: "Googlebot",
			pathLimit: 10,
		});
		expect(one.bots).toEqual([{ bot: "Googlebot", count: 11 }]);
		expect(one.pathsComplete).toBe(true);
		// Another site reads none of them.
		const other = await store().listBotCounts({
			siteId: people.id,
			from: "2026-11-01",
			to: "2026-12-10",
			pathLimit: 10,
		});
		expect(other.bots).toEqual([]);
	});

	it("skip a site that is gone and go with a site that is deleted", async () => {
		await scratch().pool.query("delete from declared_bot_counts");
		const sites = new PgSiteStore(scratch().pool);
		const doomed = await sites.create({
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: { analytics_mode: "extended" },
			slug: "doomed",
			name: "Doomed",
			hostnames: ["doomed.test"],
		});
		await store().addBotCounts(
			[
				row(doomed.id, "GPTBot", "/"),
				row("00000000-0000-4000-8000-00000000dead", "GPTBot", "/"),
				row(withBots.id, "GPTBot", "/"),
			],
			200,
		);
		expect(await rows(doomed.id)).toHaveLength(1);
		await scratch().pool.query("delete from sites where id = $1", [doomed.id]);
		const left = await scratch().pool.query(
			"select site_id from declared_bot_counts",
		);
		expect(left.rows).toEqual([{ site_id: withBots.id }]);
	});
});
