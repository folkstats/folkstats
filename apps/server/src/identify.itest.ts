import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { identifyProof } from "@folkstats/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { runMigrations } from "./db/migrate.js";
import { createEventBuffer, type EventBuffer } from "./event-buffer.js";
import { PgEventStore } from "./store/pg-event-store.js";
import { PgKeyStore } from "./store/pg-key-store.js";
import { PgOwnerStore } from "./store/pg-owner-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import type { Site } from "./store/site-store.js";
import {
	captureLogger,
	ownerSession,
	requestFromPeer,
	type TestSession,
	testEncryptionKey,
	testKey,
	testOptions,
} from "./test-helpers.js";
import { useScratchDatabase } from "./testing/scratch.js";
import { createVisitorResolver } from "./visitors.js";

/**
 * Proven identify (#83) end to end on Postgres 19: page views through
 * `POST /api/event`, the real buffer and resolver, then an identify from the
 * site's backend through `POST /v1/identify` or from the browser through
 * `POST /api/event` with a proof, and the link read back from the table.
 *
 * The browser's address is the socket's peer, chosen by the test (the app is
 * called in process). Planted addresses and user agents are then looked for
 * in every column of every table and in every log line. Every key, secret and
 * proof is made at run time.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../db/migrations");

let a: Site;
let b: Site;
let buffer: EventBuffer;
let app: ReturnType<typeof createApp>;
let keys: PgKeyStore;
let owner: TestSession;
const logs = captureLogger();
/** The identify secrets the route made, by site id. */
const secrets = new Map<string, string>();

// A new address for each visitor, so no two tests share a visitor id.
let next = 10;
const newPeer = () => `203.0.113.${next++}`;
const newAgent = () => `PlantedAgent/${randomBytes(5).toString("hex")}`;

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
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
	});
	b = await sites.create({
		...base,
		slug: "b",
		name: "B",
		hostnames: ["b.test"],
	});
	const store = new PgEventStore(scratch().pool);
	buffer = createEventBuffer({ store, logger: logs.logger });
	keys = new PgKeyStore(scratch().pool);
	const owners = new PgOwnerStore(scratch().pool);
	owner = await ownerSession(owners);
	app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			logger: logs.logger,
			store,
			sink: buffer,
			sites,
			keys,
			owners,
			encryptionKey: testEncryptionKey(),
			visitors: createVisitorResolver({ store }),
		}),
	);
	for (const site of [a, b]) await rotate(site);
});
afterAll(async () => {
	await buffer.drain();
});
beforeEach(async () => {
	// settle, not drain: drain is the shutdown's and stops the regular
	// flushes, which a browser identify waits for (review of #83).
	await buffer.settle();
});

/** Makes or rotates a site's identify secret through the route, as the owner. */
async function rotate(
	site: Site,
	previous: "keep" | "drop" = "keep",
): Promise<{ secret: string; previousValidUntil: string | null }> {
	const res = await requestFromPeer(
		app,
		"127.0.0.1",
		`/v1/sites/${site.id}/identify-secret${previous === "drop" ? "?previous=drop" : ""}`,
		{ method: "POST", headers: owner.headers },
	);
	expect(res.status).toBe(200);
	const body = (await res.json()) as {
		secret: string;
		previous_valid_until: string | null;
	};
	secrets.set(site.id, body.secret);
	return { secret: body.secret, previousValidUntil: body.previous_valid_until };
}

const secretOf = (site: Site) => secrets.get(site.id) as string;

/** Sends one body to the event endpoint as the browser at `peer` with `agent`. */
async function fromBrowser(
	peer: string,
	agent: string,
	body: Record<string, unknown>,
) {
	const res = await requestFromPeer(app, peer, "/api/event", {
		method: "POST",
		headers: { "content-type": "text/plain", "user-agent": agent },
		body: JSON.stringify(body),
	});
	expect(res.status).toBe(202);
	expect((await res.text()).length).toBe(0);
}

const pageview = (
	peer: string,
	agent: string,
	site: Site = a,
	path = "/account",
) =>
	fromBrowser(peer, agent, {
		site: site.siteKey,
		type: "pageview",
		url: `https://${site.hostnames[0]}${path}`,
	});
let probes = 0;

const browserIdentify = (
	peer: string,
	agent: string,
	userId: string,
	proof?: string,
	site: Site = a,
) =>
	fromBrowser(peer, agent, {
		site: site.siteKey,
		type: "identify",
		user_id: userId,
		...(proof === undefined ? {} : { proof }),
	});

