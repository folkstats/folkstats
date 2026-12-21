import type { DropReason } from "@folkstats/core";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { createTrustedProxies } from "./client-address.js";
import { createIngestLimiter, INGEST_LIMITS } from "./ingest-limits.js";
import type { SessionRecord } from "./store/event-store.js";
import {
	captureLogger,
	fakeSiteStore,
	fakeStore,
	testOptions,
} from "./test-helpers.js";
import {
	createVisitorResolver,
	type OpenSessionInput,
	type VisitorResolver,
} from "./visitors.js";

/**
 * `GET /api/event` (#54). It answers the visitor id and the session id of the
 * caller's open session, the ids the next event of that browser would get, so
 * a page can hand them to its own backend at checkout. The resolver is a
 * stand-in here, which returns one open session and records what it was
 * asked. That the ids are the next event's is in `ids.itest.ts`, on Postgres.
 */

const VISITOR = Buffer.from("00112233445566778899aabbccddeeff", "hex");
const SESSION_ID = "0b7c1c4e-8d0e-4f5c-9a3b-2c1d0e9f8a7b";
const AGENT = "PlantedAgent/5.4 (ids-route)";
const PEER = "203.0.113.54";
/** A first-party proxy the server trusts, such as a Next.js rewrite. */
const PROXY = "192.0.2.10";

function openSessionOf(siteId: string): SessionRecord {
	const at = new Date("2026-12-10T10:00:00.000Z");
	return {
		id: SESSION_ID,
		siteId,
		visitorId: VISITOR,
		startedAt: at,
		lastActivityAt: at,
		entryPage: "/",
		exitPage: "/",
		pageviews: 1,
		events: 1,
		source: null,
	};
}

async function setup(
	options: {
		settings?: { require_consent?: boolean | null; respect_gpc?: boolean };
		open?: boolean;
		limits?: typeof INGEST_LIMITS;
		/** The app's clock. Sessions follow the real clock whatever it says. */
		now?: () => Date;
		/** A real resolver in place of the stand-in. */
		realResolver?: boolean;
	} = {},
) {
	const sites = fakeSiteStore("extended");
	const store = fakeStore();
	const { logger, lines } = captureLogger();
	const base = { timeZone: "UTC", baseCurrency: "USD" };
	const a = await sites.create({
		...base,
		settings: options.settings ?? {},
		slug: "a",
		name: "A",
		hostnames: ["shop.test", "www.shop.test"],
	});
	const b = await sites.create({
		...base,
		settings: {},
		slug: "b",
		name: "B",
		hostnames: ["other.test"],
	});
	const old = await sites.create({
		...base,
		settings: {},
		slug: "old",
		name: "Old",
		hostnames: ["old.test"],
	});
	await sites.update(old.id, { archived: true });
	const asked: OpenSessionInput[] = [];
	const trusted = createTrustedProxies([PROXY]);
	const real = createVisitorResolver({ store, trusted });
	const visitors: VisitorResolver = options.realResolver
		? real
		: {
				...real,
				openSession: async (input) => {
					asked.push(input);
					return options.open === false ? null : openSessionOf(input.siteId);
				},
			};
	const notes: [string | null, DropReason][] = [];
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			sites,
			store,
			logger,
			visitors,
			// The name the server is reached by (#164). GET /api/event takes
			// only this Host, as /v1 does (review of #54).
			publicUrl: "https://stats.test",
			trustedProxies: trusted,
			...(options.now === undefined ? {} : { now: options.now }),
			drops: { note: (siteId, reason) => notes.push([siteId, reason]) },
			ingestLimiter: createIngestLimiter(
				options.limits ?? INGEST_LIMITS,
				() => 0,
			),
		}),
	);
	const ask = (
		query: string,
		headers: Record<string, string> = {},
		peer = PEER,
	) =>
		app.request(
			`/api/event${query}`,
			{
				method: "GET",
				headers: { host: "stats.test", "user-agent": AGENT, ...headers },
			},
			{
				incoming: {
					url: `/api/event${query}`,
					socket: { remoteAddress: peer },
				},
				outgoing: {},
			},
		);
	return { app, a, b, old, asked, ask, lines, notes };
}

