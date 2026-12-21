import { randomBytes, randomUUID } from "node:crypto";
import { MAX_SERVER_EVENTS_BODY_BYTES } from "@folkstats/core";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import type { Site } from "./store/site-store.js";
import {
	captureLogger,
	fakeKeyStore,
	fakeOwnerStore,
	fakeSiteStore,
	fakeStore,
	ownerSession,
	testKey,
	testOptions,
} from "./test-helpers.js";

/**
 * `POST /v1/events` (#73) without a database: who may call it, what a body
 * that is refused gets back, and that nothing of a refused request is
 * written. The writes, the keys and the reports are in
 * `server-events.itest.ts`, on Postgres.
 */

async function setup() {
	const store = fakeStore();
	const internal: string[] = [];
	const sites = fakeSiteStore("extended");
	const keys = fakeKeyStore();
	const owners = fakeOwnerStore();
	const { logger, lines } = captureLogger();
	const base = { timeZone: "UTC", baseCurrency: "USD", settings: {} };
	const a = await sites.create({
		...base,
		slug: "a",
		name: "A",
		hostnames: ["a.test"],
	});
	const b = await sites.create({
		...base,
		slug: "b",
		name: "B",
		hostnames: ["b.test"],
	});
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			store,
			sites,
			keys,
			owners,
			logger,
			trafficCounts: { note: (_site, name) => internal.push(name) },
		}),
	);
	const send = (body: string, headers: Record<string, string>) =>
		app.request(
			"/v1/events",
			{
				method: "POST",
				headers: {
					host: "127.0.0.1",
					"content-type": "application/json",
					...headers,
				},
				body,
			},
			{
				incoming: {
					url: "/v1/events",
					socket: { remoteAddress: "127.0.0.1" },
				},
				outgoing: {},
			},
		);
	return { internal, store, sites, keys, owners, lines, a, b, send };
}

const event = (site: Site, extra: Record<string, unknown> = {}) => ({
	site: site.siteKey,
	type: "event",
	name: "signup",
	user_id: "acct_1",
	idempotency_key: randomUUID(),
	...extra,
});
const body = (...events: unknown[]) => JSON.stringify({ events });

describe("who may send server events", () => {
	it("takes a key with the ingest scope and answers 202 with counts only", async () => {
		const { keys, store, a, send } = await setup();
		const key = await testKey(keys, { scopes: ["ingest"] });
		const res = await send(body(event(a)), key.headers);
		expect(res.status).toBe(202);
		expect(await res.json()).toEqual({
			accepted: 1,
			duplicates: 0,
			dropped: 0,
			refused: { undeclared_event: 0, event_name_cap: 0 },
			properties_removed: {
				undeclared_property: 0,
				property_type: 0,
				property_key_cap: 0,
				property_key_reserved: 0,
			},
		});
		expect(store.events).toHaveLength(1);
		expect(store.events[0]).toMatchObject({
			siteId: a.id,
			origin: "server",
			userId: "acct_1",
			visitorId: null,
			sessionId: null,
		});
	});

	it("refuses a key with every scope but ingest", async () => {
		const { keys, store, a, send } = await setup();
		const key = await testKey(keys, {
			scopes: ["read", "manage", "revenue"],
		});
		const res = await send(body(event(a)), key.headers);
		expect(res.status).toBe(403);
		expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
			"forbidden",
		);
		expect(store.events).toHaveLength(0);
	});

	it("takes the owner's session with its CSRF token", async () => {
		const { owners, a, send } = await setup();
		const session = await ownerSession(owners);
		expect((await send(body(event(a)), session.headers)).status).toBe(202);
		expect(
			(await send(body(event(a)), { cookie: session.cookie })).status,
		).toBe(403);
	});

	it("refuses a key restricted to a site for any other site key, known or not, and writes nothing", async () => {
		const { keys, store, a, b, send } = await setup();
		const key = await testKey(keys, { scopes: ["ingest"], siteId: b.id });
		for (const other of [a.siteKey, `mm_${"f".repeat(32)}`]) {
			const res = await send(
				body(event(b), { ...event(b), site: other }),
				key.headers,
			);
			expect(res.status, other).toBe(403);
		}
		expect(store.events).toHaveLength(0);
		expect((await send(body(event(b)), key.headers)).status).toBe(202);
		expect(store.events).toHaveLength(1);
	});

	it("refuses no key with 401", async () => {
		const { a, send } = await setup();
		expect((await send(body(event(a)), {})).status).toBe(401);
	});
});

