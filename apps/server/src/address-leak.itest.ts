import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createExcludedCounter, type ExcludedCounter } from "./address.js";
import { createApp } from "./app.js";
import { type BotCounter, createBotCounter } from "./bots/counter.js";
import { createTrustedProxies } from "./client-address.js";
import { runMigrations } from "./db/migrate.js";
import { createDropCounter, type DropCounter } from "./drops.js";
import { createEventBuffer, type EventBuffer } from "./event-buffer.js";
import { PgBotCountStore } from "./store/pg-bot-count-store.js";
import { PgDropStore } from "./store/pg-drop-store.js";
import { PgEventStore } from "./store/pg-event-store.js";
import { PgOwnerStore } from "./store/pg-owner-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import { PgTrafficCountStore } from "./store/pg-traffic-count-store.js";
import type { Site } from "./store/site-store.js";
import {
	BROWSER_USER_AGENT,
	captureLogger,
	get,
	ownerSession,
	serveApp,
	type TestSession,
	testOptions,
} from "./test-helpers.js";
import { useScratchDatabase } from "./testing/scratch.js";
import {
	createTrafficCounter,
	type TrafficCounter,
} from "./traffic/counter.js";

/**
 * The three leak tests of #32. A marker is planted where a stranger can put
 * one in an address: the query, the fragment, and the path under an excluded
 * pattern. A full ingest cycle runs through the real app, the real buffer and
 * a real database. Then every column of every table is read back as text and
 * every log line is read, and the marker must be in none of them.
 *
 * Each test also checks that the event it sent did what it should (a row, or
 * no row), so a test that finds nothing because nothing arrived cannot pass.
 *
 * Each was seen to fail with the cleaning it covers switched off. The pull
 * request for #32 keeps the excerpts.
 *
 * A fourth (#66) puts the token in the address of a page on a host that is
 * not on the site's list. The event is dropped and counted, and the count
 * holds the reason and nothing of the address.
 *
 * A fifth (#57) sends the tokens from a declared bot, whose event is counted
 * by bot and path in `declared_bot_counts` and never stored as an event, with
 * a token in its user agent too. It was seen to fail with the raw address
 * counted in place of the cleaned path.
 *
 * A seventh (#114) sends requests that the traffic rules mark `internal`, by a
 * client address inside a range (IPv4 and IPv6, forwarded by a trusted
 * proxy), by a user agent token and by a marker, with tokens in the user
 * agent and the page address. The client address is compared in memory and
 * must be in no column and no log line. Only the rule's name is counted.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../db/migrations");
let port = 0;
let close: () => Promise<void> = async () => {};
let buffer: EventBuffer;
let excluded: ExcludedCounter;
let drops: DropCounter;
let bots: BotCounter;
let traffic: TrafficCounter;
// The client addresses a range rule matches, planted by the sixth test. Each
// is random inside its range, so it cannot be in any table by chance, and the
// ranges stored in the site's settings do not hold them. The IPv6 one is
// written in its one spelling, with no group of zeros.
const byte = () => (randomBytes(1)[0] as number) % 250;
const group = () =>
	(0x1000 + (randomBytes(2).readUInt16BE(0) % 0xe000)).toString(16);
const plantedV4 = `198.19.${byte() + 1}.${byte() + 1}`;
const plantedV6 = `2001:db8:5eed:${group()}:${group()}:${group()}:${group()}:${group()}`;
let site: Site;
const logs = captureLogger();

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	const sites = new PgSiteStore(scratch().pool);
	site = await sites.create({
		timeZone: "UTC",
		baseCurrency: "USD",
		slug: "leak",
		name: "Leak",
		hostnames: ["leak.test"],
		settings: {
			analytics_mode: "extended",
			excluded_paths: ["/private/*"],
			allowed_params: ["plan"],
			traffic_rules: [
				{ name: "office", action: "internal", address: "198.18.0.0/15" },
				{
					name: "office-v6",
					action: "internal",
					address: "2001:db8:5eed::/48",
				},
				{ name: "pinger", action: "internal", user_agent: "leak-pinger" },
				{ name: "e2e", action: "internal", marker: "leak-e2e" },
			],
		},
	});
	const store = new PgEventStore(scratch().pool);
	buffer = createEventBuffer({ store, logger: logs.logger });
	excluded = createExcludedCounter(logs.logger);
	drops = createDropCounter({
		store: new PgDropStore(scratch().pool),
		logger: logs.logger,
	});
	bots = createBotCounter({
		store: new PgBotCountStore(scratch().pool),
		logger: logs.logger,
	});
	traffic = createTrafficCounter({
		store: new PgTrafficCountStore(scratch().pool),
		logger: logs.logger,
	});
	const owners = new PgOwnerStore(scratch().pool);
	session = await ownerSession(owners);
	const served = await serveApp(
		createApp(
			testOptions({
				dashboardOrigin: "http://127.0.0.1:9",
				owners,
				store,
				sink: buffer,
				sites,
				logger: logs.logger,
				excluded,
				drops,
				botCounts: bots,
				trafficCounts: traffic,
				// The test's own requests come from loopback, which is trusted
				// so the seventh test can forward an address. A request with no
				// forwarded address is its loopback peer, as before.
				trustedProxies: createTrustedProxies(["127.0.0.1", "::1"]),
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

let session: TestSession;

/**
 * A page request the site's server reports (#89), through `/v1/page-requests`
 * with the owner's session. The answer is read and returned as text.
 */
