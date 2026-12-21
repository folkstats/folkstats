import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { runMigrations } from "./db/migrate.js";
import { createEventBuffer, type EventBuffer } from "./event-buffer.js";
import { ingest } from "./ingest.js";
import { RULES, type SourceRules } from "./sources/rules.js";
import { PgEventStore } from "./store/pg-event-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import type { Site } from "./store/site-store.js";
import { captureLogger, get, serveApp, testOptions } from "./test-helpers.js";
import { useScratchDatabase } from "./testing/scratch.js";
import { createVisitorResolver, type VisitorResolver } from "./visitors.js";

/**
 * The source of a session (#43), from the request to the row, on a real
 * database. Each scenario uses a user agent of its own, so it is its own
 * visitor and its own session. The leak scenarios read every column of every
 * table and every log line, and a marker must be in none of them.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../db/migrations");
const logs = captureLogger();
let port = 0;
let close: () => Promise<void> = async () => {};
let buffer: EventBuffer;
let store: PgEventStore;
let sites: PgSiteStore;
let visitors: VisitorResolver;
let site: Site;
let other: Site;

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	sites = new PgSiteStore(scratch().pool);
	const base = {
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: { analytics_mode: "extended" as const },
	};
	site = await sites.create({
		...base,
		slug: "src",
		name: "Src",
		hostnames: ["src.test", "www.src.test"],
	});
	other = await sites.create({
		...base,
		slug: "oth",
		name: "Oth",
		hostnames: ["oth.test"],
	});
	store = new PgEventStore(scratch().pool);
	buffer = createEventBuffer({ store, logger: logs.logger });
	visitors = createVisitorResolver({ store });
	const served = await serveApp(
		createApp(
			testOptions({
				dashboardOrigin: "http://127.0.0.1:9",
				store,
				sink: buffer,
				sites,
				visitors,
				logger: logs.logger,
			}),
		),
		logs.logger,
	);
	port = served.port;
	close = served.close;
});
afterAll(async () => {
	await close();
	await buffer.drain();
});

// Built at runtime, so that no literal looks like a secret.
const marker = (label: string) => `${label}${randomBytes(10).toString("hex")}`;
const agent = () => `Agent/${randomBytes(6).toString("hex")}`;

async function settle() {
	for (let i = 0; i < 50 && buffer.counters().buffered > 0; i++) {
		await buffer.flush();
	}
	expect(buffer.counters().buffered).toBe(0);
}

async function send(
	userAgent: string,
	body: Record<string, unknown>,
	target: Site = site,
) {
	const text = JSON.stringify({ site: target.siteKey, ...body });
	const res = await get(port, "/api/event", {
		method: "POST",
		headers: {
			"content-type": "text/plain",
			"content-length": String(Buffer.byteLength(text)),
			"user-agent": userAgent,
		},
		body: text,
	});
	expect(res.status).toBe(202);
	await settle();
}

const view = (path: string, referrer?: string) => ({
	type: "pageview",
	url: `https://src.test${path}`,
	...(referrer === undefined ? {} : { referrer }),
});

interface Row {
	channel: string | null;
	source: string | null;
	referrer_host: string | null;
	utm_source: string | null;
	utm_medium: string | null;
	utm_campaign: string | null;
	utm_term: string | null;
	utm_content: string | null;
	landing_page: string | null;
	rules_version: number | null;
	entry_page: string | null;
	events: number;
}

/** The sessions of one site that hold a landing page or an entry page. */
async function sessionsOf(target: Site = site): Promise<Row[]> {
	const { rows } = await scratch().pool.query<Row>(
		`select channel, source, referrer_host, utm_source, utm_medium,
			utm_campaign, utm_term, utm_content, landing_page, rules_version,
			entry_page, events
		from sessions where site_id = $1 order by started_at, id`,
		[target.id],
	);
	return rows;
}

