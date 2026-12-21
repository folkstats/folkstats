import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { buildOpenApiDocument } from "../openapi.js";
import { QueryBusyError, QueryTimeoutError } from "../store/event-store.js";
import {
	fakeKeyStore,
	fakeOwnerStore,
	fakeSiteStore,
	fakeStore,
	ownerSession,
	testKey,
	testOptions,
} from "../test-helpers.js";

/**
 * The two routes `doctor` reads (#97), with no database. What the statement
 * reads is the integration test's job. This file holds what the routes
 * decide: the three states of the migrations, the age of a host name that
 * never had an event, the scope and the site wall, and the time limit.
 * Each guard here was broken once on purpose, and the pull request says so.
 */

const NOW = new Date("2026-12-09T12:00:00.000Z");
const base = { timeZone: "UTC", baseCurrency: "USD" };

async function boot(
	options: {
		applied?: () => Promise<number[]>;
		latest?: Map<string, Date | null>;
		hostnameFails?: Error;
		invariants?: {
			sessions: number;
			eventVisitorMismatch: number;
			eventOutsideSession: number;
			eventWithoutSession: number;
			sessionWithoutEvents: number;
		};
		invariantsFail?: Error;
	} = {},
) {
	const sites = fakeSiteStore();
	const a = await sites.create({
		...base,
		slug: "a",
		name: "A",
		hostnames: ["a.test", "www.a.test"],
		settings: { stale_after_minutes: 60 },
	});
	const b = await sites.create({
		...base,
		slug: "b",
		name: "B",
		hostnames: ["b.test"],
		settings: {},
	});
	const store = fakeStore();
	const asked: { siteId: string; hostnames: string[] }[] = [];
	const invariantsAsked: { siteId: string }[] = [];
	Object.assign(store, {
		sessionInvariants: async (query: { siteId: string }) => {
			if (options.invariantsFail) throw options.invariantsFail;
			invariantsAsked.push(query);
			return (
				options.invariants ?? {
					sessions: 0,
					eventVisitorMismatch: 0,
					eventOutsideSession: 0,
					eventWithoutSession: 0,
					sessionWithoutEvents: 0,
				}
			);
		},
		hostnameActivity: async (query: {
			siteId: string;
			hostnames: string[];
		}) => {
			if (options.hostnameFails) throw options.hostnameFails;
			asked.push(query);
			return query.hostnames.map((hostname) => ({
				hostname,
				lastBrowserEventAt: options.latest?.get(hostname) ?? null,
			}));
		},
	});
	const owners = fakeOwnerStore();
	const keys = fakeKeyStore();
	const session = await ownerSession(owners);
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			store,
			sites,
			owners,
			keys,
			now: () => NOW,
			migrations: {
				carried: [1, 2, 3],
				applied: options.applied ?? (async () => [1, 2, 3]),
			},
		}),
	);
	const call = (path: string, headers: Record<string, string>) =>
		app.request(
			path,
			{ method: "GET", headers: { host: "127.0.0.1", ...headers } },
			{
				incoming: { url: path, socket: { remoteAddress: "127.0.0.1" } },
				outgoing: {},
			},
		);
	return { app, a, b, keys, session, call, asked, invariantsAsked };
}

const hostnamesPath = (id: string) => `/v1/sites/${id}/hostnames`;
const invariantsPath = (id: string) => `/v1/sites/${id}/invariants`;

describe("GET /v1/migrations", () => {
	it("says which migration the database has and which the server carries", async () => {
		const t = await boot();
		const res = await t.call("/v1/migrations", t.session.headers);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			server_latest: 3,
			database_latest: 3,
			missing: [],
			unknown: [],
		});
	});

	it("lists a migration the server carries and the database lacks, and one the database has and the server lacks", async () => {
		const t = await boot({ applied: async () => [1, 3, 9] });
		const res = await t.call("/v1/migrations", t.session.headers);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			server_latest: 3,
			database_latest: 9,
			missing: [2],
			unknown: [9],
		});
	});

	it("says null for a database with no migration at all, which is not zero", async () => {
		const t = await boot({ applied: async () => [] });
		const body = (await (
			await t.call("/v1/migrations", t.session.headers)
		).json()) as { database_latest: number | null; missing: number[] };
		expect(body.database_latest).toBeNull();
		expect(body.missing).toEqual([1, 2, 3]);
	});

	it("answers 500 with the fixed error and never the driver's text when the database does not answer", async () => {
		const t = await boot({
			applied: async () => {
				throw new Error("connect ECONNREFUSED 10.9.8.7:5432");
			},
		});
		const res = await t.call("/v1/migrations", t.session.headers);
		expect(res.status).toBe(500);
		expect(JSON.stringify(await res.json())).not.toContain("10.9.8.7");
	});
});