async function report(body: Record<string, unknown>): Promise<string> {
	const text = JSON.stringify({ site: site.siteKey, ...body });
	const res = await get(port, "/v1/page-requests", {
		method: "POST",
		headers: {
			...session.headers,
			"content-type": "application/json",
			"content-length": String(Buffer.byteLength(text)),
		},
		body: text,
	});
	expect(res.status).toBe(202);
	for (let i = 0; i < 50 && buffer.counters().buffered > 0; i++) {
		await buffer.flush();
	}
	expect(buffer.counters().buffered).toBe(0);
	await drops.flush();
	await bots.flush();
	await traffic.flush();
	return res.body.toString();
}

// Built at runtime, so that no literal looks like a secret.
const marker = (label: string) => `${label}${randomBytes(10).toString("hex")}`;

async function send(
	body: Record<string, unknown>,
	userAgent: string = BROWSER_USER_AGENT,
	headers: Record<string, string> = {},
) {
	const text = JSON.stringify({ site: site.siteKey, ...body });
	const res = await get(port, "/api/event", {
		method: "POST",
		headers: {
			"content-type": "text/plain",
			"user-agent": userAgent,
			"content-length": String(Buffer.byteLength(text)),
			...headers,
		},
		body: text,
	});
	expect(res.status).toBe(202);
	expect(res.body.length).toBe(0);
	for (let i = 0; i < 50 && buffer.counters().buffered > 0; i++) {
		await buffer.flush();
	}
	expect(buffer.counters().buffered).toBe(0);
	await drops.flush();
	await bots.flush();
	await traffic.flush();
}

/** Every column of every row of every table, as text. Partitions are tables too. */
async function everythingStored(): Promise<string> {
	const { pool } = scratch();
	const tables = await pool.query<{ tablename: string }>(
		"select tablename from pg_tables where schemaname = 'public'",
	);
	const parts: string[] = [];
	for (const { tablename } of tables.rows) {
		const quoted = `"${tablename.replaceAll('"', '""')}"`;
		const rows = await pool.query<{ t: string }>(
			`select t::text as t from ${quoted} t`,
		);
		parts.push(...rows.rows.map((row) => row.t));
	}
	return parts.join("\n");
}

const everythingLogged = () => logs.lines.join("\n");

const storedRows = async (path: string) =>
	(
		await scratch().pool.query(
			"select hostname, path, params, has_click_id from events where path = $1",
			[path],
		)
	).rows;

