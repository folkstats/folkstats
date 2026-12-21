import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { identifyProof } from "@folkstats/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { runMigrations } from "./db/migrate.js";
import { createDropCounter, type DropCounter } from "./drops.js";
import { createEventBuffer, type EventBuffer } from "./event-buffer.js";
import { PgDropStore } from "./store/pg-drop-store.js";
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
import { createTraitRecorder } from "./traits.js";
import { createVisitorResolver } from "./visitors.js";

/**
 * Traits on identify (#178) end to end on Postgres 19. The site's allowlist
 * and email switch through `PATCH /v1/sites/{id}`, an identify from the
 * backend through `POST /v1/identify` and from the browser through
 * `POST /api/event` with a proof, the rows read back from `user_traits`, the
 * drops from `GET /v1/sites/{id}/drops`, and the traits from the journey.
 *
 * Every key, secret and proof is made at run time.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../db/migrations");

let a: Site;
let b: Site;
let buffer: EventBuffer;
let drops: DropCounter;
let app: ReturnType<typeof createApp>;
let keys: PgKeyStore;
let owner: TestSession;
let ingestKey: { headers: Record<string, string> };
const logs = captureLogger();
const secrets = new Map<string, string>();

let next = 10;
const newPeer = () => `198.51.100.${next++}`;
const newAgent = () => `TraitAgent/${randomBytes(5).toString("hex")}`;

/** Markup a visitor could send. It is stored and answered as the same text. */
const MARKUP = `<img src=x onerror="alert(1)"><script>alert('trait')</script>`;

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
	drops = createDropCounter({
		store: new PgDropStore(scratch().pool),
		logger: logs.logger,
	});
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
			drops,
			dropStore: new PgDropStore(scratch().pool),
			encryptionKey: testEncryptionKey(),
			visitors: createVisitorResolver({ store }),
		}),
	);
	for (const site of [a, b]) {
		const res = await requestFromPeer(
			app,
			"127.0.0.1",
			`/v1/sites/${site.id}/identify-secret`,
			{ method: "POST", headers: owner.headers },
		);
		expect(res.status).toBe(200);
		secrets.set(site.id, ((await res.json()) as { secret: string }).secret);
	}
	ingestKey = await testKey(keys, { scopes: ["ingest"] });
});
afterAll(async () => {
	await buffer.drain();
	await drops.drain();
});
beforeEach(async () => {
	await buffer.settle();
	// What the counter holds is written before the counts are cleared, so
	// no test sees another's drops.
	await drops.flush();
	await scratch().pool.query("delete from user_traits");
	await scratch().pool.query("delete from ingest_drops");
	for (const site of [a, b]) {
		await setSettings(site, {
			trait_keys: ["plan", "seats", "trial", "contact"],
			traits_allow_email: false,
		});
	}
});

async function owned(path: string, init: RequestInit = {}) {
	const res = await requestFromPeer(app, "127.0.0.1", path, {
		...init,
		headers: {
			...owner.headers,
			"content-type": "application/json",
			...(init.headers as Record<string, string> | undefined),
		},
	});
	return { status: res.status, text: await res.text() };
}

async function setSettings(site: Site, settings: Record<string, unknown>) {
	const res = await owned(`/v1/sites/${site.id}`, {
		method: "PATCH",
		body: JSON.stringify({ settings }),
	});
	expect(res.status, res.text).toBe(200);
}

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

const pageview = (peer: string, agent: string, site: Site = a) =>
	fromBrowser(peer, agent, {
		site: site.siteKey,
		type: "pageview",
		url: `https://${site.hostnames[0]}/account`,
	});

const proofFor = (site: Site, userId: string) =>
	identifyProof(
		secrets.get(site.id) as string,
		site.siteKey,
		userId,
		new Date(),
	);

async function browserIdentify(
	peer: string,
	agent: string,
	userId: string,
	traits: Record<string, unknown>,
	options: { site?: Site; proof?: string } = {},
) {
	const site = options.site ?? a;
	await fromBrowser(peer, agent, {
		site: site.siteKey,
		type: "identify",
		user_id: userId,
		proof: options.proof ?? proofFor(site, userId),
		traits,
	});
}

async function backendIdentify(
	userId: string,
	traits: Record<string, unknown>,
	options: { site?: Site; peer?: string; agent?: string } = {},
) {
	const site = options.site ?? a;
	const res = await requestFromPeer(app, "127.0.0.1", "/v1/identify", {
		method: "POST",
		headers: { "content-type": "application/json", ...ingestKey.headers },
		body: JSON.stringify({
			site: site.siteKey,
			user_id: userId,
			address: options.peer ?? newPeer(),
			user_agent: options.agent ?? newAgent(),
			traits,
		}),
	});
	expect(res.status).toBe(200);
	return (await res.json()) as {
		outcome: string;
		traits: {
			stored: number;
			dropped: { trait_not_allowed: number; trait_email: number };
		};
	};
}

