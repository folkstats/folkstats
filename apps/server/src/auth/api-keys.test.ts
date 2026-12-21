import { randomUUID } from "node:crypto";
import { errorBodySchema } from "@folkstats/core";
import { OpenAPIHono } from "@hono/zod-openapi";
import { afterEach, describe, expect, it } from "vitest";
import { type AppEnv, createApp } from "../app.js";
import { sendError } from "../errors.js";
import type { Logger } from "../log.js";
import type { EventStore } from "../store/event-store.js";
import {
	captureLogger,
	fakeKeyStore,
	fakeOwnerStore,
	fakeSiteStore,
	fakeStore,
	fakeTrackingPlanStore,
	get,
	ownerSession,
	type RawResponse,
	serveApp,
	testEncryptionKey,
	testKey,
	testOptions,
} from "../test-helpers.js";
import { hashApiKey, KEY_RULES, newApiKey } from "./keys.js";
import { authGate } from "./routes.js";
import { createSecretBox } from "./secret-box.js";

/**
 * API keys on the /v1 gate (#55), through the real listener. Each guard here
 * was broken once on purpose and its test seen to fail. The pull request
 * says which. Every key is made at run time.
 */

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

const NEW_SITE = {
	timeZone: "UTC",
	baseCurrency: "USD",
	settings: {},
};

/** A store whose summary reads give each site a number of page views of its own. */
function storeWithActivity(pageviews: Map<string, number>) {
	const store: EventStore & { asked: string[][] } = Object.assign(fakeStore(), {
		asked: [] as string[][],
	});
	store.siteActivity = async (query) => {
		store.asked.push([...query.siteIds]);
		return {
			since: new Date(query.now.getTime() - 86_400_000),
			until: query.now,
			previousSince: new Date(query.now.getTime() - 2 * 86_400_000),
			activities: query.siteIds.map((siteId) => ({
				siteId,
				revenue: {
					current: [{ currency: "USD", netMinor: pageviews.get(siteId) ?? 0 }],
					previous: [],
				},
				current: { visitors: 1, pageviews: pageviews.get(siteId) ?? 0 },
				previous: { visitors: 0, pageviews: 0 },
				hourly: [],
				lastEventAt: null,
				lastEventAtByKind: { browser: null, server: null, request: null },
			})),
		};
	};
	return store;
}