async function backendIdentify(
	headers: Record<string, string>,
	body: Record<string, unknown>,
) {
	const res = await requestFromPeer(app, "127.0.0.1", "/v1/identify", {
		method: "POST",
		headers: { "content-type": "application/json", ...headers },
		body: JSON.stringify(body),
	});
	return { status: res.status, text: await res.text() };
}

/** The link of the session the visitor's events are in, or null. */
async function linkOf(
	peer: string,
	agent: string,
	site: Site = a,
): Promise<{ user_id: string; proof: string } | null> {
	// The page view that follows lands in the same session, which the buffer
	// then writes, so its session id is read from the table.
	const path = `/probe/${++probes}`;
	await pageview(peer, agent, site, path);
	await buffer.settle();
	const event = await scratch().pool.query(
		"select session_id from events where site_id = $1 and path = $2",
		[site.id, path],
	);
	expect(event.rows).toHaveLength(1);
	const rows = await scratch().pool.query<{ user_id: string; proof: string }>(
		`select l.user_id, l.proof from events e
		join identity_links l on l.session_id = e.session_id and l.site_id = e.site_id
		where e.site_id = $1 and e.path = $2`,
		[site.id, path],
	);
	return rows.rows[0] ?? null;
}

const linkCount = async () =>
	Number(
		(
			await scratch().pool.query(
				"select count(*)::int as n from identity_links",
			)
		).rows[0].n,
	);

describe("an identify from the site's backend", () => {
	it("with an ingest key links the session found from the address and the user agent, and answers linked", async () => {
		const peer = newPeer();
		const agent = newAgent();
		await pageview(peer, agent);
		const key = await testKey(keys, { scopes: ["ingest"], siteId: a.id });
		const res = await backendIdentify(key.headers, {
			site: a.siteKey,
			user_id: "acct_backend",
			address: peer,
			user_agent: agent,
		});
		expect(res.status).toBe(200);
		expect(JSON.parse(res.text)).toEqual({ outcome: "linked" });
		expect(await linkOf(peer, agent)).toEqual({
			user_id: "acct_backend",
			proof: "backend",
		});
		// Again for the same user is no change.
		const again = await backendIdentify(key.headers, {
			site: a.siteKey,
			user_id: "acct_backend",
			address: peer,
			user_agent: agent,
		});
		expect(JSON.parse(again.text)).toEqual({ outcome: "already_linked" });
	});

	it("answers no_session and links nothing when the browser has sent nothing yet", async () => {
		const key = await testKey(keys, { scopes: ["ingest"] });
		const before = await linkCount();
		const res = await backendIdentify(key.headers, {
			site: a.siteKey,
			user_id: "acct_first_page",
			address: newPeer(),
			user_agent: newAgent(),
		});
		expect(JSON.parse(res.text)).toEqual({ outcome: "no_session" });
		expect(await linkCount()).toBe(before);
	});

	it("is refused for a key without ingest, and for a key restricted to another site, and links nothing", async () => {
		const peer = newPeer();
		const agent = newAgent();
		await pageview(peer, agent);
		const body = {
			site: a.siteKey,
			user_id: "acct_refused",
			address: peer,
			user_agent: agent,
		};
		const read = await testKey(keys, { scopes: ["read", "manage", "revenue"] });
		expect((await backendIdentify(read.headers, body)).status).toBe(403);
		const onB = await testKey(keys, { scopes: ["ingest"], siteId: b.id });
		expect((await backendIdentify(onB.headers, body)).status).toBe(403);
		expect(await linkOf(peer, agent)).toBeNull();
	});
});