/** Every column of every table, as text. */
async function everythingStored(): Promise<string> {
	const { pool } = scratch();
	const tables = await pool.query<{ tablename: string }>(
		"select tablename from pg_tables where schemaname = 'public'",
	);
	const parts: string[] = [];
	for (const { tablename } of tables.rows) {
		if (!/^[a-z0-9_]+$/.test(tablename)) throw new Error("Unexpected name.");
		const rows = await pool.query<{ t: string }>(
			`select t::text as t from "${tablename}" t`,
		);
		parts.push(...rows.rows.map((row) => row.t));
	}
	return parts.join("\n");
}

async function reset() {
	await scratch().pool.query("delete from events");
	await scratch().pool.query("delete from sessions");
	visitors.clearSessionCache();
}

describe("a session is labelled once, from its first event", () => {
	it("labels a first event with a referrer and campaign parameters", async () => {
		await reset();
		await send(agent(), {
			type: "pageview",
			url: "https://src.test/pricing?utm_source=news&utm_medium=email&utm_campaign=spring&utm_term=t&utm_content=c",
			referrer: "https://mail.google.com/mail/u/0/",
		});
		expect(await sessionsOf()).toEqual([
			{
				channel: "email",
				source: "news",
				referrer_host: "mail.google.com",
				utm_source: "news",
				utm_medium: "email",
				utm_campaign: "spring",
				utm_term: "t",
				utm_content: "c",
				landing_page: "/pricing",
				rules_version: RULES.version,
				entry_page: "/pricing",
				events: 1,
			},
		]);
	});

	it("keeps a session that starts as Direct Direct when a later event has a referrer and campaign parameters", async () => {
		await reset();
		const ua = agent();
		await send(ua, view("/one"));
		await send(ua, {
			type: "pageview",
			url: "https://src.test/two?utm_source=x&utm_medium=cpc&utm_campaign=late",
			referrer: "https://www.google.com/",
		});
		const rows = await sessionsOf();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			channel: "direct",
			source: null,
			referrer_host: null,
			utm_source: null,
			utm_medium: null,
			utm_campaign: null,
			landing_page: "/one",
			rules_version: RULES.version,
			events: 2,
		});
	});

	it("keeps the label when the server forgets the session and finds it in the table", async () => {
		await reset();
		const ua = agent();
		await send(ua, view("/one", "https://www.reddit.com/r/x"));
		visitors.clearSessionCache();
		await send(ua, view("/two", "https://chatgpt.com/"));
		const rows = await sessionsOf();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			channel: "social",
			source: "Reddit",
			referrer_host: "www.reddit.com",
			events: 2,
		});
	});

	it("labels a new session on its own first event", async () => {
		await reset();
		const ua = agent();
		await send(ua, view("/one"));
		// Fills the gap with a second visitor's session, then a new session of the
		// first visitor is made by closing the first one in the table.
		await scratch().pool.query(
			"update sessions set last_activity_at = last_activity_at - interval '2 hours', started_at = started_at - interval '2 hours'",
		);
		visitors.clearSessionCache();
		await send(ua, view("/two", "https://claude.ai/"));
		const rows = await sessionsOf();
		expect(rows.map((row) => row.channel)).toEqual(["direct", "ai_assistant"]);
		expect(rows[1]?.source).toBe("Claude");
	});

	it("takes the landing page from the first event that has an address and never fills it later", async () => {
		await reset();
		const ua = agent();
		await send(ua, { type: "event", name: "signup" });
		await send(ua, view("/after"));
		const rows = await sessionsOf();
		expect(rows).toHaveLength(1);
		// The entry page fills in with the first address. The landing page does not.
		expect(rows[0]).toMatchObject({
			channel: "direct",
			landing_page: null,
			entry_page: "/after",
		});
	});

	it("labels the session of one site by that site's own hosts only", async () => {
		await reset();
		const ua = agent();
		// src.test is own for the first site and an ordinary host for the second.
		await send(ua, view("/a", "https://www.src.test/home"));
		await send(
			ua,
			{
				type: "pageview",
				url: "https://oth.test/a",
				referrer: "https://www.src.test/home",
			},
			other,
		);
		expect((await sessionsOf(site))[0]).toMatchObject({ channel: "direct" });
		expect((await sessionsOf(other))[0]).toMatchObject({
			channel: "referral",
			source: "www.src.test",
		});
	});
});