async function boot(
	options: { keys?: ReturnType<typeof fakeKeyStore>; logger?: Logger } = {},
) {
	const owners = fakeOwnerStore();
	const keys = options.keys ?? fakeKeyStore();
	const sites = fakeSiteStore("extended");
	const a = await sites.create({
		...NEW_SITE,
		slug: "site-a",
		name: "Site A",
		hostnames: ["a.example.test"],
	});
	const b = await sites.create({
		...NEW_SITE,
		slug: "site-b",
		name: "Site B",
		hostnames: ["b.example.test"],
	});
	const store = storeWithActivity(
		new Map([
			[a.id, 5],
			[b.id, 7],
		]),
	);
	const encryptionKey = testEncryptionKey();
	const served = await serveApp(
		createApp(
			testOptions({
				dashboardOrigin: "http://127.0.0.1:9",
				owners,
				keys,
				sites,
				store,
				// The journey (#74) reads the site's tracking plan.
				planStore: fakeTrackingPlanStore(sites),
				encryptionKey,
				...(options.logger === undefined ? {} : { logger: options.logger }),
			}),
		),
	);
	cleanups.push(served.close);
	const session = await ownerSession(owners);
	const call = (
		method: string,
		path: string,
		headers: Record<string, string>,
		body?: unknown,
	) =>
		get(served.port, path, {
			method,
			headers: {
				...(body === undefined ? {} : { "content-type": "application/json" }),
				...headers,
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	return {
		owners,
		keys,
		sites,
		store,
		a,
		b,
		session,
		call,
		encryptionKey,
		port: served.port,
	};
}

const json = (res: RawResponse) => JSON.parse(res.body.toString());
const code = (res: RawResponse) => {
	const body = json(res);
	expect(errorBodySchema.safeParse(body).success).toBe(true);
	return body.error.code as string;
};
/** An error answer with its request id taken out, to compare two refusals. */
const sameAnswer = (res: RawResponse) => {
	const body = json(res);
	return {
		status: res.status,
		code: body.error.code,
		message: body.error.message,
	};
};

const query = { range: { preset: "7d" }, metrics: ["pageviews"] };

describe("making, listing and revoking keys", () => {
	it("answers the full key once at creation, and the key opens /v1", async () => {
		const app = await boot();
		const res = await app.call("POST", "/v1/keys", app.session.headers, {
			name: "Backend",
			scopes: ["read"],
		});
		expect(res.status, res.body.toString()).toBe(201);
		expect(res.headers["cache-control"]).toBe("no-store");
		const made = json(res);
		expect(Object.keys(made).sort()).toEqual([
			"created_at",
			"id",
			"key",
			"name",
			"scopes",
			"site_id",
		]);
		expect(made.key).toMatch(/^mmk_[a-z0-9]{12}_[A-Za-z0-9_-]{43}$/);
		expect(made.key.slice(4, 16)).toBe(made.id);
		expect(made.scopes).toEqual(["read"]);
		expect(made.site_id).toBeNull();
		// Only the hash is stored.
		const stored = app.keys.keys.get(made.id);
		expect(stored?.keyHash.equals(hashApiKey(made.key))).toBe(true);
		expect(JSON.stringify(stored)).not.toContain(made.key.slice(17));
		const sites = await app.call("GET", "/v1/sites", {
			authorization: `Bearer ${made.key}`,
		});
		expect(sites.status).toBe(200);
		expect(json(sites).sites).toHaveLength(2);
	});

	it("never answers the secret or its hash in the list, and shows the last-used time", async () => {
		const app = await boot();
		const made = json(
			await app.call("POST", "/v1/keys", app.session.headers, {
				name: "Agent",
				scopes: ["read", "manage"],
				site_id: app.a.id,
			}),
		);
		const before = json(await app.call("GET", "/v1/keys", app.session.headers));
		expect(before.keys).toHaveLength(1);
		expect(before.keys[0].last_used_at).toBeNull();
		await app.call("GET", `/v1/sites/${app.a.id}`, {
			authorization: `Bearer ${made.key}`,
		});
		const res = await app.call("GET", "/v1/keys", app.session.headers);
		expect(res.status).toBe(200);
		const listed = json(res).keys;
		expect(Object.keys(listed[0]).sort()).toEqual([
			"created_at",
			"created_by_key_id",
			"id",
			"last_used_at",
			"name",
			"revoked_at",
			"scopes",
			"site_id",
		]);
		expect(listed[0]).toMatchObject({
			id: made.id,
			name: "Agent",
			scopes: ["read", "manage"],
			site_id: app.a.id,
			revoked_at: null,
		});
		expect(listed[0].last_used_at).not.toBeNull();
		const hash = hashApiKey(made.key);
		const text = res.body.toString();
		for (const forbidden of [
			made.key,
			made.key.slice(17),
			hash.toString("hex"),
			hash.toString("base64"),
			hash.toString("base64url"),
		]) {
			expect(text).not.toContain(forbidden);
		}
		expect(text).not.toContain("hash");
	});

	it("writes the last-used time at most once a minute", async () => {
		const app = await boot();
		const key = await testKey(app.keys, { scopes: ["read"] });
		for (let i = 0; i < 3; i += 1) {
			expect((await app.call("GET", "/v1/sites", key.headers)).status).toBe(
				200,
			);
		}
		expect(app.keys.writes).toBe(1);
		const stored = app.keys.keys.get(key.id);
		if (stored === undefined) throw new Error("no key");
		stored.lastUsedAt = new Date(Date.now() - 61_000);
		await app.call("GET", "/v1/sites", key.headers);
		expect(app.keys.writes).toBe(2);
		expect(Date.now() - (stored.lastUsedAt?.getTime() ?? 0)).toBeLessThan(
			5_000,
		);
	});

	it("refuses a revoked key, keeps its row and shows it revoked", async () => {
		const app = await boot();
		const key = await testKey(app.keys, { scopes: ["read", "manage"] });
		expect((await app.call("GET", "/v1/sites", key.headers)).status).toBe(200);
		const revoked = await app.call(
			"DELETE",
			`/v1/keys/${key.id}`,
			app.session.headers,
		);
		expect(revoked.status, revoked.body.toString()).toBe(200);
		expect(json(revoked).revoked_at).not.toBeNull();
		const read = await app.call("GET", "/v1/sites", key.headers);
		expect(read.status).toBe(401);
		expect(code(read)).toBe("unauthorized");
		const write = await app.call("POST", "/v1/sites", key.headers, {
			name: "New",
			slug: "new",
			hostnames: ["new.example.test"],
		});
		expect(write.status).toBe(401);
		const listed = json(await app.call("GET", "/v1/keys", app.session.headers));
		expect(listed.keys[0].id).toBe(key.id);
		expect(listed.keys[0].revoked_at).not.toBeNull();
		const again = await app.call(
			"DELETE",
			`/v1/keys/${key.id}`,
			app.session.headers,
		);
		expect(json(again).revoked_at).toBe(json(revoked).revoked_at);
		expect(
			(await app.call("DELETE", "/v1/keys/aaaaaaaaaaaa", app.session.headers))
				.status,
		).toBe(404);
	});

	it("answers a malformed key, an unknown id, a wrong secret and a revoked key with the same 401", async () => {
		const app = await boot();
		const live = await testKey(app.keys, { scopes: ["read"] });
		const revoked = await testKey(app.keys, { scopes: ["read"] });
		await app.keys.revokeKey(revoked.id, new Date());
		const unknown = newApiKey().key;
		const wrongSecret = `mmk_${live.id}_${newApiKey().secret}`;
		const answers = [];
		for (const header of [
			`Bearer ${live.key.slice(0, -1)}`,
			"Bearer x",
			`Basic ${live.key}`,
			"",
			`Bearer ${unknown}`,
			`Bearer ${wrongSecret}`,
			`Bearer ${revoked.key}`,
		]) {
			answers.push(
				sameAnswer(
					await app.call("GET", "/v1/sites", { authorization: header }),
				),
			);
		}
		expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
		expect(answers[0]).toMatchObject({ status: 401, code: "unauthorized" });
	});

	it("lets only the key decide when a request carries one, so a cookie never lends itself to a bad key", async () => {
		const app = await boot();
		const res = await app.call("GET", "/v1/sites", {
			...app.session.headers,
			authorization: `Bearer ${newApiKey().key}`,
		});
		expect(res.status).toBe(401);
		const readKey = await testKey(app.keys, { scopes: ["read"] });
		const write = await app.call(
			"POST",
			"/v1/sites",
			{ ...app.session.headers, ...readKey.headers },
			{ name: "New", slug: "new", hostnames: ["new.example.test"] },
		);
		expect(write.status).toBe(403);
	});

	it("needs no CSRF token for a write made with a key", async () => {
		const app = await boot();
		const key = await testKey(app.keys, { scopes: ["manage"] });
		const res = await app.call("POST", "/v1/sites", key.headers, {
			name: "New",
			slug: "new",
			hostnames: ["new.example.test"],
		});
		expect(res.status, res.body.toString()).toBe(201);
	});

	it("never lets a key reach the session routes", async () => {
		const app = await boot();
		const key = await testKey(app.keys, {
			scopes: ["ingest", "revenue", "read", "manage"],
		});
		expect(
			(await app.call("GET", "/v1/auth/session", key.headers)).status,
		).toBe(403);
		expect(
			(await app.call("POST", "/v1/auth/sign-out", key.headers)).status,
		).toBe(403);
	});

	it("refuses a body with an unknown scope, no scope or a key of its own", async () => {
		const app = await boot();
		for (const body of [
			{ name: "x", scopes: [] },
			{ name: "x", scopes: ["admin"] },
			{ name: "x", scopes: ["read"], key: "mmk_x" },
			{ name: "", scopes: ["read"] },
			{ name: "x", scopes: ["read"], site_id: "not-a-uuid" },
		]) {
			const res = await app.call("POST", "/v1/keys", app.session.headers, body);
			expect(res.status, JSON.stringify(body)).toBe(400);
		}
		const missing = await app.call("POST", "/v1/keys", app.session.headers, {
			name: "x",
			scopes: ["read"],
			site_id: randomUUID(),
		});
		expect(missing.status).toBe(404);
		expect(app.keys.keys.size).toBe(0);
	});
});

describe("a read key", () => {
	it("reads, and cannot write anything", async () => {
		const app = await boot();
		const key = await testKey(app.keys, { scopes: ["read"] });
		expect((await app.call("GET", "/v1/sites", key.headers)).status).toBe(200);
		expect(
			(await app.call("GET", "/v1/sites/summary", key.headers)).status,
		).toBe(200);
		expect(
			(
				await app.call(
					"POST",
					`/v1/sites/${app.a.id}/query/totals`,
					key.headers,
					query,
				)
			).status,
		).toBe(200);
		expect(
			(
				await app.call(
					"POST",
					`/v1/sites/${app.a.id}/query/actors`,
					key.headers,
					{ range: { preset: "7d" } },
				)
			).status,
		).toBe(200);
		expect(
			(
				await app.call(
					"POST",
					`/v1/sites/${app.a.id}/query/journey`,
					key.headers,
					{ type: "user", actor: "u-alice" },
				)
			).status,
		).toBe(200);
		const writes: [string, string, unknown][] = [
			[
				"POST",
				"/v1/sites",
				{ name: "N", slug: "n", hostnames: ["n.example.test"] },
			],
			["PATCH", `/v1/sites/${app.a.id}`, { name: "Changed" }],
			["PUT", `/v1/sites/${app.a.id}/pin`, undefined],
			["DELETE", `/v1/sites/${app.a.id}/pin`, undefined],
			["POST", `/v1/sites/${app.a.id}/pin`, { pinned: true }],
			["POST", `/v1/sites/${app.a.id}/identify-secret`, undefined],
			["POST", "/v1/keys", { name: "k", scopes: ["read"] }],
			["DELETE", `/v1/keys/${key.id}`, undefined],
		];
		for (const [method, path, body] of writes) {
			const res = await app.call(method, path, key.headers, body);
			expect(res.status, `${method} ${path}`).toBe(403);
			expect(code(res)).toBe("forbidden");
		}
		expect(app.sites.sites.map((s) => s.name)).toEqual(["Site A", "Site B"]);
		expect(app.sites.sites.every((s) => s.pinnedAt === null)).toBe(true);
		expect(app.keys.secrets.size).toBe(0);
		expect(app.keys.keys.get(key.id)?.revokedAt).toBeNull();
	});
});

describe("a key without the read scope", () => {
	it("is refused the list of actors (#68), and a read key of the same site is not", async () => {
		const app = await boot();
		const body = { range: { preset: "7d" } };
		const path = `/v1/sites/${app.a.id}/query/actors`;
		for (const scopes of [["ingest"], ["manage"], ["revenue"]] as const) {
			const key = await testKey(app.keys, {
				scopes: [...scopes],
				siteId: app.a.id,
			});
			const res = await app.call("POST", path, key.headers, body);
			expect(res.status, scopes.join()).toBe(403);
			expect(code(res)).toBe("forbidden");
		}
		const read = await testKey(app.keys, {
			scopes: ["read"],
			siteId: app.a.id,
		});
		expect((await app.call("POST", path, read.headers, body)).status).toBe(200);
	});

	it("is refused the journey (#74), and a read key of the same site is not", async () => {
		const app = await boot();
		const body = { type: "visitor", actor: "0a".repeat(16) };
		const path = `/v1/sites/${app.a.id}/query/journey`;
		for (const scopes of [["ingest"], ["manage"], ["revenue"]] as const) {
			const key = await testKey(app.keys, {
				scopes: [...scopes],
				siteId: app.a.id,
			});
			const res = await app.call("POST", path, key.headers, body);
			expect(res.status, scopes.join()).toBe(403);
			expect(code(res)).toBe("forbidden");
		}
		const read = await testKey(app.keys, {
			scopes: ["read"],
			siteId: app.a.id,
		});
		expect((await app.call("POST", path, read.headers, body)).status).toBe(200);
	});
});

describe("an ingest key", () => {
	/**
	 * Two routes made only here go through the same gate with the rules of
	 * the app and two rules for them, written before the real routes existed.
	 * The real ones are tested too: `POST /v1/events` in
	 * `server-events.test.ts` and `POST /v1/revenue` in
	 * `revenue-route.test.ts` (#14).
	 */
	function gated(keys: ReturnType<typeof fakeKeyStore>) {
		const app = new OpenAPIHono<AppEnv>();
		app.use("*", async (c, next) => {
			c.set("requestId", randomUUID());
			await next();
		});
		app.use(
			"*",
			authGate({
				owners: fakeOwnerStore(),
				keys,
				now: () => new Date(),
				keyRules: [
					...KEY_RULES,
					{ method: "POST", path: /^\/v1\/test\/events$/, scope: "ingest" },
					{ method: "POST", path: /^\/v1\/test\/revenue$/, scope: "revenue" },
				],
			}),
		);
		app.post("/v1/test/events", (c) => c.json({ ok: true }, 200));
		app.post("/v1/test/revenue", (c) => c.json({ ok: true }, 200));
		app.post("/v1/test/unlisted", (c) => sendError(c, "conflict"));
		return (path: string, headers: Record<string, string>) =>
			app.request(path, { method: "POST", headers });
	}

	it("writes events and cannot write revenue", async () => {
		const keys = fakeKeyStore();
		const call = gated(keys);
		const ingest = await testKey(keys, { scopes: ["ingest"] });
		expect((await call("/v1/test/events", ingest.headers)).status).toBe(200);
		const revenue = await call("/v1/test/revenue", ingest.headers);
		expect(revenue.status).toBe(403);
		const all = await testKey(keys, { scopes: ["ingest", "read", "manage"] });
		expect((await call("/v1/test/revenue", all.headers)).status).toBe(403);
	});

	it("is kept apart the other way too, and a route with no rule refuses every key", async () => {
		const keys = fakeKeyStore();
		const call = gated(keys);
		const revenue = await testKey(keys, { scopes: ["revenue"] });
		expect((await call("/v1/test/revenue", revenue.headers)).status).toBe(200);
		expect((await call("/v1/test/events", revenue.headers)).status).toBe(403);
		const every = await testKey(keys, {
			scopes: ["ingest", "revenue", "read", "manage"],
		});
		expect((await call("/v1/test/unlisted", every.headers)).status).toBe(403);
	});
});

describe("a key restricted to one site", () => {
	it("gets only its own site from the summary, and the totals count that site only", async () => {
		const app = await boot();
		const key = await testKey(app.keys, { scopes: ["read"], siteId: app.a.id });
		const res = await app.call("GET", "/v1/sites/summary", key.headers);
		expect(res.status).toBe(200);
		const body = json(res);
		expect(body.sites.map((s: { id: string }) => s.id)).toEqual([app.a.id]);
		expect(body.sites[0].revenue.last_24h).toEqual([
			{ currency: "USD", net_minor: 5, minor_unit_digits: 2 },
		]);
		expect(body.totals.pageviews).toBe(5);
		// The store was asked for that one site and no other.
		expect(app.store.asked.at(-1)).toEqual([app.a.id]);
		const owner = json(
			await app.call("GET", "/v1/sites/summary", app.session.headers),
		);
		expect(owner.totals.pageviews).toBe(12);
	});

	it("gets 404 for another site from a site route and the query routes, and its own site answers", async () => {
		const app = await boot();
		const key = await testKey(app.keys, { scopes: ["read"], siteId: app.a.id });
		expect(
			(await app.call("GET", `/v1/sites/${app.a.id}`, key.headers)).status,
		).toBe(200);
		const reads: [string, string, unknown][] = [
			["GET", `/v1/sites/${app.b.id}`, undefined],
			["GET", `/v1/sites/${app.b.id.toUpperCase()}`, undefined],
			["POST", `/v1/sites/${app.b.id}/query/totals`, query],
			["POST", `/v1/sites/${app.b.id}/query/timeseries`, query],
			[
				"POST",
				`/v1/sites/${app.b.id}/query/breakdown`,
				{ ...query, dimension: "page" },
			],
			["GET", `/v1/sites/${app.b.id}/query/live`, undefined],
			[
				"POST",
				`/v1/sites/${app.b.id}/query/actors`,
				{ range: { preset: "7d" } },
			],
			[
				"POST",
				`/v1/sites/${app.b.id}/query/journey`,
				{ type: "user", actor: "u-alice" },
			],
			["GET", `/v1/sites/${randomUUID()}`, undefined],
		];
		for (const [method, path, body] of reads) {
			const res = await app.call(method, path, key.headers, body);
			expect(res.status, `${method} ${path}`).toBe(404);
			expect(code(res)).toBe("not_found");
		}
		const listed = json(await app.call("GET", "/v1/sites", key.headers));
		expect(listed.sites.map((s: { id: string }) => s.id)).toEqual([app.a.id]);
	});

	it("may not pin another site, and pins its own", async () => {
		const app = await boot();
		const key = await testKey(app.keys, {
			scopes: ["read", "manage"],
			siteId: app.a.id,
		});
		for (const method of ["PUT", "DELETE", "POST"]) {
			const res = await app.call(
				method,
				`/v1/sites/${app.b.id}/pin`,
				key.headers,
				method === "POST" ? { pinned: true } : undefined,
			);
			expect(res.status, method).toBe(404);
		}
		expect(app.b.pinnedAt).toBeNull();
		const own = await app.call("PUT", `/v1/sites/${app.a.id}/pin`, key.headers);
		expect(own.status).toBe(200);
		expect(app.a.pinnedAt).not.toBeNull();
		// The method a form has (#147), with the key and no CSRF token.
		const off = await app.call(
			"POST",
			`/v1/sites/${app.a.id}/pin`,
			key.headers,
			{ pinned: false },
		);
		expect(off.status).toBe(200);
		expect(app.a.pinnedAt).toBeNull();
	});

	it("with manage cannot create a site, list another, change another or rotate another's identify secret", async () => {
		const app = await boot();
		const key = await testKey(app.keys, {
			scopes: ["read", "manage"],
			siteId: app.a.id,
		});
		const created = await app.call("POST", "/v1/sites", key.headers, {
			name: "New",
			slug: "new",
			hostnames: ["new.example.test"],
		});
		expect(created.status).toBe(403);
		expect(app.sites.sites).toHaveLength(2);
		const listed = json(
			await app.call("GET", "/v1/sites?include_archived=true", key.headers),
		);
		expect(listed.sites.map((s: { id: string }) => s.id)).toEqual([app.a.id]);
		const changed = await app.call(
			"PATCH",
			`/v1/sites/${app.b.id}`,
			key.headers,
			{
				name: "Taken",
				archived: true,
			},
		);
		expect(changed.status).toBe(404);
		expect(app.b.name).toBe("Site B");
		expect(app.b.archivedAt).toBeNull();
		const secret = await app.call(
			"POST",
			`/v1/sites/${app.b.id}/identify-secret`,
			key.headers,
		);
		expect(secret.status).toBe(404);
		expect(app.keys.secrets.has(app.b.id)).toBe(false);
		const own = await app.call("PATCH", `/v1/sites/${app.a.id}`, key.headers, {
			name: "Own",
		});
		expect(own.status).toBe(200);
	});

	it("lists, and revokes, only the keys of its own site", async () => {
		const app = await boot();
		const mine = await testKey(app.keys, {
			scopes: ["read", "manage"],
			siteId: app.a.id,
		});
		const other = await testKey(app.keys, {
			scopes: ["read"],
			siteId: app.b.id,
		});
		const wide = await testKey(app.keys, { scopes: ["read"] });
		const listed = json(await app.call("GET", "/v1/keys", mine.headers));
		expect(listed.keys.map((k: { id: string }) => k.id)).toEqual([mine.id]);
		for (const id of [other.id, wide.id]) {
			const res = await app.call("DELETE", `/v1/keys/${id}`, mine.headers);
			expect(res.status).toBe(404);
			expect(app.keys.keys.get(id)?.revokedAt).toBeNull();
		}
	});
});

describe("a key that makes a key", () => {
	it("cannot give the new key a scope it does not hold", async () => {
		const app = await boot();
		const key = await testKey(app.keys, { scopes: ["manage"] });
		for (const scopes of [["manage", "read"], ["revenue"], ["ingest"]]) {
			const res = await app.call("POST", "/v1/keys", key.headers, {
				name: "Wider",
				scopes,
			});
			expect(res.status, scopes.join()).toBe(403);
		}
		expect(app.keys.keys.size).toBe(1);
		const same = await app.call("POST", "/v1/keys", key.headers, {
			name: "Same",
			scopes: ["manage"],
		});
		expect(same.status).toBe(201);
	});

	it("restricted to a site, cannot make a key for every site or for another site, and can for its own", async () => {
		const app = await boot();
		const key = await testKey(app.keys, {
			scopes: ["read", "manage"],
			siteId: app.a.id,
		});
		const wide = await app.call("POST", "/v1/keys", key.headers, {
			name: "Every site",
			scopes: ["read"],
		});
		expect(wide.status).toBe(403);
		const other = await app.call("POST", "/v1/keys", key.headers, {
			name: "Site B",
			scopes: ["read"],
			site_id: app.b.id,
		});
		expect(other.status).toBe(404);
		expect(app.keys.keys.size).toBe(1);
		const own = await app.call("POST", "/v1/keys", key.headers, {
			name: "Narrow",
			scopes: ["read"],
			site_id: app.a.id,
		});
		expect(own.status).toBe(201);
		const made = json(own);
		const reads = await app.call("GET", `/v1/sites/${app.b.id}`, {
			authorization: `Bearer ${made.key}`,
		});
		expect(reads.status).toBe(404);
	});
});

describe("the identify secret", () => {
	it("is made and rotated, shown once, and kept sealed under the environment key", async () => {
		const app = await boot();
		const path = `/v1/sites/${app.a.id}/identify-secret`;
		const first = await app.call("POST", path, app.session.headers);
		expect(first.status, first.body.toString()).toBe(200);
		expect(first.headers["cache-control"]).toBe("no-store");
		const one = json(first);
		expect(Object.keys(one).sort()).toEqual([
			"previous_valid_until",
			"replaced",
			"rotated_at",
			"secret",
			"site_id",
		]);
		expect(one.secret).toMatch(/^mmis_[A-Za-z0-9_-]{43}$/);
		expect(one.replaced).toBe(false);
		expect(one.previous_valid_until).toBeNull();
		const sealed = app.keys.secrets.get(app.a.id);
		if (sealed === undefined) throw new Error("not stored");
		expect(sealed.ciphertext.toString("utf8")).not.toContain(one.secret);
		// A box made again from the same environment key opens it, as after a restart.
		expect(createSecretBox(app.encryptionKey).open(sealed, app.a.id)).toBe(
			one.secret,
		);
		const second = json(await app.call("POST", path, app.session.headers));
		expect(second.secret).not.toBe(one.secret);
		expect(second.replaced).toBe(true);
		// The secret it replaced checks a proof for 24 hours more (#83).
		expect(
			Date.parse(second.previous_valid_until) - Date.parse(second.rotated_at),
		).toBe(24 * 60 * 60 * 1000);
		const now = app.keys.secrets.get(app.a.id);
		if (now === undefined) throw new Error("not stored");
		expect(createSecretBox(app.encryptionKey).open(now, app.a.id)).toBe(
			second.secret,
		);
		// It is in no other answer.
		for (const [method, p] of [
			["GET", `/v1/sites/${app.a.id}`],
			["GET", "/v1/sites"],
			["GET", "/v1/sites/summary"],
			["GET", "/v1/keys"],
		] as const) {
			const text = (
				await app.call(method, p, app.session.headers)
			).body.toString();
			expect(text).not.toContain(second.secret);
			expect(text).not.toContain(one.secret);
		}
		const missing = await app.call(
			"POST",
			`/v1/sites/${randomUUID()}/identify-secret`,
			app.session.headers,
		);
		expect(missing.status).toBe(404);
	});

	it("drops the previous secret at once when the rotation asks, and keeps it by default (review of #83)", async () => {
		const app = await boot();
		const path = `/v1/sites/${app.a.id}/identify-secret`;
		expect((await app.call("POST", path, app.session.headers)).status).toBe(
			200,
		);
		const kept = json(
			await app.call("POST", `${path}?previous=keep`, app.session.headers),
		);
		expect(kept.previous_valid_until).not.toBeNull();
		expect(app.keys.secrets.get(app.a.id)?.previous).not.toBeNull();
		const dropped = await app.call(
			"POST",
			`${path}?previous=drop`,
			app.session.headers,
		);
		expect(dropped.status, dropped.body.toString()).toBe(200);
		const answer = json(dropped);
		expect(answer.replaced).toBe(true);
		expect(answer.previous_valid_until).toBeNull();
		// Nothing but the new secret checks a proof now.
		expect(app.keys.secrets.get(app.a.id)?.previous).toBeNull();
		const wrong = await app.call(
			"POST",
			`${path}?previous=later`,
			app.session.headers,
		);
		expect(wrong.status).toBe(400);
		expect(wrong.body.toString()).not.toContain("later");
		// An empty JSON body, as callers sent before, is still taken.
		const empty = await app.call("POST", path, {
			...app.session.headers,
			"content-type": "application/json",
		});
		expect(empty.status, empty.body.toString()).toBe(200);
	});
});

/*
 * The review round of #165. Each guard below was written before its code and
 * broken once on purpose. The pull request has the excerpts.
 */

describe("a key restricted to a site and its own slug and host names", () => {
	it("cannot change them, and gets the same 403 whether the value is taken or free", async () => {
		const app = await boot();
		const key = await testKey(app.keys, {
			scopes: ["read", "manage"],
			siteId: app.a.id,
		});
		const path = `/v1/sites/${app.a.id}`;
		const answers = [];
		for (const body of [
			{ slug: "site-b" },
			{ slug: "free-slug" },
			{ hostnames: ["b.example.test"] },
			{ hostnames: ["free.example.test"] },
			{ name: "Renamed", slug: "site-a" },
		]) {
			const res = await app.call("PATCH", path, key.headers, body);
			expect(res.status, JSON.stringify(body)).toBe(403);
			answers.push(JSON.stringify(sameAnswer(res)));
		}
		expect(new Set(answers).size).toBe(1);
		expect(app.a.slug).toBe("site-a");
		expect(app.a.hostnames).toEqual(["a.example.test"]);
		expect(app.a.name).toBe("Site A");
		const named = await app.call("PATCH", path, key.headers, {
			name: "Own name",
			settings: { allowed_params: ["plan"] },
		});
		expect(named.status, named.body.toString()).toBe(200);
	});

	it("is left to the owner and to a key for every site", async () => {
		const app = await boot();
		const wide = await testKey(app.keys, { scopes: ["manage"] });
		const byKey = await app.call(
			"PATCH",
			`/v1/sites/${app.a.id}`,
			wide.headers,
			{
				slug: "a-new",
				hostnames: ["a-new.example.test"],
			},
		);
		expect(byKey.status, byKey.body.toString()).toBe(200);
		const taken = await app.call(
			"PATCH",
			`/v1/sites/${app.a.id}`,
			wide.headers,
			{
				slug: "site-b",
			},
		);
		expect(taken.status).toBe(409);
		const byOwner = await app.call(
			"PATCH",
			`/v1/sites/${app.b.id}`,
			app.session.headers,
			{ slug: "b-new" },
		);
		expect(byOwner.status).toBe(200);
	});
});

describe("revoking a key that made keys", () => {
	/** The owner makes the first key over HTTP, and each key makes the next. */
	async function chain(app: Awaited<ReturnType<typeof boot>>) {
		const make = async (headers: Record<string, string>, name: string) => {
			const res = await app.call("POST", "/v1/keys", headers, {
				name,
				scopes: ["read", "manage"],
			});
			expect(res.status, res.body.toString()).toBe(201);
			const made = json(res) as { id: string; key: string };
			return { id: made.id, headers: { authorization: `Bearer ${made.key}` } };
		};
		const top = await make(app.session.headers, "Top");
		const middle = await make(top.headers, "Middle");
		const bottom = await make(middle.headers, "Bottom");
		return { top, middle, bottom };
	}

	it("shows who made each key in the list", async () => {
		const app = await boot();
		const { top, middle, bottom } = await chain(app);
		const listed = json(await app.call("GET", "/v1/keys", app.session.headers))
			.keys as { id: string; created_by_key_id: string | null }[];
		const by = Object.fromEntries(
			listed.map((k) => [k.id, k.created_by_key_id]),
		);
		expect(by).toEqual({
			[top.id]: null,
			[middle.id]: top.id,
			[bottom.id]: middle.id,
		});
	});

	it("revokes every key below it from the top, and says how many", async () => {
		const app = await boot();
		const { top, middle, bottom } = await chain(app);
		const res = await app.call(
			"DELETE",
			`/v1/keys/${top.id}`,
			app.session.headers,
		);
		expect(res.status, res.body.toString()).toBe(200);
		expect(json(res).revoked_count).toBe(3);
		for (const key of [top, middle, bottom]) {
			expect((await app.call("GET", "/v1/sites", key.headers)).status).toBe(
				401,
			);
		}
		const again = await app.call(
			"DELETE",
			`/v1/keys/${top.id}`,
			app.session.headers,
		);
		expect(json(again).revoked_count).toBe(0);
	});

	it("revokes from the middle down and leaves the key above it", async () => {
		const app = await boot();
		const { top, middle, bottom } = await chain(app);
		const res = await app.call("DELETE", `/v1/keys/${middle.id}`, top.headers);
		expect(res.status, res.body.toString()).toBe(200);
		expect(json(res).revoked_count).toBe(2);
		expect((await app.call("GET", "/v1/sites", top.headers)).status).toBe(200);
		expect((await app.call("GET", "/v1/sites", middle.headers)).status).toBe(
			401,
		);
		expect((await app.call("GET", "/v1/sites", bottom.headers)).status).toBe(
			401,
		);
	});
});

describe("a key that revokes a key", () => {
	it("cannot revoke a key wider than itself, and the owner can", async () => {
		const app = await boot();
		const manage = await testKey(app.keys, { scopes: ["manage"] });
		const wider = await testKey(app.keys, { scopes: ["read", "manage"] });
		const same = await testKey(app.keys, { scopes: ["manage"] });
		const refused = await app.call(
			"DELETE",
			`/v1/keys/${wider.id}`,
			manage.headers,
		);
		expect(refused.status).toBe(403);
		expect(code(refused)).toBe("forbidden");
		expect(app.keys.keys.get(wider.id)?.revokedAt).toBeNull();
		expect(
			(await app.call("DELETE", `/v1/keys/${same.id}`, manage.headers)).status,
		).toBe(200);
		expect(
			(await app.call("DELETE", `/v1/keys/${wider.id}`, app.session.headers))
				.status,
		).toBe(200);
	});

	it("restricted to a site, cannot revoke a wider key of its own site", async () => {
		const app = await boot();
		const mine = await testKey(app.keys, {
			scopes: ["manage"],
			siteId: app.a.id,
		});
		const wider = await testKey(app.keys, {
			scopes: ["read", "manage"],
			siteId: app.a.id,
		});
		const res = await app.call("DELETE", `/v1/keys/${wider.id}`, mine.headers);
		expect(res.status).toBe(403);
		expect(app.keys.keys.get(wider.id)?.revokedAt).toBeNull();
	});
});

describe("the list of keys", () => {
	it("needs manage, so a read key gets 403 and a manage key lists", async () => {
		const app = await boot();
		const read = await testKey(app.keys, { scopes: ["read"] });
		const manage = await testKey(app.keys, { scopes: ["manage"] });
		const refused = await app.call("GET", "/v1/keys", read.headers);
		expect(refused.status).toBe(403);
		const listed = await app.call("GET", "/v1/keys", manage.headers);
		expect(listed.status).toBe(200);
		expect(json(listed).keys).toHaveLength(2);
	});
});

describe("an Authorization header that is not an API key", () => {
	it("leaves a form sign-out with a valid cookie and a Basic header to the cookie", async () => {
		const app = await boot();
		const res = await get(app.port, "/v1/auth/sign-out", {
			method: "POST",
			headers: {
				cookie: app.session.cookie,
				authorization: `Basic ${Buffer.from("proxy:pass").toString("base64")}`,
				"content-type": "application/x-www-form-urlencoded",
				"sec-fetch-site": "same-origin",
			},
			body: new URLSearchParams({ csrf_token: app.session.csrf }).toString(),
		});
		expect(res.status, res.body.toString()).toBe(303);
		expect(res.headers.location).toBe("/sign-in");
		const after = await app.call("GET", "/v1/sites", {
			cookie: app.session.cookie,
		});
		expect(after.status).toBe(401);
	});

	it("still refuses a cookie with a bad key, because Bearer mmk_ is decided by the key alone", async () => {
		const app = await boot();
		const res = await app.call("GET", "/v1/sites", {
			cookie: app.session.cookie,
			authorization: `Bearer mmk_${newApiKey().id}_x`,
		});
		expect(res.status).toBe(401);
	});

	it("lets the cookie decide with a Bearer value that is not an API key, CSRF token included", async () => {
		const app = await boot();
		const other = { authorization: "Bearer something-else" };
		const read = await app.call("GET", "/v1/sites", {
			cookie: app.session.cookie,
			...other,
		});
		expect(read.status).toBe(200);
		const write = await app.call(
			"POST",
			"/v1/sites",
			{ cookie: app.session.cookie, ...other },
			{ name: "N", slug: "n", hostnames: ["n.example.test"] },
		);
		expect(write.status).toBe(403);
		const signedWrite = await app.call(
			"POST",
			"/v1/sites",
			{ ...app.session.headers, ...other },
			{ name: "N", slug: "n", hostnames: ["n.example.test"] },
		);
		expect(signedWrite.status).toBe(201);
	});
});

describe("the last-used time", () => {
	it("is written beside the request, so a write that fails still serves it, and the failure is logged by class only", async () => {
		const keys = fakeKeyStore();
		class StoreDown extends Error {
			code = "57P01";
		}
		keys.markKeyUsed = async () => {
			throw new StoreDown("down");
		};
		const { logger, lines } = captureLogger();
		const app = await boot({ keys, logger });
		const key = await testKey(keys, { scopes: ["read"] });
		const res = await app.call("GET", "/v1/sites", key.headers);
		expect(res.status).toBe(200);
		await new Promise((resolve) => setTimeout(resolve, 20));
		const failed = lines
			.map((line) => JSON.parse(line))
			.filter((entry) => entry.event === "key_used_write_failed");
		expect(failed).toHaveLength(1);
		expect(failed[0]).toMatchObject({
			level: "warn",
			error_class: "StoreDown",
			error_code: "57P01",
		});
		expect(lines.join("\n")).not.toContain(key.key);
		expect(lines.join("\n")).not.toContain(key.id);
	});
});

describe("a key's name", () => {
	it("refuses format characters such as a bidi override, as it refuses control characters", async () => {
		const app = await boot();
		for (const name of ["evil\u202Etxt", "zero\u200Bwidth", "bell\u0007"]) {
			const res = await app.call("POST", "/v1/keys", app.session.headers, {
				name,
				scopes: ["read"],
			});
			expect(res.status, JSON.stringify(name)).toBe(400);
		}
		expect(app.keys.keys.size).toBe(0);
	});
});