describe("leak test one, a token in the query string", () => {
	it("reaches no column of any table and no log line", async () => {
		const m = marker("qry");
		await send({
			type: "pageview",
			url: `https://leak.test/one?token=${m}&utm_source=news&gclid=${m}&fbclid=${m}&reset=${m}`,
			referrer: `https://ref.test/back?session=${m}&utm_medium=${m}`,
		});
		expect(await everythingStored()).not.toContain(m);
		expect(everythingLogged()).not.toContain(m);
		// The event did arrive, with what is allowed and a click id flag.
		expect(await storedRows("/one")).toEqual([
			{
				hostname: "leak.test",
				path: "/one",
				params: { utm_source: "news" },
				has_click_id: true,
			},
		]);
	});

	it("also holds when the token is in a parameter a site allows only for another site, or in a repeated name", async () => {
		const m = marker("qry");
		await send({
			type: "pageview",
			// `plan` is allowed for this site, and its value is kept as text.
			// `ref` is repeated and only the first one counts.
			url: `https://leak.test/two?plan=pro&ref=first&ref=${m}&other=${m}`,
		});
		expect(await everythingStored()).not.toContain(m);
		expect(everythingLogged()).not.toContain(m);
		const rows = await storedRows("/two");
		expect(rows[0]?.params).toEqual({ plan: "pro", ref: "first" });
	});
});

describe("leak test two, a token in the fragment", () => {
	it("reaches no column of any table and no log line", async () => {
		const m = marker("frag");
		await send({
			type: "pageview",
			url: `https://leak.test/three#${m}`,
			referrer: `https://ref.test/x#${m}`,
		});
		await send({
			type: "pageview",
			url: `https://leak.test/four?utm_source=ok#?utm_source=${m}&gclid=${m}`,
		});
		expect(await everythingStored()).not.toContain(m);
		expect(everythingLogged()).not.toContain(m);
		expect(await storedRows("/three")).toHaveLength(1);
		const four = await storedRows("/four");
		expect(four).toEqual([
			{
				hostname: "leak.test",
				path: "/four",
				params: { utm_source: "ok" },
				has_click_id: false,
			},
		]);
	});
});

describe("leak test three, a token in a path under an excluded pattern", () => {
	it("stores no row, counts the event, and reaches no table and no log line", async () => {
		const m = marker("path");
		const before = excluded.count();
		const addresses = [
			`https://leak.test/private/${m}`,
			`https://leak.test/%70rivate/${m}?utm_source=${m}`,
			`https://leak.test/private;x=${m}/y`,
			`https://leak.test/a/../private/${m}#${m}`,
			`https://leak.test/private%2F${m}`,
			`https://leak.test//private//${m}`,
		];
		const rowsBefore = Number(
			(await scratch().pool.query("select count(*) from events")).rows[0].count,
		);
		for (const url of addresses) await send({ type: "pageview", url });
		await send({ type: "event", name: "signup", url: addresses[0] });
		expect(await everythingStored()).not.toContain(m);
		expect(everythingLogged()).not.toContain(m);
		expect(excluded.count() - before).toBe(addresses.length + 1);
		const rowsAfter = Number(
			(await scratch().pool.query("select count(*) from events")).rows[0].count,
		);
		expect(rowsAfter).toBe(rowsBefore);
		// A path next to the excluded one is stored.
		await send({ type: "pageview", url: "https://leak.test/privately" });
		expect(await storedRows("/privately")).toHaveLength(1);
	});
});