describe("what the label may keep", () => {
	it("stores a referrer on the site's own host as no referral", async () => {
		await reset();
		await send(agent(), view("/a", "https://src.test/pricing"));
		await send(agent(), view("/a", "https://blog.src.test/post"));
		const rows = await sessionsOf();
		expect(rows.map((row) => row.channel)).toEqual(["direct", "direct"]);
		expect(rows.map((row) => row.source)).toEqual([null, null]);
	});

	it("gives a click id Paid, and its value is in no row and no log line", async () => {
		await reset();
		const m = marker("gcl");
		await send(agent(), {
			type: "pageview",
			url: `https://src.test/ad?gclid=${m}&fbclid=${m}&utm_source=g`,
		});
		const rows = await sessionsOf();
		expect(rows[0]).toMatchObject({ channel: "paid", source: "g" });
		const flagged = await scratch().pool.query(
			"select has_click_id from events where path = '/ad'",
		);
		expect(flagged.rows).toEqual([{ has_click_id: true }]);
		const dump = await everythingStored();
		expect(dump).not.toContain(m);
		expect(dump).not.toContain(Buffer.from(m).toString("hex"));
		expect(logs.lines.join("\n")).not.toContain(m);
	});

	it("keeps only the host of a referrer, and its path and query nowhere", async () => {
		await reset();
		const m = marker("ref");
		await send(
			agent(),
			view(
				"/a",
				`https://User:${m}@News.Example.org:8443/${m}/story;${m}?token=${m}&utm_source=${m}#${m}`,
			),
		);
		const rows = await sessionsOf();
		expect(rows[0]).toMatchObject({
			channel: "referral",
			source: "news.example.org",
			referrer_host: "news.example.org",
		});
		const dump = await everythingStored();
		expect(dump).not.toContain(m);
		expect(dump).not.toContain(Buffer.from(m).toString("hex"));
		expect(logs.lines.join("\n")).not.toContain(m);
	});

	it("stores hostile strings as text, byte for byte", async () => {
		await reset();
		const hostile = "<img src=x onerror=alert(1)>'); drop table sessions;--";
		await send(agent(), {
			type: "pageview",
			url: `https://src.test/h?utm_source=${encodeURIComponent(hostile)}&utm_medium=${encodeURIComponent(hostile)}&utm_campaign=${encodeURIComponent(hostile)}&utm_term=${encodeURIComponent(hostile)}&utm_content=${encodeURIComponent(hostile)}`,
		});
		await send(agent(), view("/h2", "https://a'b\"c.example/x"));
		const rows = await sessionsOf();
		expect(rows[0]).toMatchObject({
			channel: "referral",
			source: hostile.slice(0, 100),
			utm_source: hostile.slice(0, 100),
			utm_medium: hostile.slice(0, 100),
			utm_campaign: hostile.slice(0, 100),
			utm_term: hostile.slice(0, 100),
			utm_content: hostile.slice(0, 100),
		});
		expect(rows[1]).toMatchObject({
			channel: "referral",
			source: "a'b\"c.example",
			referrer_host: "a'b\"c.example",
		});
		// The sessions table is intact.
		expect(
			(await scratch().pool.query("select count(*)::int as n from sessions"))
				.rows[0].n,
		).toBe(2);
	});

	it("never lets a host that is too long for the column stop the batch", async () => {
		await reset();
		const long = `${`${"a".repeat(60)}.`.repeat(5)}example.org`;
		expect(long.length).toBeGreaterThan(253);
		await send(agent(), view("/long", `https://${long}/`));
		const rows = await sessionsOf();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ channel: "direct", referrer_host: null });
	});
});

