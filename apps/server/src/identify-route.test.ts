import { randomBytes } from "node:crypto";
import type { DropReason } from "@folkstats/core";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import type { BackendIdentify, Identifier } from "./identify.js";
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
 * `POST /v1/identify` (#83) without a database: who may call it, what a body
 * that is refused gets back, and that the answer is one fixed word. The
 * identifier is a recorder here. The links themselves are in
 * `identify.itest.ts`, on Postgres.
 */

// Planted values. None of them may come back in an answer or a log line.
const ADDRESS = "203.0.113.77";
const AGENT = "PlantedAgent/7.7 (identify-route)";
const USER = "acct_planted_77";

async function setup(
	outcome: Awaited<ReturnType<Identifier["fromBackend"]>> = "linked",
	settingsOfA: { trait_keys?: string[]; traits_allow_email?: boolean } = {},
) {
	const sites = fakeSiteStore("extended");
	const store = fakeStore();
	const notes: [string | null, DropReason][] = [];
	const keys = fakeKeyStore();
	const owners = fakeOwnerStore();
	const { logger, lines } = captureLogger();
	const base = { timeZone: "UTC", baseCurrency: "USD", settings: {} };
	const a = await sites.create({
		...base,
		settings: settingsOfA,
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
	const old = await sites.create({
		...base,
		slug: "old",
		name: "Old",
		hostnames: ["old.test"],
	});
	await sites.update(old.id, { archived: true });
	const calls: BackendIdentify[] = [];
	const identifier: Identifier = {
		fromPayment: async () => "linked" as const,
		fromBackend: async (input) => {
			calls.push(input);
			return outcome;
		},
		fromBrowser: async () => "linked",
		counters: () => {
			throw new Error("not used");
		},
	};
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			sites,
			keys,
			owners,
			logger,
			identifier,
			store,
			drops: { note: (siteId, reason) => notes.push([siteId, reason]) },
		}),
	);
	const send = (body: unknown, headers: Record<string, string>) =>
		app.request(
			"/v1/identify",
			{
				method: "POST",
				headers: {
					host: "127.0.0.1",
					"content-type": "application/json",
					...headers,
				},
				body: typeof body === "string" ? body : JSON.stringify(body),
			},
			{
				incoming: {
					url: "/v1/identify",
					socket: { remoteAddress: "127.0.0.1" },
				},
				outgoing: {},
			},
		);
	return { sites, keys, owners, lines, a, b, old, calls, send, store, notes };
}

type ErrorAnswer = { error: { code: string } };

const body = (site: Site | string, extra: Record<string, unknown> = {}) => ({
	site: typeof site === "string" ? site : site.siteKey,
	user_id: USER,
	address: ADDRESS,
	user_agent: AGENT,
	...extra,
});