/** The stored rows of one user on one site, by key. */
async function rows(userId: string, site: Site = a) {
	const result = await scratch().pool.query<{
		key: string;
		value: string;
		source: string;
	}>(
		"select key, value, source from user_traits where site_id = $1 and user_id = $2 order by key",
		[site.id, userId],
	);
	return result.rows;
}

/** The traits of a user's journey, as the route answers them. */
async function journeyTraits(userId: string, site: Site = a) {
	const res = await owned(`/v1/sites/${site.id}/query/journey`, {
		method: "POST",
		body: JSON.stringify({ type: "user", actor: userId }),
	});
	expect(res.status, res.text).toBe(200);
	return {
		text: res.text,
		traits: (
			JSON.parse(res.text) as {
				traits: { key: string; value: string; source: string }[];
			}
		).traits.map(({ key, value, source }) => ({ key, value, source })),
	};
}

describe("a backend identify with traits", () => {
	it("stores the allowlisted ones as text, answers counts, and the journey shows them", async () => {
		const answer = await backendIdentify("acct_backend", {
			plan: "pro",
			seats: 3,
			trial: false,
			contact: "ada@example.com",
			not_listed: "x",
		});
		// No page view came first, so no session was found, and the traits
		// are stored all the same.
		expect(answer).toEqual({
			outcome: "no_session",
			traits: {
				stored: 3,
				dropped: { trait_not_allowed: 1, trait_email: 1 },
			},
		});
		expect(await rows("acct_backend")).toEqual([
			{ key: "plan", value: "pro", source: "backend" },
			{ key: "seats", value: "3", source: "backend" },
			{ key: "trial", value: "false", source: "backend" },
		]);
		expect((await journeyTraits("acct_backend")).traits).toEqual([
			{ key: "plan", value: "pro", source: "backend" },
			{ key: "seats", value: "3", source: "backend" },
			{ key: "trial", value: "false", source: "backend" },
		]);
	});

	it("keeps an email address on a site that allows it", async () => {
		await setSettings(a, { traits_allow_email: true });
		const answer = await backendIdentify("acct_email", {
			contact: "ada@example.com",
		});
		expect(answer.traits.stored).toBe(1);
		expect(await rows("acct_email")).toEqual([
			{ key: "contact", value: "ada@example.com", source: "backend" },
		]);
	});

	it("stores a value that holds markup as the same text, and the journey answers the same text as a JSON string", async () => {
		await backendIdentify("acct_markup", { plan: MARKUP });
		expect(await rows("acct_markup")).toEqual([
			{ key: "plan", value: MARKUP, source: "backend" },
		]);
		const journey = await journeyTraits("acct_markup");
		expect(journey.traits).toEqual([
			{ key: "plan", value: MARKUP, source: "backend" },
		]);
		// The answer is JSON, so the markup is inside a string and nothing
		// else of the answer is built from it.
		expect(journey.text).toContain(JSON.stringify(MARKUP).slice(1, -1));
	});

	it("keeps the latest value of a key", async () => {
		await backendIdentify("acct_latest", { plan: "free" });
		await backendIdentify("acct_latest", { plan: "pro" });
		expect(await rows("acct_latest")).toEqual([
			{ key: "plan", value: "pro", source: "backend" },
		]);
	});
});

describe("the traits a journey shows (review of #178)", () => {
	it("hides the values of a key the site no longer names, and shows them again when it does", async () => {
		await backendIdentify("acct_hidden", { plan: "pro", seats: 3 });
		await setSettings(a, { trait_keys: [] });
		expect((await journeyTraits("acct_hidden")).traits).toEqual([]);
		await setSettings(a, { trait_keys: ["seats"] });
		expect((await journeyTraits("acct_hidden")).traits).toEqual([
			{ key: "seats", value: "3", source: "backend" },
		]);
		// Hidden, not deleted (#221).
		expect(await rows("acct_hidden")).toHaveLength(2);
	});

	it("hides a value that holds an email address once the site no longer allows email", async () => {
		await setSettings(a, { traits_allow_email: true });
		await backendIdentify("acct_hidden_email", {
			contact: "ada@example.com",
			plan: "pro",
		});
		await setSettings(a, { traits_allow_email: false });
		expect((await journeyTraits("acct_hidden_email")).traits).toEqual([
			{ key: "plan", value: "pro", source: "backend" },
		]);
		const journey = await journeyTraits("acct_hidden_email");
		expect(journey.text).not.toContain("ada@example.com");
	});
});