const IDS = {
	ids: {
		visitor_id: "00112233445566778899aabbccddeeff",
		session_id: SESSION_ID,
	},
};

describe("GET /api/event", () => {
	it("answers the ids of the caller's open session, found from its own address and user agent", async () => {
		const t = await setup();
		const res = await t.ask(`?site=${t.a.siteKey}`);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual(IDS);
		expect(t.asked).toHaveLength(1);
		const input = t.asked[0] as OpenSessionInput;
		expect(input.siteId).toBe(t.a.id);
		expect("headers" in input.client && input.client.socketAddress).toBe(PEER);
		expect(
			"headers" in input.client && input.client.headers.get("user-agent"),
		).toBe(AGENT);
	});

	it("is never stored by a cache, and reflects nothing of the request", async () => {
		const t = await setup();
		const res = await t.ask(`?site=${t.a.siteKey}&consent=1`, {
			origin: "https://shop.test",
		});
		expect(res.headers.get("cache-control")).toBe("private, no-store");
		expect(res.headers.get("vary")).toMatch(/Origin/);
		const text = await res.text();
		for (const planted of [t.a.siteKey, AGENT, PEER]) {
			expect(text).not.toContain(planted);
			expect(t.lines.join("\n")).not.toContain(planted);
		}
		expect(t.lines.join("\n")).toContain('"route":"/api/event"');
	});

	it("answers null with no session open, and makes none", async () => {
		const t = await setup({ open: false });
		const res = await t.ask(`?site=${t.a.siteKey}`);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ids: null });
		expect(res.headers.get("cache-control")).toBe("private, no-store");
	});

	it("answers null for a key that names no site and for an archived site, the same as for no session", async () => {
		const t = await setup();
		for (const site of ["mm_nothing_here", t.old.siteKey]) {
			const res = await t.ask(`?site=${site}`);
			expect(res.status, site).toBe(200);
			expect(await res.json(), site).toEqual({ ids: null });
		}
		expect(t.asked).toEqual([]);
	});

	it("lets a page on one of the site's host names read the answer, and names the stored host in the header", async () => {
		const t = await setup();
		for (const origin of [
			"https://shop.test",
			"https://www.shop.test",
			"http://shop.test:8080",
			"https://SHOP.test",
		]) {
			const res = await t.ask(`?site=${t.a.siteKey}`, { origin });
			expect(await res.json(), origin).toEqual(IDS);
			expect(res.headers.get("access-control-allow-origin"), origin).toBe(
				origin.toLowerCase(),
			);
			expect(res.headers.get("access-control-allow-credentials")).toBeNull();
		}
	});

	it("answers null with no CORS header to an origin that is not on the named site's list, also when it is another site's", async () => {
		const t = await setup();
		for (const origin of [
			"https://other.test",
			"https://evil.test",
			"https://shop.test.evil.test",
			"null",
			"https://shop.test/path",
			"https://user@shop.test",
			"not an origin",
		]) {
			const res = await t.ask(`?site=${t.a.siteKey}`, { origin });
			expect(await res.json(), origin).toEqual({ ids: null });
			expect(res.headers.get("access-control-allow-origin"), origin).toBeNull();
		}
		expect(t.asked).toEqual([]);
	});

	it("with no Origin and not through a trusted proxy, answers only a request with no fetch metadata, a client that is not a browser", async () => {
		const t = await setup();
		const plain = await t.ask(`?site=${t.a.siteKey}`);
		expect(await plain.json()).toEqual(IDS);
		for (const value of [
			"same-origin",
			"cross-site",
			"same-site",
			"none",
			"x",
		]) {
			const res = await t.ask(`?site=${t.a.siteKey}`, {
				"sec-fetch-site": value,
			});
			expect(await res.json(), value).toEqual({ ids: null });
		}
		// A forwarded host from a peer that is not a trusted proxy is not read.
		const forged = await t.ask(`?site=${t.a.siteKey}`, {
			"sec-fetch-site": "same-origin",
			"x-forwarded-host": "shop.test",
		});
		expect(await forged.json()).toEqual({ ids: null });
		expect(t.asked).toHaveLength(1);
	});

	it("through a trusted proxy with no Origin, answers only when the forwarded host is on the named site's list, so a page on one site cannot read another site's ids", async () => {
		// More questions than one address's burst, so the limits decide nothing.
		const roomy = { perMinute: 600, burst: 100 };
		const t = await setup({
			limits: { ...INGEST_LIMITS, ids: { site: roomy, address: roomy } },
		});
		const viaProxy = (headers: Record<string, string>) =>
			t.ask(
				`?site=${t.a.siteKey}`,
				{ "x-forwarded-for": "198.51.100.77", ...headers },
				PROXY,
			);
		// The proof of the review: a page on site B, behind the same proxy,
		// names site A's key.
		const other = await viaProxy({
			"x-forwarded-host": "other.test",
			"sec-fetch-site": "same-origin",
		});
		expect(await other.json()).toEqual({ ids: null });
		expect(t.asked).toEqual([]);
		// Its mirror: the page on site A itself.
		for (const host of ["shop.test", "www.shop.test:3000", "SHOP.test."]) {
			const own = await viaProxy({
				"x-forwarded-host": host,
				"sec-fetch-site": "same-origin",
			});
			expect(await own.json(), host).toEqual(IDS);
		}
		const input = t.asked[0] as OpenSessionInput;
		expect("headers" in input.client && input.client.socketAddress).toBe(PROXY);
		// A forwarded host that is not one host, or a cross-site load, gets nothing.
		const refused: Record<string, string>[] = [
			{ "x-forwarded-host": "other.test, shop.test" },
			{ "x-forwarded-host": "shop.test, other.test" },
			{ "x-forwarded-host": "" },
			{ "x-forwarded-host": "shop.test/path" },
			{ "x-forwarded-host": "shop.test", "sec-fetch-site": "cross-site" },
			{ "sec-fetch-site": "same-origin" },
		];
		for (const headers of refused) {
			const res = await viaProxy(headers);
			expect(await res.json(), JSON.stringify(headers)).toEqual({
				ids: null,
			});
		}
		// Through the proxy with no forwarded host, no Origin and no fetch
		// metadata, as an old browser sends it (the reviewer's request), it
		// gets nothing. A client that is not a browser behind such a proxy loses
		// nothing it needs.
		expect(await (await viaProxy({})).json()).toEqual({ ids: null });
		expect(t.asked).toHaveLength(3);
	});

	it("counts a refusal of the operator's own setup as ids_setup_refused and a foreign page's as ids_origin_refused, for the named site, and answers the same (#268)", async () => {
		const t = await setup();
		const viaProxy = (headers: Record<string, string>) =>
			t.ask(
				`?site=${t.a.siteKey}`,
				{ "x-forwarded-for": "198.51.100.88", ...headers },
				PROXY,
			);
		// What a stranger's page, a translation proxy, an archive or a person
		// typing the address sends: another origin, a broken one, or a load
		// that is not the site's own fetch.
		const foreign = [
			await t.ask(`?site=${t.a.siteKey}`, { origin: "https://evil.test" }),
			await t.ask(`?site=${t.a.siteKey}`, { origin: "null" }),
			await t.ask(`?site=${t.a.siteKey}`, { "sec-fetch-site": "cross-site" }),
			await t.ask(`?site=${t.a.siteKey}`, { "sec-fetch-site": "same-site" }),
			await t.ask(`?site=${t.a.siteKey}`, { "sec-fetch-site": "none" }),
			await viaProxy({
				"x-forwarded-host": "shop.test",
				"sec-fetch-site": "cross-site",
			}),
		];
		// What only the operator's own setup makes: a first-party proxy the
		// server does not trust, whose page's same-origin fetch arrives with no
		// Origin, a trusted proxy that sends no forwarded host or the wrong one.
		const setupRefused = [
			await t.ask(`?site=${t.a.siteKey}`, { "sec-fetch-site": "same-origin" }),
			await viaProxy({ "x-forwarded-host": "other.test" }),
			await viaProxy({}),
		];
		for (const res of [...foreign, ...setupRefused]) {
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ ids: null });
		}
		// A name the server does not take, the 403.
		const host = await t.ask(`?site=${t.a.siteKey}`, { host: "evil.example" });
		expect(host.status).toBe(403);
		expect(t.notes).toEqual([
			...Array.from({ length: 6 }, () => [t.a.id, "ids_origin_refused"]),
			...Array.from({ length: 4 }, () => [t.a.id, "ids_setup_refused"]),
		]);
		// A key that names no site is counted for the install when its Host is
		// refused, and not counted for an origin, which no site's list can judge.
		t.notes.length = 0;
		const unknown = await t.ask("?site=mm_nothing_here", {
			host: "evil.example",
		});
		expect(unknown.status).toBe(403);
		await t.ask("?site=mm_nothing_here", { origin: "https://evil.test" });
		expect(t.notes).toEqual([[null, "ids_setup_refused"]]);
		// Consent and an answer with ids count nothing.
		t.notes.length = 0;
		await t.ask(`?site=${t.a.siteKey}`);
		expect(t.notes).toEqual([]);
		expect(t.asked).toHaveLength(1);
	});

	it("takes only the Host the server is reached by, as /v1 does, while POST /api/event takes any", async () => {
		const t = await setup();
		for (const host of [
			"evil.example",
			"shop.test",
			"stats.test.evil.example",
		]) {
			const res = await t.ask(`?site=${t.a.siteKey}`, { host });
			expect(res.status, host).toBe(403);
			expect(
				((await res.json()) as { error: { code: string } }).error.code,
			).toBe("forbidden");
		}
		expect(t.asked).toEqual([]);
		for (const host of [
			"stats.test",
			"stats.test:443",
			"127.0.0.1:3210",
			"localhost",
		]) {
			const res = await t.ask(`?site=${t.a.siteKey}`, { host });
			expect(await res.json(), host).toEqual(IDS);
		}
		const event = await t.app.request(
			"/api/event",
			{
				method: "POST",
				headers: {
					host: "evil.example",
					"content-type": "text/plain",
					"user-agent": AGENT,
				},
				body: JSON.stringify({
					site: t.a.siteKey,
					type: "pageview",
					url: "https://shop.test/",
				}),
			},
			{
				incoming: { url: "/api/event", socket: { remoteAddress: PEER } },
				outgoing: {},
			},
		);
		expect(event.status).toBe(202);
	});

	it("finds the session on the clock ingest uses, whatever clock the app was given", async () => {
		const t = await setup({
			realResolver: true,
			now: () => new Date("2031-06-01T12:00:00.000Z"),
		});
		const event = await t.app.request(
			"/api/event",
			{
				method: "POST",
				headers: {
					host: "stats.test",
					"content-type": "text/plain",
					"user-agent": AGENT,
				},
				body: JSON.stringify({
					site: t.a.siteKey,
					type: "pageview",
					url: "https://shop.test/",
				}),
			},
			{
				incoming: { url: "/api/event", socket: { remoteAddress: PEER } },
				outgoing: {},
			},
		);
		expect(event.status).toBe(202);
		const res = await t.ask(`?site=${t.a.siteKey}`);
		const body = (await res.json()) as { ids: unknown };
		expect(body.ids).not.toBeNull();
	});

	it("on a site that requires consent, answers ids only with the consent mark", async () => {
		const t = await setup({ settings: { require_consent: true } });
		const without = await t.ask(`?site=${t.a.siteKey}`);
		expect(await without.json()).toEqual({ ids: null });
		expect(t.asked).toEqual([]);
		const marked = await t.ask(`?site=${t.a.siteKey}&consent=1`);
		expect(await marked.json()).toEqual(IDS);
	});

	it("answers null to Global Privacy Control on a site that respects it, even with the consent mark, and ids when the site does not", async () => {
		const respects = await setup({ settings: { require_consent: true } });
		const res = await respects.ask(`?site=${respects.a.siteKey}&consent=1`, {
			"sec-gpc": "1",
		});
		expect(await res.json()).toEqual({ ids: null });
		expect(respects.asked).toEqual([]);
		const ignores = await setup({ settings: { respect_gpc: false } });
		const ok = await ignores.ask(`?site=${ignores.a.siteKey}`, {
			"sec-gpc": "1",
		});
		expect(await ok.json()).toEqual(IDS);
	});

	it("answers null past the address's bucket and past the site's, and counts each by its reason", async () => {
		const byAddress = await setup({
			limits: {
				...INGEST_LIMITS,
				ids: {
					site: { perMinute: 60, burst: 100 },
					address: { perMinute: 60, burst: 2 },
				},
			},
		});
		const answers = [];
		for (let i = 0; i < 4; i++) {
			answers.push(
				await (await byAddress.ask(`?site=${byAddress.a.siteKey}`)).json(),
			);
		}
		expect(answers).toEqual([IDS, IDS, { ids: null }, { ids: null }]);
		expect(byAddress.notes).toEqual([
			[byAddress.a.id, "ids_address_rate"],
			[byAddress.a.id, "ids_address_rate"],
		]);
		// Another address has a bucket of its own.
		const other = await byAddress.ask(
			`?site=${byAddress.a.siteKey}`,
			{},
			"198.51.100.9",
		);
		expect(await other.json()).toEqual(IDS);

		const bySite = await setup({
			limits: {
				...INGEST_LIMITS,
				ids: {
					site: { perMinute: 60, burst: 1 },
					address: { perMinute: 60, burst: 100 },
				},
			},
		});
		expect(
			await (await bySite.ask(`?site=${bySite.a.siteKey}`)).json(),
		).toEqual(IDS);
		expect(
			await (await bySite.ask(`?site=${bySite.a.siteKey}`)).json(),
		).toEqual({
			ids: null,
		});
		expect(bySite.notes).toEqual([[bySite.a.id, "ids_site_rate"]]);
	});

	it("spends nothing of the site's bucket on a request it refuses for its origin or its consent", async () => {
		const t = await setup({
			settings: { require_consent: true },
			limits: {
				...INGEST_LIMITS,
				ids: {
					site: { perMinute: 60, burst: 1 },
					address: { perMinute: 60, burst: 100 },
				},
			},
		});
		await t.ask(`?site=${t.a.siteKey}`);
		await t.ask(`?site=${t.a.siteKey}&consent=1`, {
			origin: "https://evil.test",
		});
		const res = await t.ask(`?site=${t.a.siteKey}&consent=1`);
		expect(await res.json()).toEqual(IDS);
	});

	it("does not share its buckets with events", async () => {
		const t = await setup({
			limits: {
				...INGEST_LIMITS,
				ids: {
					site: { perMinute: 60, burst: 1 },
					address: { perMinute: 60, burst: 1 },
				},
			},
		});
		expect(await (await t.ask(`?site=${t.a.siteKey}`)).json()).toEqual(IDS);
		const event = await t.app.request(
			"/api/event",
			{
				method: "POST",
				headers: { "content-type": "text/plain", "user-agent": AGENT },
				body: JSON.stringify({
					site: t.a.siteKey,
					type: "pageview",
					url: "https://shop.test/",
				}),
			},
			{
				incoming: { url: "/api/event", socket: { remoteAddress: PEER } },
				outgoing: {},
			},
		);
		expect(event.status).toBe(202);
		expect(t.notes).toEqual([]);
	});

	it("refuses a request with no site key, or one too long, with the one error shape and names only the field", async () => {
		const t = await setup();
		for (const query of [
			"",
			"?site=",
			`?site=${"k".repeat(200)}`,
			"?consent=1",
		]) {
			const res = await t.ask(query);
			expect(res.status, query).toBe(400);
			const body = (await res.json()) as {
				error: { code: string; message: string; request_id: string };
			};
			expect(body.error.code).toBe("validation_failed");
			expect(JSON.stringify(body)).not.toContain("k".repeat(50));
		}
		expect(t.asked).toEqual([]);
	});
});