describe("POST /v1/identify", () => {
	it("drops a key the body does not take and never answers 400 for it (#305)", async () => {
		const t = await setup();
		const key = await testKey(t.keys, { scopes: ["ingest"] });
		// Unknown keys, built at runtime: one shaped like a secret, one with
		// control characters and one that is very long (#305).
		const unknownKeys = [
			["sk", "live", randomBytes(12).toString("hex")].join("_"),
			`ctl${randomBytes(4).toString("hex")}\u0000\u001b[2J\n`,
			`long${randomBytes(4).toString("hex")}${"q".repeat(5_000)}`,
		];
		for (const unknown of unknownKeys) {
			const res = await t.send(body(t.a, { [unknown]: "x" }), key.headers);
			expect(res.status).toBe(200);
			expect(await res.text()).not.toContain(unknown.slice(0, 12));
			const bad = await t.send(
				body(t.a, { [unknown]: "x", user_id: "" }),
				key.headers,
			);
			expect(bad.status).toBe(400);
			const text = await bad.text();
			expect(JSON.parse(text).error.fields).toEqual(["user_id"]);
			expect(text).not.toContain(unknown.slice(0, 12));
		}
		expect(t.lines.join("\n")).not.toContain("sk_live");
	});

	it("takes an ingest key, hands over the site, the user id, the address and the agent, and answers the outcome as one word", async () => {
		const t = await setup();
		const key = await testKey(t.keys, { scopes: ["ingest"] });
		const res = await t.send(body(t.a), key.headers);
		expect(res.status).toBe(200);
		const answer = await res.text();
		expect(JSON.parse(answer)).toEqual({ outcome: "linked" });
		expect(t.calls).toHaveLength(1);
		expect(t.calls[0]?.site.id).toBe(t.a.id);
		expect(t.calls[0]?.userId).toBe(USER);
		expect(t.calls[0]?.client).toEqual({ address: ADDRESS, userAgent: AGENT });
		for (const planted of [ADDRESS, AGENT, USER, t.a.siteKey]) {
			expect(answer).not.toContain(planted);
			expect(t.lines.join("\n")).not.toContain(planted);
		}
		expect(t.lines.join("\n")).toContain('"route":"/v1/identify"');
	});

	it("answers each outcome as its word and nothing else", async () => {
		for (const outcome of [
			"already_linked",
			"shared",
			"no_session",
			"session_ended",
			"session_not_stored",
			"shared_visitor",
		] as const) {
			const t = await setup(outcome);
			const key = await testKey(t.keys, { scopes: ["ingest"] });
			const res = await t.send(body(t.a), key.headers);
			expect(await res.json(), outcome).toEqual({ outcome });
		}
	});

	it("refuses a key without the ingest scope with 403", async () => {
		const t = await setup();
		const key = await testKey(t.keys, {
			scopes: ["read", "manage", "revenue"],
		});
		const res = await t.send(body(t.a), key.headers);
		expect(res.status).toBe(403);
		expect(t.calls).toEqual([]);
	});

	it("refuses a key restricted to another site with 403, also for a site key that names no site, and takes one restricted to this site", async () => {
		const t = await setup();
		const onB = await testKey(t.keys, { scopes: ["ingest"], siteId: t.b.id });
		const res = await t.send(body(t.a), onB.headers);
		expect(res.status).toBe(403);
		expect(((await res.json()) as ErrorAnswer).error.code).toBe("forbidden");
		const unknown = await t.send(body("mm_nothing_here"), onB.headers);
		expect(unknown.status).toBe(403);
		expect(t.calls).toEqual([]);
		const own = await t.send(body(t.b), onB.headers);
		expect(own.status).toBe(200);
		expect(t.calls.map((call) => call.site.id)).toEqual([t.b.id]);
	});

	it("answers 404 for a site key that names no site, and for an archived site", async () => {
		const t = await setup();
		const key = await testKey(t.keys, { scopes: ["ingest"] });
		for (const site of ["mm_nothing_here", t.old]) {
			const res = await t.send(body(site), key.headers);
			expect(res.status).toBe(404);
			expect(((await res.json()) as ErrorAnswer).error.code).toBe("not_found");
		}
		expect(t.calls).toEqual([]);
	});

	it("takes the owner's session with its CSRF token, and refuses it without one", async () => {
		const t = await setup();
		const session = await ownerSession(t.owners);
		expect((await t.send(body(t.a), session.headers)).status).toBe(200);
		const bare = await t.send(body(t.a), { cookie: session.cookie });
		expect(bare.status).toBe(403);
		expect(t.calls).toHaveLength(1);
	});

	it("refuses a body that does not match with 400, naming the fields and never a value", async () => {
		const t = await setup();
		const key = await testKey(t.keys, { scopes: ["ingest"] });
		const cases: [unknown, string[]][] = [
			[body(t.a, { address: `not-an-address-${ADDRESS}` }), ["address"]],
			[body(t.a, { address: `${ADDRESS}:443` }), ["address"]],
			[body(t.a, { user_id: `${USER}\u0000` }), ["user_id"]],
			[body(t.a, { user_id: "" }), ["user_id"]],
			[
				body(t.a, { user_agent: `${AGENT}${"x".repeat(2048)}` }),
				["user_agent"],
			],
			[{ site: t.a.siteKey }, ["user_id", "address", "user_agent"]],
		];
		for (const [sent, fields] of cases) {
			const res = await t.send(sent, key.headers);
			expect(res.status).toBe(400);
			const answer = await res.text();
			const error = JSON.parse(answer).error;
			expect(error.code).toBe("validation_failed");
			expect([...error.fields].sort()).toEqual([...fields].sort());
			for (const planted of [ADDRESS, AGENT, USER]) {
				expect(answer).not.toContain(planted);
			}
		}
		expect((await t.send("{not json", key.headers)).status).toBe(400);
		expect(t.calls).toEqual([]);
		for (const planted of [ADDRESS, AGENT, USER]) {
			expect(t.lines.join("\n")).not.toContain(planted);
		}
	});

	it("takes an IPv6 address and an empty user agent, which a request with no agent has", async () => {
		const t = await setup();
		const key = await testKey(t.keys, { scopes: ["ingest"] });
		const res = await t.send(
			body(t.a, { address: "2001:db8::7", user_agent: "" }),
			key.headers,
		);
		expect(res.status).toBe(200);
		expect(t.calls[0]?.client).toEqual({
			address: "2001:db8::7",
			userAgent: "",
		});
	});
});