describe("the order of writes (review of #178)", () => {
	it("keeps the later value when a write of the same source comes out of order", async () => {
		const store = new PgEventStore(scratch().pool);
		const t1 = new Date("2026-12-10T10:00:00.000Z");
		const t2 = new Date("2026-12-10T10:00:05.000Z");
		for (const source of ["backend", "browser"] as const) {
			const userId = `acct_order_${source}`;
			await store.writeTraits({
				siteId: a.id,
				userId,
				traits: [{ key: "plan", value: "later" }],
				source,
				at: t2,
			});
			await store.writeTraits({
				siteId: a.id,
				userId,
				traits: [{ key: "plan", value: "earlier" }],
				source,
				at: t1,
			});
			expect(await rows(userId)).toEqual([
				{ key: "plan", value: "later", source },
			]);
		}
		// A backend value still replaces a browser one, whatever its time.
		await store.writeTraits({
			siteId: a.id,
			userId: "acct_order_browser",
			traits: [{ key: "plan", value: "from-backend" }],
			source: "backend",
			at: t1,
		});
		expect(await rows("acct_order_browser")).toEqual([
			{ key: "plan", value: "from-backend", source: "backend" },
		]);
	});
});

// A browser identify waits for the buffer's regular flush for at most
// LINK_WAIT_FOR_WRITE_MS, and is refused when its session is not stored by
// then. Each test settles the buffer after the page view, so the session is
// stored and the test is about the proof and the traits, not the time of a
// flush (#261, as #238 did for the identify tests).
describe("a browser identify with traits", () => {
	it("stores the allowlisted ones as the visitor's when it links the session", async () => {
		const peer = newPeer();
		const agent = newAgent();
		await pageview(peer, agent);
		await buffer.settle();
		await browserIdentify(peer, agent, "acct_browser", {
			plan: "team",
			not_listed: 1,
		});
		expect(await rows("acct_browser")).toEqual([
			{ key: "plan", value: "team", source: "browser" },
		]);
	});

	it("never overwrites a trait the backend sent, and the backend overwrites the browser's", async () => {
		await backendIdentify("acct_both", { plan: "pro" });
		const peer = newPeer();
		const agent = newAgent();
		await pageview(peer, agent);
		await buffer.settle();
		await browserIdentify(peer, agent, "acct_both", {
			plan: "enterprise",
			seats: 999,
		});
		expect(await rows("acct_both")).toEqual([
			{ key: "plan", value: "pro", source: "backend" },
			{ key: "seats", value: "999", source: "browser" },
		]);
		await backendIdentify("acct_both", { seats: 5 });
		expect(await rows("acct_both")).toEqual([
			{ key: "plan", value: "pro", source: "backend" },
			{ key: "seats", value: "5", source: "backend" },
		]);
		// The browser identifies again on its open session, already linked.
		await browserIdentify(peer, agent, "acct_both", { seats: 1 });
		expect((await rows("acct_both"))[1]).toEqual({
			key: "seats",
			value: "5",
			source: "backend",
		});
	});

	it("stores nothing when the proof fails, is made for another user or another site, or is missing", async () => {
		const peer = newPeer();
		const agent = newAgent();
		await pageview(peer, agent);
		await buffer.settle();
		const forged = `v1.${Math.floor(Date.now() / 1000)}.${randomBytes(32).toString("base64url")}`;
		await browserIdentify(
			peer,
			agent,
			"acct_victim",
			{ plan: "x" },
			{
				proof: forged,
			},
		);
		await browserIdentify(
			peer,
			agent,
			"acct_victim",
			{ plan: "x" },
			{
				proof: proofFor(a, "acct_someone_else"),
			},
		);
		await browserIdentify(
			peer,
			agent,
			"acct_victim",
			{ plan: "x" },
			{
				proof: proofFor(b, "acct_victim"),
			},
		);
		await fromBrowser(peer, agent, {
			site: a.siteKey,
			type: "identify",
			user_id: "acct_victim",
			traits: { plan: "x" },
		});
		expect(await rows("acct_victim")).toEqual([]);
		expect(
			(await scratch().pool.query("select count(*)::int as n from user_traits"))
				.rows[0].n,
		).toBe(0);
	});

	it("stores nothing for either user when a session linked to one user identifies with a valid proof for another (review of #178)", async () => {
		const peer = newPeer();
		const agent = newAgent();
		await pageview(peer, agent);
		await buffer.settle();
		await browserIdentify(peer, agent, "acct_first", {});
		await browserIdentify(peer, agent, "acct_second", { plan: "stolen" });
		expect(await rows("acct_first")).toEqual([]);
		expect(await rows("acct_second")).toEqual([]);
	});

	it("stores nothing when it links nothing, with no session to link", async () => {
		// No page view from this browser, so there is no open session.
		await browserIdentify(newPeer(), newAgent(), "acct_no_session", {
			plan: "x",
		});
		expect(await rows("acct_no_session")).toEqual([]);
	});
});