describe("a body that is refused", () => {
	it("drops a key the body or an event does not take and never answers 400 for it (#305)", async () => {
		const { keys, store, a, send } = await setup();
		const key = await testKey(keys, { scopes: ["ingest"] });
		// Unknown keys, built at runtime: one shaped like a secret, one with
		// control characters and one that is very long (#305).
		const unknownKeys = [
			["sk", "live", randomBytes(12).toString("hex")].join("_"),
			`ctl${randomBytes(4).toString("hex")}\u0000\u001b[2J\n`,
			`long${randomBytes(4).toString("hex")}${"q".repeat(5_000)}`,
		];
		for (const unknown of unknownKeys) {
			const res = await send(
				JSON.stringify({
					events: [event(a, { [unknown]: "x" })],
					[unknown]: 1,
				}),
				key.headers,
			);
			expect(res.status).toBe(202);
			expect(await res.text()).not.toContain(unknown.slice(0, 12));
			const bad = await send(
				body(event(a, { [unknown]: "x", name: "" })),
				key.headers,
			);
			expect(bad.status).toBe(400);
			const text = await bad.text();
			expect(JSON.parse(text).error.fields).toEqual(["events[].name"]);
			expect(text).not.toContain(unknown.slice(0, 12));
		}
		expect(store.events).toHaveLength(unknownKeys.length);
		expect(JSON.stringify(store.events)).not.toContain("sk_live");
	});

	it("refuses the whole request for one bad event, naming schema fields and never a value or a property key", async () => {
		const { keys, store, a, send } = await setup();
		const key = await testKey(keys, { scopes: ["ingest"] });
		const planted = `planted_${randomUUID().slice(0, 8)}`;
		const res = await send(
			body(
				event(a),
				event(a, {
					name: "",
					user_id: planted,
					idempotency_key: "has a space",
					properties: { [planted]: "v".repeat(501) },
				}),
			),
			key.headers,
		);
		expect(res.status).toBe(400);
		const text = await res.text();
		const error = JSON.parse(text).error;
		expect(error.code).toBe("validation_failed");
		expect(error.fields).toEqual(
			expect.arrayContaining([
				"events[].name",
				"events[].idempotency_key",
				"events[].properties",
			]),
		);
		expect(text).not.toContain(planted);
		expect(text).not.toContain("has a space");
		expect(store.events).toHaveLength(0);
	});

	it("refuses no events and more than 100", async () => {
		const { keys, a, send } = await setup();
		const key = await testKey(keys, { scopes: ["ingest"] });
		expect((await send(body(), key.headers)).status).toBe(400);
		const many = Array.from({ length: 101 }, () => event(a));
		expect((await send(body(...many), key.headers)).status).toBe(400);
		const most = Array.from({ length: 100 }, () => event(a));
		expect((await send(body(...most), key.headers)).status).toBe(202);
	});

	it("takes 100 events at the size cap of /api/event, and refuses a body over its own cap", async () => {
		const { keys, store, a, send } = await setup();
		const key = await testKey(keys, { scopes: ["ingest"] });
		// Each event about 8 KB: 15 properties of 500 characters.
		const properties = Object.fromEntries(
			Array.from({ length: 15 }, (_, i) => [`p${i}`, "x".repeat(500)]),
		);
		const big = Array.from({ length: 100 }, () =>
			event(a, { properties, user_id: "u".repeat(256) }),
		);
		const text = body(...big);
		expect(Buffer.byteLength(text)).toBeGreaterThan(780_000);
		expect(Buffer.byteLength(text)).toBeLessThan(MAX_SERVER_EVENTS_BODY_BYTES);
		expect((await send(text, key.headers)).status).toBe(202);
		expect(store.events).toHaveLength(100);
		const over = `${text}${" ".repeat(MAX_SERVER_EVENTS_BODY_BYTES - Buffer.byteLength(text) + 1)}`;
		const res = await send(over, key.headers);
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
			"bad_request",
		);
		expect(store.events).toHaveLength(100);
		// One event over 8192 bytes refuses the request, though each of its
		// fields is within its own cap.
		const wide = Object.fromEntries(
			Array.from({ length: 30 }, (_, i) => [`p${i}`, "\u0001".repeat(500)]),
		);
		const one = await send(body(event(a, { properties: wide })), key.headers);
		expect(one.status).toBe(400);
		expect(((await one.json()) as { error: { code: string } }).error.code).toBe(
			"validation_failed",
		);
		expect(store.events).toHaveLength(100);
	});

	it("logs the route pattern and nothing the request held", async () => {
		const { keys, lines, a, send } = await setup();
		const key = await testKey(keys, { scopes: ["ingest"] });
		const planted = `planted_${randomUUID().slice(0, 8)}`;
		await send(
			body(
				event(a, { user_id: planted, name: planted, idempotency_key: planted }),
			),
			key.headers,
		);
		const joined = lines.join("\n");
		expect(joined).toContain('"route":"/v1/events"');
		expect(joined).not.toContain(planted);
		expect(joined).not.toContain(a.siteKey);
	});
});

it("only ingest keys can select server rules, scoped to this site and never stored as markers (#255)", async () => {
	const { a, b, store, send, keys, owners, internal } = await setup();
	const actions = ["person", "bot", "crawler", "agent", "internal"] as const;
	a.settings.traffic_rules = actions.map((action) => ({
		name: action,
		server_marker: action,
		action,
	}));
	a.settings.traffic_rules.unshift({
		name: "public",
		marker: "person",
		action: "internal",
	});
	const events = actions.map((marker) => event(a, { marker }));
	const owner = await ownerSession(owners);
	expect((await send(body(...events), owner.headers)).status).toBe(403);
	const key = await testKey(keys, { scopes: ["ingest"] });
	expect(
		(await send(body(event(a, { marker: "bad value" })), key.headers)).status,
	).toBe(400);
	const res = await send(
		body(
			...events,
			event(b, { marker: "bot" }),
			event(a, { kind: "agent", marker: "person" }),
		),
		key.headers,
	);
	expect(res.status).toBe(202);
	expect(await res.json()).toMatchObject({
		accepted: 6,
		dropped: 0,
		refused: { internal: 1 },
	});
	expect(internal).toEqual([]);
	expect(
		await (
			await send(body({ ...events[1], marker: "internal" }), key.headers)
		).json(),
	).toMatchObject({ duplicates: 1 });
	expect(store.events.map((e) => e.kind ?? "person")).toEqual([
		"person",
		"bot",
		"crawler",
		"agent",
		"person",
		"agent",
	]);
	for (const event of store.events) expect(event).not.toHaveProperty("marker");
	expect(
		await (
			await send(body({ ...events[1], marker: "person" }), key.headers)
		).json(),
	).toMatchObject({ duplicates: 1 });
});