// A browser identify waits for the buffer's regular flush for at most
// LINK_WAIT_FOR_WRITE_MS, and is refused when its session is not stored by
// then. Each test settles the buffer after the page view, so the session is
// stored and the test is about the proof, not the time of a flush (#238).
describe("an identify from the browser", () => {
	it("stops future pages and reset, yet a late browser proof restores the session (#113)", async () => {
		const sites = new PgSiteStore(scratch().pool);
		const on = await sites.create({
			slug: "score",
			name: "Score",
			hostnames: ["score.test"],
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: {
				analytics_mode: "extended",
				bots: "stop",
				bot_thresholds: { speed: 20 },
			},
		});
		await rotate(on);
		const peer = newPeer(),
			agent = newAgent();
		const send = (extra: Record<string, unknown> = {}) =>
			fromBrowser(peer, agent, {
				site: on.siteKey,
				type: "pageview",
				url: "https://score.test/p",
				...extra,
			});
		for (let i = 0; i < 20; i++)
			await send(i ? {} : { automation: ["webdriver"] });
		await buffer.settle();
		const stored = async () =>
			(
				await scratch().pool.query(
					"select s.kind,count(*)::int as n,bool_and(e.kind=s.kind) as consistent from sessions s join events e on e.session_id=s.id where s.site_id=$1 group by s.id",
					[on.id],
				)
			).rows;
		expect(await stored()).toEqual([{ kind: "bot", n: 20, consistent: true }]);
		await send();
		await send({ reset: true });
		await buffer.settle();
		expect(await stored()).toEqual([{ kind: "bot", n: 20, consistent: true }]);
		await browserIdentify(
			peer,
			agent,
			"rescued",
			identifyProof(secretOf(on), on.siteKey, "rescued", new Date()),
			on,
		);
		expect(await stored()).toEqual([
			{ kind: "person", n: 20, consistent: true },
		]);
	});
	it("with a proof the backend made links the sender's own open session", async () => {
		const peer = newPeer();
		const agent = newAgent();
		await pageview(peer, agent);
		await buffer.settle();
		const proof = identifyProof(
			secretOf(a),
			a.siteKey,
			"acct_browser",
			new Date(),
		);
		await browserIdentify(peer, agent, "acct_browser", proof);
		expect(await linkOf(peer, agent)).toEqual({
			user_id: "acct_browser",
			proof: "browser_proof",
		});
	});

	it("without a proof links nothing", async () => {
		const peer = newPeer();
		const agent = newAgent();
		await pageview(peer, agent);
		await buffer.settle();
		await browserIdentify(peer, agent, "acct_unsigned");
		expect(await linkOf(peer, agent)).toBeNull();
	});

	it("refuses a forged identify for someone else's id", async () => {
		const peer = newPeer();
		const agent = newAgent();
		await pageview(peer, agent);
		await buffer.settle();
		const seconds = Math.floor(Date.now() / 1000);
		const forged = `v1.${seconds}.${randomBytes(32).toString("base64url")}`;
		await browserIdentify(peer, agent, "acct_victim", forged);
		// Made with a secret the stranger made up.
		const madeUp = `mmis_${randomBytes(32).toString("base64url")}`;
		await browserIdentify(
			peer,
			agent,
			"acct_victim",
			identifyProof(madeUp, a.siteKey, "acct_victim", new Date()),
		);
		expect(await linkOf(peer, agent)).toBeNull();
	});

	it("refuses a proof made for user A when it is sent for user B", async () => {
		const peer = newPeer();
		const agent = newAgent();
		await pageview(peer, agent);
		await buffer.settle();
		const forA = identifyProof(secretOf(a), a.siteKey, "acct_a", new Date());
		await browserIdentify(peer, agent, "acct_b", forA);
		expect(await linkOf(peer, agent)).toBeNull();
	});

	it("refuses a proof made with another site's secret", async () => {
		const peer = newPeer();
		const agent = newAgent();
		await pageview(peer, agent);
		await buffer.settle();
		// Site B's secret over site A's key, and a proof made for site B.
		await browserIdentify(
			peer,
			agent,
			"acct_x",
			identifyProof(secretOf(b), a.siteKey, "acct_x", new Date()),
		);
		await browserIdentify(
			peer,
			agent,
			"acct_x",
			identifyProof(secretOf(b), b.siteKey, "acct_x", new Date()),
		);
		expect(await linkOf(peer, agent)).toBeNull();
	});

	it("takes a proof made with the previous secret for 24 hours after a rotation, and not once they are over", async () => {
		const peer = newPeer();
		const agent = newAgent();
		const old = secretOf(a);
		const rotated = await rotate(a);
		expect(rotated.previousValidUntil).not.toBeNull();
		await pageview(peer, agent);
		await buffer.settle();
		await browserIdentify(
			peer,
			agent,
			"acct_old_secret",
			identifyProof(old, a.siteKey, "acct_old_secret", new Date()),
		);
		expect(await linkOf(peer, agent)).toEqual({
			user_id: "acct_old_secret",
			proof: "browser_proof",
		});
		// The 24 hours are over, as the stored end says.
		await scratch().pool.query(
			"update site_identify_secrets set previous_until = now() - interval '1 second' where site_id = $1",
			[a.id],
		);
		const later = newPeer();
		await pageview(later, agent);
		await buffer.settle();
		await browserIdentify(
			later,
			agent,
			"acct_old_secret",
			identifyProof(old, a.siteKey, "acct_old_secret", new Date()),
		);
		expect(await linkOf(later, agent)).toBeNull();
		// The current secret works.
		await browserIdentify(
			later,
			agent,
			"acct_new_secret",
			identifyProof(secretOf(a), a.siteKey, "acct_new_secret", new Date()),
		);
		expect(await linkOf(later, agent)).toEqual({
			user_id: "acct_new_secret",
			proof: "browser_proof",
		});
		// The dead secret was cleared from the row when it was read.
		const row = await scratch().pool.query(
			"select previous_ciphertext from site_identify_secrets where site_id = $1",
			[a.id],
		);
		expect(row.rows[0]?.previous_ciphertext).toBeNull();
	});

	it("refuses a proof made with the old secret at once after a rotation that drops it (review of #83)", async () => {
		const peer = newPeer();
		const agent = newAgent();
		const old = secretOf(a);
		const rotated = await rotate(a, "drop");
		expect(rotated.previousValidUntil).toBeNull();
		await pageview(peer, agent);
		await buffer.settle();
		await browserIdentify(
			peer,
			agent,
			"acct_leaked",
			identifyProof(old, a.siteKey, "acct_leaked", new Date()),
		);
		expect(await linkOf(peer, agent)).toBeNull();
		await browserIdentify(
			peer,
			agent,
			"acct_new",
			identifyProof(secretOf(a), a.siteKey, "acct_new", new Date()),
		);
		expect(await linkOf(peer, agent)).toEqual({
			user_id: "acct_new",
			proof: "browser_proof",
		});
	});
});