describe("GET /v1/sites/{id}/hostnames", () => {
	it("gives each host name its latest browser event, its age and its state", async () => {
		const t = await boot({
			latest: new Map([
				["a.test", new Date(NOW.getTime() - 30 * 60_000)],
				["www.a.test", new Date(NOW.getTime() - 3 * 3_600_000)],
			]),
		});
		const res = await t.call(hostnamesPath(t.a.id), t.session.headers);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			site_id: t.a.id,
			as_of: NOW.toISOString(),
			stale_after_minutes: 60,
			hostnames: [
				{
					hostname: "a.test",
					state: "fresh",
					last_event_at: "2026-12-09T11:30:00.000Z",
					age_seconds: 1800,
				},
				{
					hostname: "www.a.test",
					state: "stale",
					last_event_at: "2026-12-09T09:00:00.000Z",
					age_seconds: 10_800,
				},
			],
		});
		expect(t.asked).toEqual([
			{ siteId: t.a.id, hostnames: ["a.test", "www.a.test"] },
		]);
	});

	it("says never, with an age of null and not zero, for a host name with no browser event", async () => {
		const t = await boot();
		const body = (await (
			await t.call(hostnamesPath(t.b.id), t.session.headers)
		).json()) as {
			hostnames: {
				state: string;
				last_event_at: string | null;
				age_seconds: number | null;
			}[];
		};
		expect(body.hostnames).toEqual([
			{
				hostname: "b.test",
				state: "never",
				last_event_at: null,
				age_seconds: null,
			},
		]);
	});

	it("answers 504 query_timeout when the time limit runs out", async () => {
		const t = await boot({ hostnameFails: new QueryTimeoutError() });
		const res = await t.call(hostnamesPath(t.a.id), t.session.headers);
		expect(res.status).toBe(504);
		expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
			"query_timeout",
		);
	});

	it("answers 404 for a site that does not exist", async () => {
		const t = await boot();
		const res = await t.call(hostnamesPath(randomUUID()), t.session.headers);
		expect(res.status).toBe(404);
	});
});