describe("a later rule change does not rewrite history", () => {
	it("keeps the old session as labelled and gives a new session the new version", async () => {
		await reset();
		const changed: SourceRules = {
			...RULES,
			version: RULES.version + 1,
			hosts: {
				...RULES.hosts,
				search: [
					...RULES.hosts.search,
					{ host: "findit.example", source: "FindIt" },
				],
			},
		};
		const resolver = createVisitorResolver({ store });
		const post = async (rules: SourceRules, ua: string, referrer: string) => {
			await ingest(
				new Request("http://localhost/api/event", {
					method: "POST",
					headers: { "content-type": "text/plain", "user-agent": ua },
					body: JSON.stringify({
						site: site.siteKey,
						type: "pageview",
						url: "https://src.test/p",
						referrer,
					}),
				}),
				{ sink: buffer, sites, visitors: resolver, rules },
				"198.51.100.5",
			);
			await settle();
		};
		const first = agent();
		await post(RULES, first, "https://findit.example/q");
		// The rules change. The same session gets another event, and a new
		// visitor starts a new session.
		await post(changed, first, "https://findit.example/q2");
		await post(changed, agent(), "https://findit.example/q");
		const rows = await sessionsOf();
		expect(rows).toHaveLength(2);
		expect(rows[0]).toMatchObject({
			channel: "referral",
			source: "findit.example",
			rules_version: RULES.version,
			events: 2,
		});
		expect(rows[1]).toMatchObject({
			channel: "search",
			source: "FindIt",
			rules_version: RULES.version + 1,
		});
	});
});

describe("the marker Google adds for its AI features in the United Kingdom", () => {
	it("labels a session with the marker and a Google referrer, and a plain Google click is still Search", async () => {
		await reset();
		await send(agent(), {
			type: "pageview",
			url: "https://src.test/ramen?type=tsukemen&googsrc=ai-uk",
			referrer: "https://www.google.co.uk/",
		});
		await send(agent(), view("/ramen", "https://www.google.co.uk/"));
		const rows = await sessionsOf();
		expect(rows).toHaveLength(2);
		expect(rows[0]).toMatchObject({
			channel: "ai_assistant",
			source: "Google",
			referrer_host: "www.google.co.uk",
			rules_version: RULES.version,
		});
		expect(rows[1]).toMatchObject({ channel: "search", source: "Google" });
		const { rows: events } = await scratch().pool.query<{ params: unknown }>(
			"select params from events where site_id = $1 order by received_at, id",
			[site.id],
		);
		expect(events[0]?.params).toEqual({ googsrc: "ai-uk" });
		expect(events[1]?.params).toEqual({});
	});

	it("leaves a copied link with no Google referrer as it was", async () => {
		await reset();
		await send(agent(), {
			type: "pageview",
			url: "https://src.test/ramen?googsrc=ai-uk",
		});
		expect(await sessionsOf()).toMatchObject([
			{ channel: "direct", source: null },
		]);
	});

	it("never stores a value a visitor chose, in any table or log line", async () => {
		await reset();
		const hostile = marker("hostile");
		for (const value of [
			`${hostile}<script>`,
			`${hostile}%00`,
			`${hostile}${"a".repeat(1500)}`,
			hostile,
		]) {
			await send(agent(), {
				type: "pageview",
				url: `https://src.test/ramen?googsrc=${value}`,
				referrer: "https://www.google.com/",
			});
		}
		const rows = await sessionsOf();
		expect(rows).toHaveLength(4);
		for (const row of rows) {
			expect(row).toMatchObject({ channel: "search", source: "Google" });
		}
		expect(await everythingStored()).not.toContain(hostile);
		expect(logs.lines.join("\n")).not.toContain(hostile);
	});
});
