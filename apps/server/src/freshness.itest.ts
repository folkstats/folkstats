import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { createSecretBox } from "./auth/secret-box.js";
import { runMigrations } from "./db/migrate.js";
import { createEventBuffer, type EventBuffer } from "./event-buffer.js";
import { PgEventStore } from "./store/pg-event-store.js";
import { PgOwnerStore } from "./store/pg-owner-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import { PgStripeSecretStore } from "./store/pg-stripe-secret-store.js";
import type { Site } from "./store/site-store.js";
import { sealStripeSecret } from "./store/stripe-secret-store.js";
import {
	createTestEventMarks,
	type TestEventMarks,
} from "./test-event-marks.js";
import {
	BROWSER_USER_AGENT,
	captureLogger,
	ownerSession,
	get as plainGet,
	serveApp,
	type TestSession,
	testEncryptionKey,
	testOptions,
} from "./test-helpers.js";
import {
	deliver,
	fakeEvent,
	newSigningSecret,
	serializeEvent,
	signatureHeader,
} from "./testing/fake-stripe.js";
import { useScratchDatabase } from "./testing/scratch.js";
import { createVisitorResolver } from "./visitors.js";

/**
 * Freshness (#38) from a request to a query answer, on a real database. The
 * synthetic test event must leave no row in the events or the sessions, make
 * no visitor salt, move no report and never move the last event time, and
 * must still be seen as a test event. The clock the query routes read is set
 * by the test, so the stale state is reached without waiting.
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
const directory = resolve(import.meta.dirname, "../../../db/migrations");
let port = 0;
let close: () => Promise<void> = async () => {};
let buffer: EventBuffer;
let marks: TestEventMarks;
let sites: PgSiteStore;
let a: Site;
let b: Site;
let clock = new Date();
const encryptionKey = testEncryptionKey();
let secrets: PgStripeSecretStore;

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	session = await ownerSession(owners());
	sites = new PgSiteStore(scratch().pool);
	const base = {
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: { analytics_mode: "extended" as const, stale_after_minutes: 60 },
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
	const { logger } = captureLogger();
	buffer = createEventBuffer({ store, logger });
	marks = createTestEventMarks({ sites, logger });
	secrets = new PgStripeSecretStore(scratch().pool);
	const app = createApp(
		testOptions({
			owners: owners(),
			stripeSecrets: secrets,
			encryptionKey,
			dashboardOrigin: "http://127.0.0.1:9",
			store,
			sink: buffer,
			sites,
			testMarks: marks,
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
	await marks.drain();
});

const post = (body: unknown) => {
	const text = JSON.stringify(body);
	return get(port, "/api/event", {
		method: "POST",
		headers: {
			"content-type": "text/plain;charset=UTF-8",
			"user-agent": BROWSER_USER_AGENT,
			"content-length": String(Buffer.byteLength(text)),
		},
		body: text,
	});
};

async function settle() {
	await buffer.drain();
	await marks.drain();
}

async function totals(site: Site) {
	const payload = JSON.stringify({
		range: { preset: "7d" },
		metrics: ["visitors", "sessions", "pageviews", "events"],
	});
	const res = await get(port, `/v1/sites/${site.id}/query/totals`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"content-length": String(Buffer.byteLength(payload)),
		},
		body: payload,
	});
	expect(res.status, res.body.toString()).toBe(200);
	return JSON.parse(res.body.toString());
}

const count = async (table: string) =>
	Number(
		(await scratch().pool.query(`select count(*) as n from ${table}`)).rows[0]
			.n,
	);

describe("a site that never received an event", () => {
	it("is never, with zero counts, and not stale", async () => {
		clock = new Date();
		const body = await totals(a);
		expect(body.freshness).toMatchObject({
			state: "never",
			last_event_at: null,
			last_test_event_at: null,
			stale_after_minutes: 60,
		});
		expect(body.metrics).toEqual({
			visitors: 0,
			sessions: 0,
			pageviews: 0,
			events: 0,
		});
	});
});

describe("a test event", () => {
	it("is kept out of the events, the sessions and the salts, and only its time is kept", async () => {
		clock = new Date();
		const before = {
			events: await count("events"),
			sessions: await count("sessions"),
			salts: await count("visitor_salts"),
		};
		for (const body of [
			{ site: a.siteKey, type: "pageview", url: "https://a.test/", test: true },
			{ site: a.siteKey, type: "event", name: "ping", test: true },
		]) {
			expect((await post(body)).status).toBe(202);
		}
		await settle();
		expect({
			events: await count("events"),
			sessions: await count("sessions"),
			salts: await count("visitor_salts"),
		}).toEqual(before);
		const body = await totals(a);
		expect(body.metrics).toEqual({
			visitors: 0,
			sessions: 0,
			pageviews: 0,
			events: 0,
		});
		expect(body.freshness.state).toBe("never");
		expect(body.freshness.last_event_at).toBeNull();
		expect(body.freshness.last_test_event_at).toEqual(expect.any(String));
		// Another site is not touched.
		expect((await totals(b)).freshness.last_test_event_at).toBeNull();
	});

	it("does not move the last event time, and does move the test time", async () => {
		clock = new Date();
		expect(
			(
				await post({
					site: a.siteKey,
					type: "pageview",
					url: "https://a.test/p",
				})
			).status,
		).toBe(202);
		await settle();
		const first = await totals(a);
		expect(first.freshness.state).toBe("fresh");
		expect(first.metrics.pageviews).toBe(1);
		const lastEvent = first.freshness.last_event_at;
		const lastTest = first.freshness.last_test_event_at;
		await new Promise((resolve) => setTimeout(resolve, 15));
		expect(
			(
				await post({
					site: a.siteKey,
					type: "pageview",
					url: "https://a.test/p",
					test: true,
				})
			).status,
		).toBe(202);
		await settle();
		const second = await totals(a);
		expect(second.freshness.last_event_at).toBe(lastEvent);
		expect(Date.parse(second.freshness.last_test_event_at)).toBeGreaterThan(
			Date.parse(lastTest),
		);
		expect(second.metrics).toEqual(first.metrics);
		expect(await count("events")).toBe(1);
		expect(await count("sessions")).toBe(1);
	});

	it("never moves the time back, and leaves the rest of the site alone", async () => {
		const before = (
			await scratch().pool.query(
				"select last_test_event_at, updated_at, settings from sites where id = $1",
				[a.id],
			)
		).rows[0];
		await sites.recordTestEvents([
			{ siteId: a.id, at: new Date("2020-01-01T00:00:00Z") },
		]);
		const after = (
			await scratch().pool.query(
				"select last_test_event_at, updated_at, settings from sites where id = $1",
				[a.id],
			)
		).rows[0];
		expect(after).toEqual(before);
		// A site id that does not exist is ignored.
		await sites.recordTestEvents([
			{ siteId: "00000000-0000-4000-8000-000000000000", at: new Date() },
		]);
	});
});

describe("the stale state, with the clock set by the test", () => {
	it("turns a fresh site into a stale one with nothing else changed", async () => {
		const real = await totals(a);
		const lastEvent = new Date(real.freshness.last_event_at);
		clock = new Date(lastEvent.getTime() + 30 * 60_000);
		const healthy = await totals(a);
		clock = new Date(lastEvent.getTime() + 61 * 60_000);
		const stale = await totals(a);
		console.log(
			`healthy: ${healthy.freshness.state} as of ${healthy.freshness.as_of}\nstale:   ${stale.freshness.state} as of ${stale.freshness.as_of}`,
		);
		expect(healthy.freshness.state).toBe("fresh");
		expect(stale.freshness.state).toBe("stale");
		expect(stale.freshness.kinds.browser.state).toBe("stale");
		// The test event of a moment ago does not make a stale site look fresh.
		expect(stale.freshness.last_test_event_at).not.toBeNull();
	});
});

it("reports only verified live Stripe deliveries for this site in queries and summary (#212)", async () => {
	clock = new Date();
	const make = (slug: string) =>
		sites.create({
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: { analytics_mode: "extended" as const, stale_after_minutes: 5 },
			slug,
			name: slug,
			hostnames: [`${slug}.test`],
		});
	const quiet = await make("stripe-first");
	const shop = await make("stripe-shop");
	const box = createSecretBox(encryptionKey);
	const test = newSigningSecret();
	const live = newSigningSecret();
	const store = (key: string, mode: boolean) =>
		secrets.put(
			shop.id,
			mode,
			sealStripeSecret(box, shop.id, mode, key),
			clock,
		);
	const send = async (key: string, livemode: boolean) => {
		const body = serializeEvent(
			fakeEvent({ type: "fixture.no_money", livemode, object: {} }),
		);
		const response = await deliver(
			`http://127.0.0.1:${port}/v1/integrations/stripe/${shop.id}`,
			body,
			signatureHeader(body, [key], { at: clock }),
		);
		if (response.ok)
			expect(await response.json()).toEqual({ result: "ignored" });
		return response.status;
	};
	const summary = async () => {
		const response = await get(
			port,
			"/v1/sites/summary?q=stripe&sort=last_event",
		);
		expect(response.status).toBe(200);
		return JSON.parse(response.body.toString()).sites;
	};
	expect((await totals(shop)).freshness.kinds).not.toHaveProperty("stripe");
	await store(test, false);
	expect(await send(test, false)).toBe(200);
	expect((await totals(shop)).freshness.kinds).not.toHaveProperty("stripe");
	await store(live, true);
	expect(await send(newSigningSecret(), true)).toBe(400);
	expect(await send(test, true)).toBe(400);
	expect((await totals(shop)).freshness).toMatchObject({
		state: "never",
		kinds: { stripe: { state: "never", last_event_at: null } },
	});
	expect(await send(live, true)).toBe(200);
	const at = clock.toISOString();
	const block = (await totals(shop)).freshness;
	expect(block).toMatchObject({
		state: "fresh",
		last_event_at: at,
		kinds: {
			stripe: { state: "fresh", last_event_at: at },
			browser: { state: "never" },
		},
	});
	const [first, other] = await summary();
	expect(first.slug).toBe(shop.slug);
	expect(first.freshness).toEqual(block);
	expect(other.slug).toBe(quiet.slug);
	expect(other.freshness.kinds).not.toHaveProperty("stripe");
	clock = new Date(clock.getTime() + 6 * 60_000);
	expect(await send(test, false)).toBe(200);
	expect(await send(newSigningSecret(), true)).toBe(400);
	const stale = (await totals(shop)).freshness;
	expect(stale).toMatchObject({
		state: "stale",
		last_event_at: at,
		kinds: { stripe: { state: "stale", last_event_at: at } },
	});
	expect((await summary())[0].freshness).toEqual(stale);
	await store(newSigningSecret(), true);
	expect((await totals(shop)).freshness.kinds.stripe).toEqual({
		state: "never",
		last_event_at: null,
	});
});