describe("the traits of a backend identify (#178)", () => {
	// Planted values. None of them may come back in an answer or a log line.
	const PLAN = "planted-plan-value-91";
	const STRAY = "planted-stray-key-91";

	it("counts the reserved trait once in both the response and site drops (#242)", async () => {
		const t = await setup("linked", { trait_keys: ["plan"] });
		const key = await testKey(t.keys, { scopes: ["ingest"] });
		const res = await t.send(
			body(t.a, {
				traits: { plan: PLAN, [STRAY]: true, ["__proto__"]: "hidden" },
			}),
			key.headers,
		);
		expect(await res.json()).toEqual({
			outcome: "linked",
			traits: { stored: 1, dropped: { trait_not_allowed: 2, trait_email: 0 } },
		});
		expect(t.notes).toEqual([
			[t.a.id, "trait_not_allowed"],
			[t.a.id, "trait_not_allowed"],
		]);
		expect(t.store.traitWrites[0]?.traits).toEqual([
			{ key: "plan", value: PLAN },
		]);
	});

	it("stores the allowlisted traits as written by the backend, counts the dropped ones, and answers counts only", async () => {
		const t = await setup("linked", { trait_keys: ["plan", "contact"] });
		const key = await testKey(t.keys, { scopes: ["ingest"] });
		const res = await t.send(
			body(t.a, {
				traits: {
					plan: PLAN,
					contact: "ada@example.com",
					[STRAY]: 1,
				},
			}),
			key.headers,
		);
		expect(res.status).toBe(200);
		const answer = await res.text();
		expect(JSON.parse(answer)).toEqual({
			outcome: "linked",
			traits: {
				stored: 1,
				dropped: { trait_not_allowed: 1, trait_email: 1 },
			},
		});
		expect(t.store.traitWrites).toHaveLength(1);
		expect(t.store.traitWrites[0]).toMatchObject({
			siteId: t.a.id,
			userId: USER,
			traits: [{ key: "plan", value: PLAN }],
			source: "backend",
		});
		expect(t.notes).toEqual([
			[t.a.id, "trait_not_allowed"],
			[t.a.id, "trait_email"],
		]);
		for (const planted of [PLAN, STRAY, "ada@example.com"]) {
			expect(answer).not.toContain(planted);
			expect(t.lines.join("\n")).not.toContain(planted);
		}
	});

	it("stores them when the identify is accepted, a session found or not", async () => {
		for (const outcome of [
			"no_session",
			"shared",
			"session_ended",
			"shared_visitor",
		] as const) {
			const t = await setup(outcome, { trait_keys: ["plan"] });
			const key = await testKey(t.keys, { scopes: ["ingest"] });
			const res = await t.send(
				body(t.a, { traits: { plan: "pro" } }),
				key.headers,
			);
			expect(await res.json(), outcome).toEqual({
				outcome,
				traits: {
					stored: 1,
					dropped: { trait_not_allowed: 0, trait_email: 0 },
				},
			});
			expect(t.store.traitWrites, outcome).toHaveLength(1);
		}
	});

	it("stores nothing for a user id the link refused as invalid", async () => {
		const t = await setup("invalid_user_id", { trait_keys: ["plan"] });
		const key = await testKey(t.keys, { scopes: ["ingest"] });
		const res = await t.send(
			body(t.a, { traits: { plan: "pro" } }),
			key.headers,
		);
		expect(await res.json()).toEqual({
			outcome: "invalid_user_id",
			traits: { stored: 0, dropped: { trait_not_allowed: 0, trait_email: 0 } },
		});
		expect(t.store.traitWrites).toEqual([]);
	});

	it("drops every trait of a site that named none, the default, and still links", async () => {
		const t = await setup();
		const key = await testKey(t.keys, { scopes: ["ingest"] });
		const res = await t.send(
			body(t.a, { traits: { plan: "pro" } }),
			key.headers,
		);
		expect(await res.json()).toEqual({
			outcome: "linked",
			traits: { stored: 0, dropped: { trait_not_allowed: 1, trait_email: 0 } },
		});
		expect(t.calls).toHaveLength(1);
		expect(t.store.traitWrites).toEqual([]);
	});

	it("refuses traits of the wrong shape with 400 naming traits only, and links nothing", async () => {
		const t = await setup("linked", { trait_keys: ["plan"] });
		const key = await testKey(t.keys, { scopes: ["ingest"] });
		for (const traits of [
			{ plan: { nested: PLAN } },
			{ plan: `${PLAN}${"x".repeat(200)}` },
			{ plan: `${PLAN}\u0000` },
			Object.fromEntries(
				Array.from({ length: 21 }, (_, i) => [`${STRAY}${i}`, i]),
			),
			[PLAN],
		]) {
			const res = await t.send(body(t.a, { traits }), key.headers);
			expect(res.status).toBe(400);
			const answer = await res.text();
			expect(JSON.parse(answer).error.fields).toEqual(["traits"]);
			expect(answer).not.toContain(PLAN);
			expect(answer).not.toContain(STRAY);
		}
		expect(t.calls).toEqual([]);
		expect(t.store.traitWrites).toEqual([]);
	});
});