describe("sites are walls", () => {
	it("keeps the traits of one user id on two sites apart, in the rows and in the journeys", async () => {
		await backendIdentify("acct_same", { plan: "pro-on-a" });
		await backendIdentify("acct_same", { plan: "free-on-b" }, { site: b });
		// A site that does not name a key takes none of it, whatever another
		// site takes.
		await setSettings(b, { trait_keys: ["plan"] });
		await backendIdentify("acct_same", { seats: 7 }, { site: b });
		expect(await rows("acct_same", a)).toEqual([
			{ key: "plan", value: "pro-on-a", source: "backend" },
		]);
		expect(await rows("acct_same", b)).toEqual([
			{ key: "plan", value: "free-on-b", source: "backend" },
		]);
		const onA = await journeyTraits("acct_same", a);
		const onB = await journeyTraits("acct_same", b);
		expect(onA.traits).toEqual([
			{ key: "plan", value: "pro-on-a", source: "backend" },
		]);
		expect(onB.traits).toEqual([
			{ key: "plan", value: "free-on-b", source: "backend" },
		]);
		expect(onA.text).not.toContain("free-on-b");
		expect(onB.text).not.toContain("pro-on-a");
	});

	it("never takes a browser trait for one site through another site's proof", async () => {
		const peer = newPeer();
		const agent = newAgent();
		await pageview(peer, agent, b);
		await buffer.settle();
		await browserIdentify(
			peer,
			agent,
			"acct_cross",
			{ plan: "x" },
			{
				site: b,
			},
		);
		expect(await rows("acct_cross", b)).toEqual([
			{ key: "plan", value: "x", source: "browser" },
		]);
		expect(await rows("acct_cross", a)).toEqual([]);
	});

	it("gives a visitor's journey no traits", async () => {
		const res = await owned(`/v1/sites/${a.id}/query/journey`, {
			method: "POST",
			body: JSON.stringify({ type: "visitor", actor: "0".repeat(32) }),
		});
		expect(JSON.parse(res.text).traits).toEqual([]);
	});
});

describe("the drops of traits", () => {
	it("are counted by reason in GET /v1/sites/{id}/drops, for the site the identify named", async () => {
		await backendIdentify("acct_drops", {
			plan: "pro",
			stray_one: 1,
			stray_two: 2,
			contact: "write to ada@example.com",
		});
		const peer = newPeer();
		const agent = newAgent();
		await pageview(peer, agent);
		await buffer.settle();
		await browserIdentify(peer, agent, "acct_drops_browser", {
			contact: "ada@example.com",
			stray: true,
		});
		expect(await drops.flush()).toBe(true);
		const res = await owned(`/v1/sites/${a.id}/drops`);
		expect(res.status, res.text).toBe(200);
		const answer = JSON.parse(res.text) as {
			reasons: { reason: string; count: number }[];
		};
		const counts = Object.fromEntries(
			answer.reasons.map((row) => [row.reason, row.count]),
		);
		expect(counts.trait_not_allowed).toBe(3);
		expect(counts.trait_email).toBe(2);
		const onB = JSON.parse((await owned(`/v1/sites/${b.id}/drops`)).text);
		expect(onB.total).toBe(0);
	});
});

describe("the planted values", () => {
	it("are in no log line", async () => {
		await backendIdentify("acct_logged", { plan: "planted-trait-value-13" });
		expect(logs.lines.join("\n")).not.toContain("planted-trait-value-13");
		expect(logs.lines.join("\n")).not.toContain("acct_logged");
	});
});

