import { resolve } from "node:path";
import type { TrafficRule } from "@folkstats/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { createBotCounter } from "./bots/counter.js";
import { runMigrations } from "./db/migrate.js";
import { createDropCounter } from "./drops.js";
import { createEventBuffer } from "./event-buffer.js";
import { ACTORS_SETTLE_MS } from "./query/routes.js";
import { PgBotCountStore } from "./store/pg-bot-count-store.js";
import { PgDropStore } from "./store/pg-drop-store.js";
import { PgEventStore } from "./store/pg-event-store.js";
import { PgOwnerStore } from "./store/pg-owner-store.js";
import { PgSiteStore, ruleReadStats } from "./store/pg-site-store.js";
import { PgTrackingPlanStore } from "./store/pg-tracking-plan-store.js";
import { PgTrafficCountStore } from "./store/pg-traffic-count-store.js";
import type { Site } from "./store/site-store.js";
import {
	BROWSER_USER_AGENT,
	captureLogger,
	ownerSession,
	requestFromPeer,
	testOptions,
} from "./test-helpers.js";
import { useScratchDatabase } from "./testing/scratch.js";
import { createTrafficCounter } from "./traffic/counter.js";

/**
 * The traffic rules on Postgres (#114). Events go through the real app, the
 * real buffer, the real counters and the real tables. A site that receives
 * its own internal traffic on top of the same people as another site answers
 * every report with the same numbers, because an event a rule marks
 * `internal` is never written to `events` or `sessions`. The counts are added
 * by site, day and rule, and read back by the route. The rules are stored in
 * the site's settings and read back in their normalised form.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../db/migrations");
let people: Site;
let withInternal: Site;

const dayOf = (at: Date, days = 0) =>
	new Date(at.getTime() + days * 86_400_000).toISOString().slice(0, 10);
let sentFrom = new Date();
let sentTo = new Date();
const FIREFOX =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:146.0) Gecko/20100101 Firefox/146.0";
const PINGER = "molted-pinger/1.0 (+https://example.test/pinger)";

const RULES: TrafficRule[] = [
	{ name: "uptime", action: "internal", user_agent: "molted-pinger" },
	{ name: "office", action: "internal", address: "203.0.113.0/24" },
	{ name: "e2e", action: "internal", marker: "e2e-run" },
];

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	const sites = new PgSiteStore(scratch().pool);
	const make = (slug: string, settings: Partial<Site["settings"]> = {}) =>
		sites.create({
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: { ...settings, analytics_mode: "extended" },
			slug,
			name: slug,
			hostnames: [`${slug}.test`],
		});
	people = await make("people");
	withInternal = await make("internal", { traffic_rules: RULES });
});

function boot() {
	const { logger } = captureLogger();
	const pool = scratch().pool;
	const store = new PgEventStore(pool);
	const dropStore = new PgDropStore(pool);
	const drops = createDropCounter({ store: dropStore, logger });
	const buffer = createEventBuffer({ store, logger, drops });
	const botCountStore = new PgBotCountStore(pool);
	const botCounts = createBotCounter({ store: botCountStore, logger });
	const trafficCountStore = new PgTrafficCountStore(pool);
	const trafficCounts = createTrafficCounter({
		store: trafficCountStore,
		logger,
	});
	const owners = new PgOwnerStore(pool);
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			logger,
			store,
			sink: buffer,
			sites: new PgSiteStore(pool),
			owners,
			drops,
			dropStore,
			botCounts,
			botCountStore,
			trafficCounts,
			trafficCountStore,
			// The journey reads the site's tracking plan.
			planStore: new PgTrackingPlanStore(pool),
			// The events carry the real time, so the reads that cut a range at
			// "now" read the same clock, moved past the few seconds the actors
			// list leaves to settle, so it sees the events just sent.
			now: () => new Date(Date.now() + ACTORS_SETTLE_MS + 1_000),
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
		await trafficCounts.drain();
	};
	return { app, owners, send, settle, trafficCountStore };
}

const view = (
	site: Site,
	path: string,
	more: Record<string, unknown> = {},
) => ({
	type: "pageview",
	url: `https://${site.slug}.test${path}`,
	...more,
});

describe("the traffic rules on Postgres (#114)", () => {
	let process: ReturnType<typeof boot>;
	let headers: Record<string, string>;

	beforeAll(async () => {
		process = boot();
		headers = (await ownerSession(process.owners)).headers;
		sentFrom = new Date();
		// The same people on both sites, with the same addresses and agents.
		const traffic: [string, string, string][] = [
			["/", BROWSER_USER_AGENT, "198.51.100.1"],
			["/pricing", BROWSER_USER_AGENT, "198.51.100.1"],
			["/", FIREFOX, "198.51.100.2"],
			["/docs", FIREFOX, "198.51.100.2"],
			["/pricing", FIREFOX, "198.51.100.3"],
		];
		for (const site of [people, withInternal]) {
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
		// The site's own traffic, on one site only: a monitor, the office, and
		// the end-to-end tests, from the same addresses as its people too.
		for (const path of ["/", "/pricing", "/health"]) {
			await process.send(
				withInternal,
				view(withInternal, path),
				PINGER,
				"198.51.100.1",
			);
		}
		await process.send(
			withInternal,
			view(withInternal, "/admin-preview"),
			BROWSER_USER_AGENT,
			"203.0.113.40",
		);
		await process.send(
			withInternal,
			{
				type: "event",
				name: "signup",
				url: "https://internal.test/",
				marker: "e2e-run",
			},
			FIREFOX,
			"198.51.100.2",
		);
		await process.send(
			withInternal,
			view(withInternal, "/docs", { marker: "e2e-run" }),
			FIREFOX,
			"198.51.100.3",
		);
		await process.settle();
		sentTo = new Date();
	});

	afterAll(async () => {
		await scratch().pool.query("delete from traffic_rule_counts");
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
		delete json.site_id;
		delete json.freshness;
		return json;
	};

	it("answers every report of the site with internal traffic exactly as for the site without", async () => {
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
		const both = async (path: string, body: unknown) => [
			await query(people, path, body),
			await query(withInternal, path, body),
		];
		const [a, b] = await both("/query/totals", { range, metrics });
		expect(b).toEqual(a);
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
		// The other readers of the reports (review): the live count, the
		// summary of every site, the actors list and one actor's journey.
		const get = async (path: string) => {
			const res = await requestFromPeer(process.app, "127.0.0.1", path, {
				headers,
			});
			expect(res.status, await res.clone().text()).toBe(200);
			// biome-ignore lint/suspicious/noExplicitAny: an answer read by a test
			const json: any = await res.json();
			delete json.site_id;
			delete json.freshness;
			// The window of the live count is read at the time of each request.
			delete json.as_of;
			delete json.since;
			delete json.until;
			return json;
		};
		const live = [
			await get(`/v1/sites/${people.id}/query/live`),
			await get(`/v1/sites/${withInternal.id}/query/live`),
		];
		expect(live[1]).toEqual(live[0]);
		expect(live[0].visitors).toBeGreaterThan(0);
		// biome-ignore lint/suspicious/noExplicitAny: an answer read by a test
		const summary: any = await get("/v1/sites/summary");
		// biome-ignore lint/suspicious/noExplicitAny: an answer read by a test
		const entry = (site: Site) => {
			const found = summary.sites.find(
				// biome-ignore lint/suspicious/noExplicitAny: a row read by a test
				(row: any) => row.id === site.id || row.site?.id === site.id,
			);
			expect(found, site.slug).toBeDefined();
			const {
				id: _id,
				slug: _slug,
				name: _name,
				site: _site,
				hostnames: _hostnames,
				hostname: _hostname,
				site_key: _key,
				// The time of the latest event, which the two sites got moments
				// apart. Internal traffic is never stored, so never a fresh event.
				freshness: _freshness,
				...rest
			} = found;
			return rest;
		};
		expect(entry(withInternal)).toEqual(entry(people));
		const [aa, ab] = await both("/query/actors", { range });
		expect(aa.rows.length).toBe(3);
		// biome-ignore lint/suspicious/noExplicitAny: a row read by a test
		const shape = (row: any) => {
			// The ids differ by site, and the times by the moments the two sites
			// got the same events.
			const {
				actor: _actor,
				first_seen: _first,
				last_seen: _last,
				...rest
			} = row;
			return rest;
		};
		expect(ab.rows.map(shape)).toEqual(aa.rows.map(shape));
		const journeyOf = async (site: Site, actor: string) => {
			const answer = await query(site, "/query/journey", {
				type: "visitor",
				actor,
			});
			// The ids differ by site, so a journey is compared without them.
			return JSON.parse(
				JSON.stringify(answer)
					.replace(/[0-9a-f]{32}|[0-9a-f-]{36}/g, "id")
					.replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "time")
					.replace(/"event_id":"\d+"/g, '"event_id":"n"')
					.replaceAll(withInternal.slug, "site")
					.replaceAll(people.slug, "site"),
			);
		};
		for (let i = 0; i < aa.rows.length; i++) {
			expect(
				await journeyOf(withInternal, ab.rows[i].actor),
				`journey ${i}`,
			).toEqual(await journeyOf(people, aa.rows[i].actor));
		}
		const rows = await scratch().pool.query(
			"select site_id, count(*)::int as n from events group by site_id",
		);
		const bySite = Object.fromEntries(rows.rows.map((r) => [r.site_id, r.n]));
		expect(bySite[withInternal.id]).toBe(6);
		expect(bySite[people.id]).toBe(6);
		const sessions = await scratch().pool.query(
			"select site_id, count(*)::int as n from sessions group by site_id",
		);
		const sessionsBySite = Object.fromEntries(
			sessions.rows.map((r) => [r.site_id, r.n]),
		);
		expect(sessionsBySite[withInternal.id]).toBe(sessionsBySite[people.id]);
	});

	it("counts the internal traffic by day and rule, and the route reads it", async () => {
		const stored = await scratch().pool.query(
			// Summed by rule, so a run across UTC midnight, which the counter
			// dates by the real clock, is two rows of one rule and still passes.
			"select rule, sum(count)::int as count from traffic_rule_counts where site_id = $1 group by rule order by rule",
			[withInternal.id],
		);
		expect(stored.rows).toEqual([
			{ rule: "e2e", count: 2 },
			{ rule: "office", count: 1 },
			{ rule: "uptime", count: 3 },
		]);
		const none = await scratch().pool.query(
			"select count(*)::int as n from traffic_rule_counts where site_id = $1",
			[people.id],
		);
		expect(none.rows[0].n).toBe(0);
		const range = `from=${dayOf(sentFrom, -1)}&to=${dayOf(sentTo, 1)}`;
		const res = await requestFromPeer(
			process.app,
			"127.0.0.1",
			`/v1/sites/${withInternal.id}/traffic-rules?${range}`,
			{ headers },
		);
		expect(res.status).toBe(200);
		// biome-ignore lint/suspicious/noExplicitAny: an answer read by a test
		const body: any = await res.json();
		expect(body.total).toBe(6);
		// The six events of the people stored, and the six of the rules, are
		// what each count is measured against.
		expect(body.stored_events).toBe(6);
		expect(body.total_share).toBe(0.5);
		expect(body.rules).toEqual([
			{ ...RULES[0], count: 3, share: 0.25 },
			{ ...RULES[1], count: 1, share: 0.0833 },
			{ ...RULES[2], count: 2, share: 0.1667 },
		]);
		expect(body.retired).toEqual([]);
		expect(body.counter).toMatchObject({ complete: true });
	});
});

describe("the stored rules and counts (#114)", () => {
	it("are read back in their normalised form, and a stored rule the schema refuses is left out", async () => {
		const sites = new PgSiteStore(scratch().pool);
		const site = await sites.create({
			timeZone: "UTC",
			baseCurrency: "USD",
			slug: "stored-rules",
			name: "stored",
			hostnames: ["stored-rules.test"],
			settings: {},
		});
		expect(site.settings.traffic_rules).toEqual([]);
		const rules: TrafficRule[] = [
			{ name: "office", action: "internal", address: "203.0.113.0/24" },
			{ name: "e2e", action: "internal", marker: "e2e-run" },
		];
		rules.push({ name: "job", action: "agent", server_marker: "worker" });
		const updated = await sites.update(site.id, {
			settings: { traffic_rules: rules },
		});
		expect(updated?.settings.traffic_rules).toEqual(rules);
		// A second read of the same stored rules runs no schema (review).
		const parsed = ruleReadStats.parses;
		for (let i = 0; i < 3; i++) {
			expect((await sites.get(site.id))?.settings.traffic_rules).toEqual(rules);
		}
		expect(ruleReadStats.parses).toBe(parsed);
		// A rule written by something else, with an action this version does
		// not know, does not take the other rules with it.
		await scratch().pool.query(
			`update sites set settings = jsonb_set(settings, '{traffic_rules}', settings->'traffic_rules' || '[{"name":"later","action":"future","marker":"x"}]'::jsonb) where id = $1`,
			[site.id],
		);
		expect((await sites.get(site.id))?.settings.traffic_rules).toEqual(rules);
	});

	it("add rows of one key together, skip a site that is gone, and read by range", async () => {
		const store = new PgTrafficCountStore(scratch().pool);
		const sites = new PgSiteStore(scratch().pool);
		const site = await sites.create({
			timeZone: "UTC",
			baseCurrency: "USD",
			slug: "counted",
			name: "counted",
			hostnames: ["counted.test"],
			settings: {},
		});
		const gone = "00000000-0000-4000-8000-00000000dead";
		await store.addTrafficCounts([
			{ siteId: site.id, day: "2026-12-09", rule: "office", count: 2 },
			{ siteId: site.id, day: "2026-12-09", rule: "office", count: 3 },
			{ siteId: site.id, day: "2026-12-10", rule: "e2e", count: 1 },
			{ siteId: gone, day: "2026-12-10", rule: "e2e", count: 9 },
		]);
		await store.addTrafficCounts([
			{ siteId: site.id, day: "2026-12-10", rule: "e2e", count: 1 },
		]);
		expect(
			await store.listTrafficCounts({
				siteId: site.id,
				from: "2026-12-01",
				to: "2026-12-31",
			}),
		).toEqual({
			rules: [
				{ rule: "office", count: 5 },
				{ rule: "e2e", count: 2 },
			],
			days: [
				{ day: "2026-12-09", rule: "office", count: 5 },
				{ day: "2026-12-10", rule: "e2e", count: 2 },
			],
		});
		expect(
			await store.listTrafficCounts({
				siteId: site.id,
				from: "2026-12-10",
				to: "2026-12-10",
			}),
		).toEqual({
			rules: [{ rule: "e2e", count: 2 }],
			days: [{ day: "2026-12-10", rule: "e2e", count: 2 }],
		});
		const strays = await scratch().pool.query(
			"select count(*)::int as n from traffic_rule_counts where site_id = $1",
			[gone],
		);
		expect(strays.rows[0].n).toBe(0);
		// The rows go with the site.
		await scratch().pool.query("delete from sites where id = $1", [site.id]);
		const left = await scratch().pool.query(
			"select count(*)::int as n from traffic_rule_counts where site_id = $1",
			[site.id],
		);
		expect(left.rows[0].n).toBe(0);
	});
});
