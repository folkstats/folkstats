import { OpenAPIHono } from "@hono/zod-openapi";
import { describe, expect, it } from "vitest";
import { type App, type AppEnv, createApp } from "../app.js";
import { buildOpenApiDocument } from "../openapi.js";
import { fakeKeyStore, testKey, testOptions } from "../test-helpers.js";
import { keyRuleFor, newApiKey } from "./keys.js";
import { isSignedV1, PUBLIC_V1, SIGNED_V1 } from "./routes.js";

/**
 * The route walk (#47). It reads every route under /v1 from two places, the
 * OpenAPI document and the app's own route table, and calls each one with no
 * cookie. Every route that is not on the public list must answer 401. A
 * route added later is in at least one of the two lists, so it is called
 * too and cannot skip the gate unnoticed.
 *
 * Since #55 it walks twice more with an API key: once with a key that is not
 * live, where every route must answer 401, and once with a live key that
 * holds only `ingest`, where every route but the ones that take it must
 * answer 403. A route that skips the gate fails both. Since #73
 * `POST /v1/events` takes `ingest`, since #83 `POST /v1/identify` and since
 * #89 `POST /v1/page-requests`, and a live key with every other scope gets
 * 403 there. A `revenue` key alone can post revenue (#14) and replace daily
 * sales (#406). It gets 403 on every other protected route.
 *
 * Provider webhooks form a third group. Their signatures gate all deliveries.
 * They are on `SIGNED_V1`, skipped by the walks above, and walked on its
 * own: with no cookie, a bad key and a live key of every scope it answers 400
 * to a request with no signature.
 */

type Doc = {
	paths: Record<string, Record<string, { responses: Record<string, unknown> }>>;
};

const ID = "00000000-0000-4000-8000-000000000001";
const fill = (path: string) =>
	path.replace(/\{[^}]+\}/g, ID).replace(/:[A-Za-z_]+/g, ID);

/** Every method and path under /v1, from the document and the route table. */
function v1Routes(
	app: App | OpenAPIHono<AppEnv>,
	doc: Doc,
): [string, string][] {
	const seen = new Map<string, [string, string]>();
	for (const [path, methods] of Object.entries(doc.paths)) {
		if (!path.startsWith("/v1/")) continue;
		for (const method of Object.keys(methods)) {
			const pair: [string, string] = [method.toUpperCase(), fill(path)];
			seen.set(pair.join(" "), pair);
		}
	}
	for (const route of app.routes) {
		// A middleware is registered for every method. It is not a route.
		if (route.method === "ALL") continue;
		if (!route.path.startsWith("/v1/")) continue;
		const pair: [string, string] = [route.method, fill(route.path)];
		seen.set(pair.join(" "), pair);
	}
	return [...seen.values()];
}

/** The routes that take the `ingest` scope (#73, #83, #89). */
const INGEST_ROUTES = [
	"POST /v1/events",
	"POST /v1/identify",
	"POST /v1/page-requests",
];
/** The routes that take the `revenue` scope (#14, #406). */
const REVENUE_ROUTES = ["POST /v1/revenue", `PUT /v1/sites/${ID}/daily-sales`];

const isPublic = (method: string, path: string) =>
	PUBLIC_V1.some(([m, p]) => m === method && p === path) ||
	isSignedV1(method, path);

/** The routes that answer anything but `expected`, without a cookie and with `extra` headers, and are not public. */
async function walk(
	app: App | OpenAPIHono<AppEnv>,
	doc: Doc,
	extra: Record<string, string> = {},
	expected = 401,
	skip: readonly string[] = [],
): Promise<string[]> {
	const open: string[] = [];
	for (const [method, path] of v1Routes(app, doc)) {
		if (isPublic(method, path)) continue;
		if (skip.includes(`${method} ${path}`)) continue;
		const res = await app.request(
			path,
			{
				method,
				headers: {
					"content-type": "application/json",
					host: "127.0.0.1",
					...extra,
				},
				...(method === "GET" || method === "HEAD" ? {} : { body: "{}" }),
			},
			{
				incoming: { url: path, socket: { remoteAddress: "127.0.0.1" } },
				outgoing: {},
			},
		);
		if (res.status !== expected)
			open.push(`${method} ${path} answered ${res.status}`);
	}
	return open;
}

const app = () =>
	createApp(testOptions({ dashboardOrigin: "http://127.0.0.1:9" }));