describe("explicit trait cleanup (#221)", () => {
	const path = () => `/v1/sites/${a.id}/traits/prune`;
	const confirmed = { method: "POST", body: JSON.stringify({ confirm: true }) };

	it("deletes only disallowed keys and email values for the target site and reports the count once", async () => {
		await setSettings(a, { traits_allow_email: true });
		await backendIdentify("person", {
			plan: "pro",
			contact: "a＠example．com",
			seats: 8,
		});
		await backendIdentify("other", { contact: "allowed", seats: 3 });
		await backendIdentify("person", { seats: 2 }, { site: b });
		await setSettings(a, {
			trait_keys: ["plan", "contact"],
			traits_allow_email: false,
		});
		await setSettings(b, { trait_keys: [] });
		expect(await rows("person")).toHaveLength(3);
		const manage = await testKey(keys, { scopes: ["manage"], siteId: a.id });
		const res = await requestFromPeer(app, "127.0.0.1", path(), {
			...confirmed,
			headers: { "content-type": "application/json", ...manage.headers },
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ removed: 3 });
		expect(await rows("person")).toEqual([
			{ key: "plan", value: "pro", source: "backend" },
		]);
		expect(await rows("other")).toEqual([
			{ key: "contact", value: "allowed", source: "backend" },
		]);
		expect(await rows("person", b)).toEqual([
			{ key: "seats", value: "2", source: "backend" },
		]);
		expect(JSON.parse((await owned(path(), confirmed)).text)).toEqual({
			removed: 0,
		});
	});

	it("refuses a Privacy site", async () => {
		const site = await new PgSiteStore(scratch().pool).create({
			slug: "private",
			name: "Private",
			hostnames: ["private.test"],
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: { analytics_mode: "privacy" },
		});
		expect(
			(await owned(`/v1/sites/${site.id}/traits/prune`, confirmed)).status,
		).toBe(403);
	});

	it("requires the target site's manage scope and explicit confirmation", async () => {
		await backendIdentify("person", { plan: "pro" });
		await setSettings(a, { trait_keys: [] });
		for (const body of [
			{},
			{ confirm: false },
			{ confirm: true, site: b.id },
		]) {
			expect(
				(await owned(path(), { method: "POST", body: JSON.stringify(body) }))
					.status,
			).toBe(400);
		}
		for (const [scope, site, status] of [
			["read", a, 403],
			["manage", b, 404],
		] as const) {
			const key = await testKey(keys, { scopes: [scope], siteId: site.id });
			const res = await requestFromPeer(app, "127.0.0.1", path(), {
				...confirmed,
				headers: { "content-type": "application/json", ...key.headers },
			});
			expect(res.status).toBe(status);
		}
		expect(await rows("person")).toHaveLength(1);
	});

	it.each([false, true])(
		"does not restore disallowed traits from an identify prepared before a cleanup (reserved trait %s)",
		async (reservedTrait) => {
			await setSettings(a, { trait_keys: ["plan", "contact"] });
			expect((await owned(path(), confirmed)).status).toBe(200);
			const store = new PgEventStore(scratch().pool);
			const notes: string[] = [];
			const recorder = createTraitRecorder({
				store,
				drops: { note: (_site, reason) => notes.push(reason) },
			});
			const result = await recorder.record({
				site: {
					...a,
					settings: {
						...a.settings,
						trait_keys: ["seats", "plan", "contact"],
						traits_allow_email: true,
					},
				},
				userId: "late",
				reservedTrait,
				source: "backend",
				at: new Date(),
				traits: { seats: 1, contact: "a＠example．com", plan: "kept" },
			});
			expect(result).toEqual({
				stored: 1,
				dropped: { trait_not_allowed: reservedTrait ? 2 : 1, trait_email: 1 },
			});
			expect(notes).toEqual(
				reservedTrait
					? ["trait_not_allowed", "trait_not_allowed", "trait_email"]
					: ["trait_not_allowed", "trait_email"],
			);
			expect(await rows("late")).toEqual([
				{ key: "plan", value: "kept", source: "backend" },
			]);
		},
	);

	it("rolls back earlier batches if a later delete fails", async () => {
		const db = scratch().pool;
		await db.query(
			"insert into user_traits(site_id,user_id,key,value,source,updated_at) select $1, lpad(i::text,4,'0'), 'obsolete','x','backend', now() from generate_series(1,501) i",
			[a.id],
		);
		await db.query(`create function fail_last() returns trigger language plpgsql as $$
            begin if old.user_id = '0501' then raise exception 'test'; end if; return old; end; $$;
            create trigger fail_last before delete on user_traits for each row execute function fail_last()`);
		try {
			expect((await owned(path(), confirmed)).status).toBe(500);
			expect(
				(
					await db.query(
						"select count(*)::int as n from user_traits where site_id=$1",
						[a.id],
					)
				).rows[0].n,
			).toBe(501);
		} finally {
			await db.query(
				"drop trigger fail_last on user_traits; drop function fail_last()",
			);
		}
		expect(JSON.parse((await owned(path(), confirmed)).text)).toEqual({
			removed: 501,
		});
	});
});