describe("the planted addresses and user agents", () => {
	it("are in no column of any table and no log line, after both paths", async () => {
		const planted = [
			{ peer: newPeer(), agent: newAgent() },
			{ peer: newPeer(), agent: newAgent() },
		];
		const [one, two] = planted as [
			(typeof planted)[number],
			(typeof planted)[number],
		];
		await pageview(one.peer, one.agent);
		const key = await testKey(keys, { scopes: ["ingest"] });
		const res = await backendIdentify(key.headers, {
			site: a.siteKey,
			user_id: "acct_leak_one",
			address: one.peer,
			user_agent: one.agent,
		});
		expect(JSON.parse(res.text)).toEqual({ outcome: "linked" });
		await pageview(two.peer, two.agent);
		await buffer.settle();
		await browserIdentify(
			two.peer,
			two.agent,
			"acct_leak_two",
			identifyProof(secretOf(a), a.siteKey, "acct_leak_two", new Date()),
		);
		// Both identifies linked, so both paths ran to the end.
		expect((await linkOf(one.peer, one.agent))?.user_id).toBe("acct_leak_one");
		expect((await linkOf(two.peer, two.agent))?.user_id).toBe("acct_leak_two");
		await buffer.settle();
		const dump = await dumpDatabase();
		const logged = logs.lines.join("\n");
		const hex = (value: string) => Buffer.from(value, "utf8").toString("hex");
		for (const { peer, agent } of planted) {
			for (const value of [peer, agent]) {
				expect(dump).not.toContain(value);
				expect(dump).not.toContain(hex(value));
				expect(logged).not.toContain(value);
			}
		}
		expect(dump).not.toContain("203.0.113.");
		expect(logged).not.toContain("203.0.113.");
		// The log names the route pattern, and the user id is in no line.
		expect(logged).toContain('"route":"/v1/identify"');
		expect(logged).not.toContain("acct_leak");
	});
});

/** Every column of every table, one row per line, as text. */
async function dumpDatabase(): Promise<string> {
	const { pool } = scratch();
	const tables = await pool.query<{ table_name: string }>(
		"select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1",
	);
	const parts: string[] = [];
	for (const { table_name: name } of tables.rows) {
		if (!/^[a-z0-9_]+$/.test(name)) throw new Error("Unexpected table name.");
		const rows = await pool.query<{ row: string }>(
			`select t::text as row from "${name}" t`,
		);
		parts.push(`-- ${name} (${rows.rows.length} rows)`);
		for (const row of rows.rows) parts.push(row.row);
	}
	return parts.join("\n");
}

it("never trusts an agent claim in a browser page or a proven browser identify (#250)", async () => {
	const address = newPeer();
	const userAgent = newAgent();
	const user = "browser-agent-claim";
	const claim = {
		site: a.siteKey,
		kind: "agent",
		marker: "agent",
		properties: { kind: "agent" },
	};
	await fromBrowser(address, userAgent, {
		...claim,
		type: "pageview",
		url: "https://a.test/claim",
	});
	await buffer.settle();
	await fromBrowser(address, userAgent, {
		...claim,
		type: "identify",
		user_id: user,
		proof: identifyProof(secretOf(a), a.siteKey, user, new Date()),
	});
	const result = await scratch().pool.query(
		"select e.kind, s.kind as session from events e join sessions s on e.session_id=s.id join identity_links l on l.session_id=s.id where l.user_id=$1 and l.site_id=$2",
		[user, a.id],
	);
	expect(result.rows).toEqual([{ kind: "person", session: "person" }]);
});