const doc = buildOpenApiDocument() as Doc;

describe("the route walk", () => {
	it("clears the Google callback URL on a browser return after sign-out", async () => {
		const path = "/v1/search-console/oauth/callback?code=private&state=unused";
		const response = await app().request(
			path,
			{
				headers: {
					host: "127.0.0.1",
					"sec-fetch-mode": "navigate",
					accept: "text/html",
				},
			},
			{
				incoming: { url: path, socket: { remoteAddress: "127.0.0.1" } },
				outgoing: {},
			},
		);
		expect(response.status).toBe(303);
		expect(response.headers.get("location")).toBe("/sign-in");
		expect(response.headers.get("cache-control")).toContain("no-store");
		expect(response.headers.get("referrer-policy")).toBe("no-referrer");
	});
	it("keeps a rejected OAuth return private before it reaches the handler", async () => {
		const path = "/v1/search-console/oauth/callback?code=private&state=unused";
		const response = await app().request(
			path,
			{ headers: { host: "127.0.0.1" } },
			{
				incoming: { url: path, socket: { remoteAddress: "127.0.0.1" } },
				outgoing: {},
			},
		);
		expect(response.status).toBe(401);
		expect(response.headers.get("cache-control")).toContain("no-store");
		expect(response.headers.get("referrer-policy")).toBe("no-referrer");
		expect(await response.text()).not.toContain("private");
	});
	it("finds the routes of the document and of the route table, and more than a handful", () => {
		const routes = v1Routes(app(), doc).map((pair) => pair.join(" "));
		expect(routes.length).toBeGreaterThanOrEqual(15);
		for (const route of [
			"GET /v1/sites",
			"POST /v1/sites",
			`PATCH /v1/sites/${ID}`,
			`PUT /v1/sites/${ID}/pin`,
			`DELETE /v1/sites/${ID}/pin`,
			`POST /v1/sites/${ID}/pin`,
			`POST /v1/sites/${ID}/query/totals`,
			"GET /v1/sites/summary",
			"POST /v1/auth/sign-out",
			"GET /v1/auth/session",
			"GET /v1/claim",
			"POST /v1/claim",
			"POST /v1/auth/sign-in",
			"GET /v1/keys",
			"POST /v1/keys",
			`DELETE /v1/keys/${ID}`,
			`POST /v1/sites/${ID}/identify-secret`,
			"POST /v1/events",
			"POST /v1/identify",
			"POST /v1/page-requests",
			"POST /v1/revenue",
		]) {
			expect(routes).toContain(route);
		}
		console.log(`route walk: ${routes.length} method and path pairs under /v1`);
	});

	it("gets 401 from every /v1 route without a cookie, except the public ones", async () => {
		expect(await walk(app(), doc)).toEqual([]);
	});

	it("allows only POST at the exact Stripe and Polar webhook depths", () => {
		expect(SIGNED_V1.map(([m, p]) => `${m} ${p.source}`)).toEqual([
			"POST ^\\/v1\\/integrations\\/stripe\\/[^/]+$",
			"POST ^\\/v1\\/integrations\\/polar\\/[^/]+\\/[^/]+$",
		]);
		expect(isSignedV1("POST", `/v1/integrations/stripe/${ID}`)).toBe(true);
		expect(isSignedV1("GET", `/v1/integrations/stripe/${ID}`)).toBe(false);
		expect(isSignedV1("POST", "/v1/integrations/stripe")).toBe(false);
		expect(isSignedV1("POST", "/v1/integrations/stripe/")).toBe(false);
		expect(isSignedV1("POST", `/v1/integrations/stripe/${ID}/x`)).toBe(false);
		expect(isSignedV1("POST", `/v1/sites/${ID}`)).toBe(false);
		const signed = v1Routes(app(), doc)
			.filter(([m, p]) => isSignedV1(m, p))
			.map((pair) => pair.join(" "));
		expect(signed.sort()).toEqual([
			`POST /v1/integrations/polar/${ID}/${ID}`,
			`POST /v1/integrations/stripe/${ID}`,
		]);
		const path = `/v1/integrations/polar/${ID}`;
		expect(isSignedV1("POST", path)).toBe(false);
		expect(isSignedV1("GET", `${path}/live`)).toBe(false);
		expect(isSignedV1("POST", `${path}/live/x`)).toBe(false);
	});

	it("gets 400 from the signed route without a signature, with no cookie, a bad key or a live key of every scope", async () => {
		const keys = fakeKeyStore();
		const live = await testKey(keys, {
			scopes: ["ingest", "revenue", "read", "manage"],
		});
		const withKeys = createApp(
			testOptions({ dashboardOrigin: "http://127.0.0.1:9", keys }),
		);
		const signedOnly = async (extra: Record<string, string>) => {
			const answers: number[] = [];
			for (const [method, path] of v1Routes(withKeys, doc)) {
				if (!isSignedV1(method, path)) continue;
				const res = await withKeys.request(
					path,
					{
						method,
						headers: {
							"content-type": "application/json",
							host: "127.0.0.1",
							...extra,
						},
						body: "{}",
					},
					{
						incoming: { url: path, socket: { remoteAddress: "127.0.0.1" } },
						outgoing: {},
					},
				);
				answers.push(res.status);
			}
			return answers;
		};
		expect(await signedOnly({})).toEqual([400, 400]);
		expect(
			await signedOnly({ authorization: `Bearer ${newApiKey().key}` }),
		).toEqual([400, 400]);
		expect(await signedOnly(live.headers)).toEqual([400, 400]);
	});

	it("keeps the public list to the claim and the sign-in", () => {
		expect(PUBLIC_V1.map((pair) => pair.join(" "))).toEqual([
			"GET /v1/claim",
			"HEAD /v1/claim",
			"POST /v1/claim",
			"POST /v1/auth/sign-in",
		]);
	});

	it("documents the 401 and the 403 on every route the gate covers", () => {
		const missing: string[] = [];
		for (const [path, methods] of Object.entries(doc.paths)) {
			if (!path.startsWith("/v1/")) continue;
			for (const [method, operation] of Object.entries(methods)) {
				if (isPublic(method.toUpperCase(), path)) continue;
				if (!("401" in operation.responses)) missing.push(`${method} ${path}`);
				// A live key without the route's scope gets 403 on every one (#55).
				if (!("403" in operation.responses)) {
					missing.push(`${method} ${path} 403`);
				}
			}
		}
		expect(missing).toEqual([]);
	});

	it("answers 401 for a path under /v1 that has no route, so the gate comes first", async () => {
		const res = await app().request(
			"/v1/no-such-route",
			{ headers: { host: "127.0.0.1" } },
			{
				incoming: {
					url: "/v1/no-such-route",
					socket: { remoteAddress: "127.0.0.1" },
				},
				outgoing: {},
			},
		);
		expect(res.status).toBe(401);
	});

	it("catches a route added outside the gate", async () => {
		// A control. A route registered in front of the app, so the gate never
		// runs for it, is found by the route table and reported.
		const planted = new OpenAPIHono<AppEnv>();
		planted.get("/v1/planted", (c) => c.json({ open: true }, 200));
		planted.route("/", app());
		expect(await walk(planted, doc)).toEqual(["GET /v1/planted answered 200"]);
	});

	it("covers a route mounted on the app after the /v1 group, because the gate is on the whole prefix", async () => {
		const mounted = createApp(
			testOptions({
				dashboardOrigin: "http://127.0.0.1:9",
				mount: (a) => {
					a.get("/v1/mounted", (c) => c.json({ open: true }, 200));
				},
			}),
		);
		expect(await walk(mounted, doc)).toEqual([]);
	});

	it("gets 401 from every /v1 route with a key that is not live, except the public ones", async () => {
		const bad = { authorization: `Bearer ${newApiKey().key}` };
		expect(await walk(app(), doc, bad)).toEqual([]);
	});

	it("gets 403 from every /v1 route with a live key that holds only ingest, except the routes that take it", async () => {
		const keys = fakeKeyStore();
		const key = await testKey(keys, { scopes: ["ingest"] });
		const withKeys = createApp(
			testOptions({ dashboardOrigin: "http://127.0.0.1:9", keys }),
		);
		expect(await walk(withKeys, doc, key.headers, 403, INGEST_ROUTES)).toEqual(
			[],
		);
		// The skipped routes let the key in: an empty body is refused by the
		// schema, after the gate.
		expect(
			await walk(withKeys, doc, key.headers, 400, [
				...v1Routes(withKeys, doc)
					.map((pair) => pair.join(" "))
					.filter((pair) => !INGEST_ROUTES.includes(pair)),
			]),
		).toEqual([]);
	});

	it("gets 403 from the ingest routes with a live key that holds every other scope", async () => {
		const keys = fakeKeyStore();
		const key = await testKey(keys, {
			scopes: ["revenue", "read", "manage"],
		});
		const withKeys = createApp(
			testOptions({ dashboardOrigin: "http://127.0.0.1:9", keys }),
		);
		const others = v1Routes(withKeys, doc)
			.map((pair) => pair.join(" "))
			.filter((pair) => !INGEST_ROUTES.includes(pair));
		expect(await walk(withKeys, doc, key.headers, 403, others)).toEqual([]);
	});

	it("permits a site marker key only through the delivery gate (#449)", async () => {
		const keys = fakeKeyStore();
		const key = await testKey(keys, { scopes: ["markers"], siteId: ID });
		const withKeys = createApp(
			testOptions({ dashboardOrigin: "http://127.0.0.1:9", keys }),
		);
		const path = `POST /v1/sites/${ID}/markers/deliver`;
		const names = v1Routes(withKeys, doc).map((pair) => pair.join(" "));
		expect(names).toContain(path);
		expect(await walk(withKeys, doc, key.headers, 403, [path])).toEqual([]);
		expect(
			await walk(
				withKeys,
				doc,
				key.headers,
				400,
				names.filter((x) => x !== path),
			),
		).toEqual([]);
	});
	it("gets 403 from every /v1 route with a live key that holds only revenue, except the revenue routes", async () => {
		const keys = fakeKeyStore();
		const key = await testKey(keys, { scopes: ["revenue"] });
		const withKeys = createApp(
			testOptions({ dashboardOrigin: "http://127.0.0.1:9", keys }),
		);
		expect(await walk(withKeys, doc, key.headers, 403, REVENUE_ROUTES)).toEqual(
			[],
		);
		// Both revenue routes let the key in. An empty body is refused by the
		// schema, after the gate.
		expect(
			await walk(withKeys, doc, key.headers, 400, [
				...v1Routes(withKeys, doc)
					.map((pair) => pair.join(" "))
					.filter((pair) => !REVENUE_ROUTES.includes(pair)),
			]),
		).toEqual([]);
	});

	it("catches a route added outside the gate with a key too", async () => {
		const keys = fakeKeyStore();
		const key = await testKey(keys, { scopes: ["ingest"] });
		const planted = new OpenAPIHono<AppEnv>();
		planted.get("/v1/planted", (c) => c.json({ open: true }, 200));
		planted.route(
			"/",
			createApp(testOptions({ dashboardOrigin: "http://127.0.0.1:9", keys })),
		);
		expect(await walk(planted, doc, key.headers, 403, INGEST_ROUTES)).toEqual([
			"GET /v1/planted answered 200",
		]);
		expect(
			await walk(planted, doc, { authorization: `Bearer ${newApiKey().key}` }),
		).toEqual(["GET /v1/planted answered 200"]);
	});

	it("has a key rule for every gated route of the document, except owner-session actions, which no key reaches", () => {
		const NEVER_FOR_KEYS = [
			"GET /v1/search-console/oauth/callback",
			`GET /v1/sites/${ID}/search-console/oauth`,
			...["start", "confirm", "cancel"].map(
				(name) => `POST /v1/sites/${ID}/search-console/oauth/${name}`,
			),
			`GET /v1/email/sales/${ID}`,
			...["terms", "preview", "backfill", "refresh"].map(
				(name) => `POST /v1/sites/${ID}/search-console/${name}`,
			),
			`DELETE /v1/sites/${ID}/search-console/sync`,
			...["POST", "PUT", "DELETE"].map(
				(m) => `${m} /v1/sites/${ID}/search-console`,
			),
			"POST /v1/auth/sign-out",
			"GET /v1/auth/session",
			`POST /v1/sites/${ID}/traffic-override/decision`,
		];
		const missing: string[] = [];
		for (const [method, path] of v1Routes(app(), doc)) {
			if (isPublic(method, path)) continue;
			const pair = `${method} ${path}`;
			const rule = keyRuleFor(method, path);
			if (NEVER_FOR_KEYS.includes(pair)) {
				if (rule !== null) missing.push(`${pair} has a rule`);
			} else if (rule === null) {
				missing.push(`${pair} has no rule`);
			}
		}
		expect(missing).toEqual([]);
	});
});