describe("leak test four, a token in the address of a page on another host (#66)", () => {
	it("stores no event, counts the drop by its reason, and reaches no table and no log line", async () => {
		const m = marker("host");
		const counted = async () =>
			Number(
				(
					await scratch().pool.query(
						"select coalesce(sum(count), 0) as n from ingest_drops where site_id = $1 and reason = 'hostname_not_allowed'",
						[site.id],
					)
				).rows[0].n,
			);
		const before = await counted();
		const rowsBefore = Number(
			(await scratch().pool.query("select count(*) from events")).rows[0].count,
		);
		for (const url of [
			`https://${m}.test/page?token=${m}`,
			`https://leak.test.${m}.test/${m}`,
			`https://other.test/${m}#${m}`,
		]) {
			await send({ type: "pageview", url });
		}
		expect(await counted()).toBe(before + 3);
		const rowsAfter = Number(
			(await scratch().pool.query("select count(*) from events")).rows[0].count,
		);
		expect(rowsAfter).toBe(rowsBefore);
		expect(await everythingStored()).not.toContain(m);
		expect(everythingLogged()).not.toContain(m);
	});
});

describe("leak test five, a token from a declared bot (#57)", () => {
	it("counts the cleaned path only, and the token reaches no table and no log line", async () => {
		const m = marker("bot");
		const agent = `Mozilla/5.0 (compatible; GPTBot/1.3; +https://openai.com/gptbot) ${m}`;
		const rowsBefore = Number(
			(await scratch().pool.query("select count(*) from events")).rows[0].count,
		);
		await send(
			{
				type: "pageview",
				url: `https://leak.test/bot-page;p=${m}?token=${m}&utm_source=${m}&gclid=${m}#${m}`,
				referrer: `https://ref.test/back?session=${m}#${m}`,
			},
			agent,
		);
		await send(
			{
				type: "event",
				name: "signup",
				url: `https://leak.test/bot-page?plan=${m}#?token=${m}`,
				properties: { note: "plain" },
			},
			"",
		);
		expect(await everythingStored()).not.toContain(m);
		expect(everythingLogged()).not.toContain(m);
		// The bot was counted, under the cleaned path, and stored no event.
		const counted = await scratch().pool.query(
			"select bot, path, count::int as count from declared_bot_counts where site_id = $1 order by bot",
			[site.id],
		);
		expect(counted.rows).toEqual([
			{ bot: "(empty user agent)", path: "/bot-page", count: 1 },
			{ bot: "GPTBot", path: "/bot-page", count: 1 },
		]);
		const rowsAfter = Number(
			(await scratch().pool.query("select count(*) from events")).rows[0].count,
		);
		expect(rowsAfter).toBe(rowsBefore);
	});
});

describe("leak test six, a token in the address of a page request a site's server reports (#89)", () => {
	it("reaches no column of any table and no log line, and the answer holds neither the address nor the user agent", async () => {
		const m = marker("srv");
		const agent = `Mozilla/5.0 (Leak) ${m}`;
		const address = "203.0.113.171";
		const answers = [
			// The query, with an allowed parameter kept and a click id as a flag.
			await report({
				url: `https://leak.test/reported?plan=pro&token=${m}&utm_source=news&gclid=${m}`,
				referrer: `https://ref.test/back?session=${m}#${m}`,
				address,
				user_agent: agent,
			}),
			// The fragment.
			await report({
				url: `https://leak.test/reported-two#${m}`,
				address,
				user_agent: agent,
			}),
			// A path under an excluded pattern.
			await report({
				url: `https://leak.test/private/${m}?utm_source=${m}`,
				address,
				user_agent: agent,
			}),
		];
		expect(answers.map((a) => JSON.parse(a))).toEqual([
			{ outcome: "stored", reason: null },
			{ outcome: "stored", reason: null },
			{ outcome: "dropped", reason: "excluded_path" },
		]);
		for (const answer of answers) {
			expect(answer).not.toContain(m);
			expect(answer).not.toContain(address);
		}
		expect(await everythingStored()).not.toContain(m);
		expect(everythingLogged()).not.toContain(m);
		expect(await everythingStored()).not.toContain(address);
		expect(everythingLogged()).not.toContain(address);
		expect(await storedRows("/reported")).toEqual([
			{
				hostname: "leak.test",
				path: "/reported",
				params: { plan: "pro", utm_source: "news" },
				has_click_id: true,
			},
		]);
		expect(await storedRows("/reported-two")).toHaveLength(1);
	});
});