describe("GET /v1/sites/{id}/invariants (#185)", () => {
	it("gives the four counts and the sessions read, for the one site asked", async () => {
		const t = await boot({
			invariants: {
				sessions: 40,
				eventVisitorMismatch: 1,
				eventOutsideSession: 2,
				eventWithoutSession: 3,
				sessionWithoutEvents: 4,
			},
		});
		const res = await t.call(invariantsPath(t.a.id), t.session.headers);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			site_id: t.a.id,
			as_of: NOW.toISOString(),
			sessions: 40,
			event_visitor_mismatch: 1,
			event_outside_session: 2,
			event_without_session: 3,
			session_without_events: 4,
		});
		expect(t.invariantsAsked).toEqual([{ siteId: t.a.id }]);
	});

	it("answers 504 query_timeout when the time limit runs out, with no count in the body", async () => {
		const t = await boot({ invariantsFail: new QueryTimeoutError() });
		const res = await t.call(invariantsPath(t.a.id), t.session.headers);
		expect(res.status).toBe(504);
		const body = (await res.json()) as Record<string, unknown>;
		expect((body.error as { code: string }).code).toBe("query_timeout");
		expect(Object.keys(body)).toEqual(["error"]);
	});

	it("answers 503 busy when no query connection is free", async () => {
		const t = await boot({ invariantsFail: new QueryBusyError() });
		const res = await t.call(invariantsPath(t.a.id), t.session.headers);
		expect(res.status).toBe(503);
	});

	it("answers 404 for a site that does not exist, and reads nothing", async () => {
		const t = await boot();
		const res = await t.call(invariantsPath(randomUUID()), t.session.headers);
		expect(res.status).toBe(404);
		expect(t.invariantsAsked).toEqual([]);
	});

	it("refuses a key without the read scope", async () => {
		const t = await boot();
		for (const scopes of [["ingest"], ["manage"], ["revenue"]] as const) {
			const key = await testKey(t.keys, { scopes: [...scopes] });
			const res = await t.call(invariantsPath(t.a.id), key.headers);
			expect(res.status, scopes.join()).toBe(403);
		}
		expect(t.invariantsAsked).toEqual([]);
	});

	it("lets a read key restricted to a site read its own site, and 404s another site without reading it", async () => {
		const t = await boot();
		const key = await testKey(t.keys, { scopes: ["read"], siteId: t.a.id });
		expect((await t.call(invariantsPath(t.a.id), key.headers)).status).toBe(
			200,
		);
		const other = await t.call(invariantsPath(t.b.id), key.headers);
		expect(other.status).toBe(404);
		expect(t.invariantsAsked.map((q) => q.siteId)).toEqual([t.a.id]);
		const every = await testKey(t.keys, { scopes: ["read"] });
		expect((await t.call(invariantsPath(t.b.id), every.headers)).status).toBe(
			200,
		);
	});

	it("is in the OpenAPI document with the 400, 401, 403, 404, 503 and 504", () => {
		const doc = buildOpenApiDocument() as {
			paths: Record<string, Record<string, { responses: object }>>;
		};
		const found = doc.paths["/v1/sites/{id}/invariants"]?.get?.responses ?? {};
		expect(Object.keys(found)).toEqual(
			expect.arrayContaining(["200", "400", "401", "403", "404", "503", "504"]),
		);
	});
});

describe("who may read them", () => {
	it("refuses a key without the read scope, on both routes", async () => {
		const t = await boot();
		for (const scopes of [["ingest"], ["manage"]] as const) {
			const key = await testKey(t.keys, { scopes: [...scopes] });
			for (const path of ["/v1/migrations", hostnamesPath(t.a.id)]) {
				const res = await t.call(path, key.headers);
				expect(res.status, `${scopes} ${path}`).toBe(403);
			}
		}
		expect(t.asked).toEqual([]);
	});

	it("lets a read key reach the host names of its own site and no other, and 404s the other site", async () => {
		const t = await boot();
		const key = await testKey(t.keys, { scopes: ["read"], siteId: t.a.id });
		expect((await t.call(hostnamesPath(t.a.id), key.headers)).status).toBe(200);
		const other = await t.call(hostnamesPath(t.b.id), key.headers);
		expect(other.status).toBe(404);
		expect(t.asked.map((q) => q.siteId)).toEqual([t.a.id]);
	});

	it("refuses a key restricted to a site on the migrations, which belong to the install", async () => {
		const t = await boot();
		const key = await testKey(t.keys, { scopes: ["read"], siteId: t.a.id });
		expect((await t.call("/v1/migrations", key.headers)).status).toBe(403);
		const every = await testKey(t.keys, { scopes: ["read"] });
		expect((await t.call("/v1/migrations", every.headers)).status).toBe(200);
	});

	it("is in the OpenAPI document with the 401, the 403 and, for host names, the 404 and the 504", () => {
		const doc = buildOpenApiDocument() as {
			paths: Record<string, Record<string, { responses: object }>>;
		};
		const migrations = doc.paths["/v1/migrations"]?.get?.responses ?? {};
		expect(Object.keys(migrations)).toEqual(
			expect.arrayContaining(["200", "401", "403", "500"]),
		);
		const hosts = doc.paths["/v1/sites/{id}/hostnames"]?.get?.responses ?? {};
		expect(Object.keys(hosts)).toEqual(
			expect.arrayContaining(["200", "401", "403", "404", "503", "504"]),
		);
	});
});