describe("leak test seven, requests the traffic rules mark internal (#114)", () => {
	it("counts the rule's name only, and the client address and the tokens reach no table and no log line", async () => {
		const m = marker("rule");
		const rowsBefore = Number(
			(await scratch().pool.query("select count(*) from events")).rows[0].count,
		);
		const page = (label: string) => ({
			type: "pageview",
			url: `https://leak.test/${label};p=${m}?token=${m}&utm_source=${m}#${m}`,
			referrer: `https://ref.test/back?session=${m}`,
		});
		// By the client address, forwarded by the trusted proxy, in each family.
		await send(page("office"), `${BROWSER_USER_AGENT} ${m}`, {
			"x-forwarded-for": `${m}.example, ${plantedV4}`,
		});
		await send(page("office"), BROWSER_USER_AGENT, {
			"x-forwarded-for": plantedV6,
		});
		// By a user agent token, with a token of its own in the user agent, and
		// by a marker, from the loopback peer, which no range holds. The first
		// rule that matches wins, so from a planted address these would count
		// under the address rules.
		await send(page("pinger"), `leak-pinger/1.0 (${m})`);
		await send({ ...page("e2e"), marker: "leak-e2e" });
		// A page request the site's server reports (#89), with the visitor's
		// address and user agent it passes on, matched by the address rule and
		// by the user agent rule. The planted address is the one passed on.
		for (const reported of [
			await report({
				url: `https://leak.test/office-report;p=${m}?token=${m}#${m}`,
				address: plantedV4,
				user_agent: `${BROWSER_USER_AGENT} ${m}`,
			}),
			await report({
				url: `https://leak.test/pinger-report?token=${m}`,
				address: "192.0.2.77",
				user_agent: `leak-pinger/1.0 (${m})`,
			}),
			// The marker of the page's tag, passed on by the backend (recheck).
			await report({
				url: `https://leak.test/e2e-report?token=${m}`,
				address: "192.0.2.78",
				user_agent: BROWSER_USER_AGENT,
				marker: "leak-e2e",
			}),
		]) {
			expect(JSON.parse(reported)).toEqual({
				outcome: "internal",
				reason: null,
			});
			expect(reported).not.toContain(m);
			expect(reported).not.toContain(plantedV4);
		}
		const stored = await everythingStored();
		const logged = everythingLogged();
		for (const planted of [m, plantedV4, plantedV6]) {
			expect(stored).not.toContain(planted);
			expect(logged).not.toContain(planted);
		}
		// Each was counted under its rule's name, and stored no event.
		const counted = await scratch().pool.query(
			// Summed by rule, so a run across midnight UTC, which splits a
			// rule's count into two days, still passes.
			"select rule, sum(count)::int as count from traffic_rule_counts where site_id = $1 group by rule order by rule",
			[site.id],
		);
		// A marker no rule holds, passed on with a report, is in no table, no
		// log line and no answer either. The report is stored as a visit.
		const unheld = await report({
			url: "https://leak.test/unheld-marker",
			address: "192.0.2.79",
			user_agent: BROWSER_USER_AGENT,
			marker: `mk${m}`,
		});
		expect(JSON.parse(unheld).outcome).toBe("stored");
		expect(unheld).not.toContain(m);
		expect(await everythingStored()).not.toContain(`mk${m}`);
		expect(everythingLogged()).not.toContain(`mk${m}`);
		expect(counted.rows).toEqual([
			{ rule: "e2e", count: 2 },
			{ rule: "office", count: 2 },
			{ rule: "office-v6", count: 1 },
			{ rule: "pinger", count: 2 },
		]);
		const rowsAfter = Number(
			(await scratch().pool.query("select count(*) from events")).rows[0].count,
		);
		// Only the report with a marker no rule holds was stored.
		expect(rowsAfter).toBe(rowsBefore + 1);
	});
});
