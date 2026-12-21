import { randomBytes } from "node:crypto";
import type { DropReason } from "@folkstats/core";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { createTrustedProxies } from "./client-address.js";
import type { DropSink } from "./drops.js";
import { createEventBuffer, type EventBuffer } from "./event-buffer.js";
import { createIngestLimiter, INGEST_LIMITS } from "./ingest-limits.js";
import {
	DataRefusedError,
	type EventStore,
	type NewEvent,
} from "./store/event-store.js";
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
	writeThrough,
} from "./test-helpers.js";
import { createVisitorResolver } from "./visitors.js";

/**
 * `POST /v1/page-requests` (#89) without a database: who may call it, that a
 * reported page request goes through the checks a browser page view goes
 * through, that it makes the visitor id a browser event makes, and that a page
 * seen by both counts once. The store is the fake. The same on Postgres, and
 * the leak of a planted address, is in `page-requests.itest.ts` and
 * `address-leak.itest.ts`.
 */

// Planted values. None of them may come back in an answer, a log line or a
// stored event.
const ADDRESS = "203.0.113.77";
const AGENT = "PlantedAgent/7.7 (page-requests)";

async function setup(
	settingsOfA: Record<string, unknown> = {},
	options: {
		/** The buffer to hand events to, in place of a write to the store. */
		translations?: string[];
		buffer?: (store: EventStore, drops: DropSink) => EventBuffer;
	} = {},
) {
	const sites = fakeSiteStore("extended");
	const store = fakeStore();
	const notes: [string | null, DropReason][] = [];
	const drops: DropSink = {
		note: (siteId, reason) => notes.push([siteId, reason]),
	};
	const buffer = options.buffer?.(store, drops);
	const sink = writeThrough(store);
	// Every event the buffer took, so a test can compare a session with the
	// rows it will have (#343).
	const taken: NewEvent[] = [];
	const inner = buffer ?? sink;
	const counting = {
		add(event: NewEvent) {
			const took = inner.add(event);
			if (took) taken.push(event);
			return took;
		},
	};
	const trustedProxies = createTrustedProxies([], options.translations);
	const visitors = createVisitorResolver({ store, trusted: trustedProxies });
	const bots: [string, string, string | null][] = [];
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
	// A clock that stands still, so no bucket refills while a test runs.
	const at = Date.parse("2026-12-10T12:00:00Z");
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			trustedProxies,
			sites,
			keys,
			owners,
			logger,
			store,
			sink: counting,
			visitors,
			ingestLimiter: createIngestLimiter(INGEST_LIMITS, () => at),
			drops,
			botCounts: {
				note: (siteId, bot, path) => bots.push([siteId, bot, path]),
			},
		}),
	);
	const send = (body: unknown, headers: Record<string, string>) =>
		app.request(
			"/v1/page-requests",
			{
				method: "POST",
				headers: {
					host: "127.0.0.1",
					"content-type": "application/json",
					// The backend's own agent, which must never be read.
					"user-agent": "the-backend/1.0",
					...headers,
				},
				body: typeof body === "string" ? body : JSON.stringify(body),
			},
			{
				incoming: {
					url: "/v1/page-requests",
					// The backend's own address, which must never be read either.
					socket: { remoteAddress: "198.51.100.250" },
				},
				outgoing: {},
			},
		);
	/** A page view from the script, from the browser the backend reported. */
	const browser = (event: Record<string, unknown>) =>
		app.request(
			"/api/event",
			{
				method: "POST",
				headers: {
					host: "127.0.0.1",
					"content-type": "text/plain;charset=UTF-8",
					"user-agent": AGENT,
				},
				body: JSON.stringify(event),
			},
			{
				incoming: { url: "/api/event", socket: { remoteAddress: ADDRESS } },
				outgoing: {},
			},
		);
	return {
		sites,
		keys,
		owners,
		lines,
		a,
		b,
		old,
		send,
		browser,
		store,
		sink,
		buffer,
		notes,
		bots,
		taken,
		visitors,
	};
}

type ErrorAnswer = { error: { code: string; fields?: string[] } };

const body = (site: Site | string, extra: Record<string, unknown> = {}) => ({
	site: typeof site === "string" ? site : site.siteKey,
	url: "https://a.test/pricing",
	address: ADDRESS,
	user_agent: AGENT,
	...extra,
});

describe("POST /v1/page-requests", () => {
	it("drops a key the body does not take and never answers 400 for it, as ingest does (#305)", async () => {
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
			expect(res.status).toBe(202);
			expect(await res.text()).not.toContain(unknown.slice(0, 12));
			const bad = await t.send(
				body(t.a, { [unknown]: "x", address: "not-an-address" }),
				key.headers,
			);
			expect(bad.status).toBe(400);
			const text = await bad.text();
			expect(JSON.parse(text).error.fields).toEqual(["address"]);
			expect(text).not.toContain(unknown.slice(0, 12));
		}
		expect(t.lines.join("\n")).not.toContain("sk_live");
	});

	it("takes an ingest key, stores a page view from the request with a visitor and a session, and answers one word", async () => {
		const t = await setup();
		const key = await testKey(t.keys, { scopes: ["ingest"] });
		const res = await t.send(
			body(t.a, { referrer: "https://search.test/?q=x" }),
			key.headers,
		);
		expect(res.status).toBe(202);
		const answer = await res.text();
		expect(JSON.parse(answer)).toEqual({ outcome: "stored", reason: null });
		await t.sink.settled();
		expect(t.store.events).toHaveLength(1);
		const [event] = t.store.events;
		expect(event?.origin).toBe("request");
		expect(event?.type).toBe("pageview");
		expect(event?.siteId).toBe(t.a.id);
		expect(event?.path).toBe("/pricing");
		expect(event?.visitorId).toHaveLength(16);
		expect(event?.session?.source?.referrerHost).toBe("search.test");
		const stored = JSON.stringify(t.store.events, (_k, v) =>
			Buffer.isBuffer(v) ? v.toString("hex") : v,
		);
		for (const planted of [ADDRESS, AGENT]) {
			expect(answer).not.toContain(planted);
			expect(t.lines.join("\n")).not.toContain(planted);
			expect(stored).not.toContain(planted);
		}
		expect(t.lines.join("\n")).toContain('"route":"/v1/page-requests"');
	});

	it("makes the visitor id and the session a browser event makes for the same address and agent on the same day", async () => {
		const t = await setup();
		const key = await testKey(t.keys, { scopes: ["ingest"] });
		await t.browser({
			site: t.a.siteKey,
			type: "pageview",
			url: "https://a.test/",
		});
		await t.send(body(t.a), key.headers);
		await t.sink.settled();
		const [fromBrowser, fromRequest] = t.store.events;
		expect(fromBrowser?.origin ?? "browser").toBe("browser");
		expect(fromRequest?.origin).toBe("request");
		expect(
			fromRequest?.visitorId?.equals(fromBrowser?.visitorId as Buffer),
		).toBe(true);
		expect(fromRequest?.sessionId).toBe(fromBrowser?.sessionId);
	});

	it("counts a page seen by the server and the script once, whichever comes first, and keeps the script's row", async () => {
		const t = await setup();
		const key = await testKey(t.keys, { scopes: ["ingest"] });
		// The server reports /pricing first, then the script sends it.
		await t.send(body(t.a), key.headers);
		await t.sink.settled();
		const reportedAt = t.store.events[0]?.receivedAt.getTime();
		await t.browser({
			site: t.a.siteKey,
			type: "pageview",
			url: "https://a.test/pricing",
		});
		// The script sends /docs first, then the server reports it.
		await t.browser({
			site: t.a.siteKey,
			type: "pageview",
			url: "https://a.test/docs",
		});
		const second = await t.send(
			body(t.a, { url: "https://a.test/docs" }),
			key.headers,
		);
		expect(await second.json()).toEqual({
			outcome: "duplicate",
			reason: "duplicate_page_view",
		});
		await t.sink.settled();
		// One row a page, each the script's, and the first at the time the
		// server received the request.
		expect(t.store.events.map((e) => [e.origin ?? "browser", e.path])).toEqual([
			["browser", "/pricing"],
			["browser", "/docs"],
		]);
		expect(t.store.events[0]?.receivedAt.getTime()).toBe(reportedAt);
		// Only the server's second report is a drop.
		expect(t.notes).toEqual([[t.a.id, "duplicate_page_view"]]);
		const session = t.store.sessions.get(
			t.store.events[0]?.sessionId as string,
		);
		expect(session?.pageviews).toBe(2);
	});

	describe("a marked page view of a page the server reported without the marker (#289)", () => {
		const E2E = {
			name: "e2e",
			action: "internal" as const,
			marker: "e2e-run",
		};
		const marked = (t: Awaited<ReturnType<typeof setup>>, marker: string) =>
			t.browser({
				site: t.a.siteKey,
				type: "pageview",
				url: "https://a.test/pricing",
				marker,
			});
		/**
		 * A report of another page by another visitor, so the site has reported
		 * a page request in this process and its pages are paired (#89).
		 */
		const prime = async (
			t: Awaited<ReturnType<typeof setup>>,
			headers: Record<string, string>,
		) => {
			await t.send(
				body(t.a, { url: "https://a.test/primer", address: "192.0.2.200" }),
				headers,
			);
			await t.sink.settled();
			t.store.events.length = 0;
			t.notes.length = 0;
		};

		it("is counted as duplicate_marked_page_view, and the report stays stored as a visit", async () => {
			const t = await setup({ traffic_rules: [E2E] });
			const key = await testKey(t.keys, { scopes: ["ingest"] });
			// The backend does not pass the marker on, and its report comes first.
			const res = await t.send(body(t.a), key.headers);
			expect(await res.json()).toEqual({ outcome: "stored", reason: null });
			await t.sink.settled();
			await marked(t, "e2e-run");
			await t.sink.settled();
			expect(t.store.events.map((e) => [e.origin, e.path])).toEqual([
				["request", "/pricing"],
			]);
			expect(t.notes).toEqual([[t.a.id, "duplicate_marked_page_view"]]);
		});

		it("is not counted for a marker that no rule of the site holds, which is no marked page view", async () => {
			const t = await setup({ traffic_rules: [E2E] });
			const key = await testKey(t.keys, { scopes: ["ingest"] });
			await t.send(body(t.a), key.headers);
			await t.sink.settled();
			await marked(t, "another-marker");
			await t.sink.settled();
			// The page view is no rule's, so it takes the report's place (#89).
			expect(
				t.store.events.map((e) => [e.origin ?? "browser", e.path]),
			).toEqual([["browser", "/pricing"]]);
			expect(t.notes).toEqual([]);
		});

		it("stays duplicate_page_view when the backend passes the marker on, in either order", async () => {
			for (const order of ["report first", "browser first"] as const) {
				const t = await setup({ traffic_rules: [E2E] });
				const key = await testKey(t.keys, { scopes: ["ingest"] });
				await prime(t, key.headers);
				const report = () =>
					t.send(body(t.a, { marker: "e2e-run" }), key.headers);
				if (order === "report first") {
					await report();
					await marked(t, "e2e-run");
				} else {
					await marked(t, "e2e-run");
					await report();
				}
				await t.sink.settled();
				expect(t.store.events, order).toEqual([]);
				expect(t.notes, order).toEqual([[t.a.id, "duplicate_page_view"]]);
			}
		});

		it("stays duplicate_page_view for a marked report of a page the script stored without the marker, which is the other origin", async () => {
			const t = await setup({ traffic_rules: [E2E] });
			const key = await testKey(t.keys, { scopes: ["ingest"] });
			await prime(t, key.headers);
			// The tag lacks the marker and the backend passes it on.
			await t.browser({
				site: t.a.siteKey,
				type: "pageview",
				url: "https://a.test/pricing",
			});
			const res = await t.send(body(t.a, { marker: "e2e-run" }), key.headers);
			expect(await res.json()).toEqual({
				outcome: "duplicate",
				reason: "duplicate_page_view",
			});
			expect(t.notes).toEqual([[t.a.id, "duplicate_page_view"]]);
		});

		it("stays duplicate_page_view for a page view an address rule matched, which carries no marker", async () => {
			const t = await setup({ traffic_rules: [E2E] });
			const key = await testKey(t.keys, { scopes: ["ingest"] });
			// The report is stored, and then a rule on the visitor's address is
			// added within the minute, so only the page view matches it.
			await t.send(body(t.a), key.headers);
			await t.sink.settled();
			await t.sites.update(t.a.id, {
				settings: {
					traffic_rules: [
						E2E,
						{ name: "office", action: "internal", address: ADDRESS },
					],
				},
			});
			await t.browser({
				site: t.a.siteKey,
				type: "pageview",
				url: "https://a.test/pricing",
			});
			expect(t.notes).toEqual([[t.a.id, "duplicate_page_view"]]);
		});

		it("is counted under the rule, and is not duplicate_marked_page_view, when the full buffer refused the report (#343)", async () => {
			// The report is refused, so nothing is stored and no page is marked.
			// A marked page view of it is the team's own and counts under the
			// rule. Before #343 the refused report left its mark, and this page
			// view was counted as lost to a page that had no row.
			const t = await setup(
				{ traffic_rules: [E2E] },
				{
					buffer: (store, drops) =>
						createEventBuffer({
							store: {
								...store,
								insertBatch: async () => {
									throw new Error("down");
								},
							},
							logger: captureLogger().logger,
							drops,
							capacity: 1,
						}),
				},
			);
			const key = await testKey(t.keys, { scopes: ["ingest"] });
			const first = await t.send(
				body(t.a, { url: "https://a.test/first" }),
				key.headers,
			);
			expect(await first.json()).toEqual({ outcome: "stored", reason: null });
			const refused = await t.send(body(t.a), key.headers);
			expect(await refused.json()).toEqual({
				outcome: "dropped",
				reason: "buffer_full",
			});
			await marked(t, "e2e-run");
			expect(t.notes).toEqual([[t.a.id, "buffer_full"]]);
		});

		it("stays duplicate_page_view for the report when the marked page view comes first", async () => {
			const t = await setup({ traffic_rules: [E2E] });
			const key = await testKey(t.keys, { scopes: ["ingest"] });
			await prime(t, key.headers);
			await marked(t, "e2e-run");
			const res = await t.send(body(t.a), key.headers);
			expect(await res.json()).toEqual({
				outcome: "duplicate",
				reason: "duplicate_page_view",
			});
			await t.sink.settled();
			expect(t.store.events).toEqual([]);
			expect(t.notes).toEqual([[t.a.id, "duplicate_page_view"]]);
		});
	});

	it("charges a translated backend address to the same bucket as its native IPv4 client", async () => {
		const t = await setup(
			{ address_event_burst: 10 },
			{ translations: ["64:ff9b::/96"] },
		);
		const key = await testKey(t.keys, { scopes: ["ingest"] });
		for (let n = 0; n < 10; n++) {
			const res = await t.send(
				body(t.a, {
					url: `https://a.test/p${n}`,
					address: `64:ff9b::${ADDRESS}`,
				}),
				key.headers,
			);
			expect(await res.json()).toMatchObject({ outcome: "stored" });
		}
		const next = await t.send(body(t.a), key.headers);
		expect(await next.json()).toEqual({
			outcome: "dropped",
			reason: "address_rate",
		});
		const other = await t.send(
			body(t.a, { address: "64:ff9b::203.0.113.78" }),
			key.headers,
		);
		expect(await other.json()).toMatchObject({ outcome: "stored" });
	});
	it("spends one token of the site and of the address for a page seen by both", async () => {
		const t = await setup({ address_event_burst: 10 });
		const key = await testKey(t.keys, { scopes: ["ingest"] });
		for (let i = 0; i < 9; i++) {
			const url = `https://a.test/p${i}`;
			const res = await t.send(body(t.a, { url }), key.headers);
			expect(await res.json(), url).toEqual({
				outcome: "stored",
				reason: null,
			});
			await t.browser({ site: t.a.siteKey, type: "pageview", url });
		}
		await t.sink.settled();
		expect(t.store.events.map((e) => e.origin ?? "browser")).toEqual(
			Array(9).fill("browser"),
		);
		// Nine pages spent nine of the burst of 10, not eighteen.
		const tenth = await t.send(
			body(t.a, { url: "https://a.test/p9" }),
			key.headers,
		);
		expect(await tenth.json()).toEqual({ outcome: "stored", reason: null });
		// At the limit the script's page view is refused before it can be
		// matched, so that page keeps the server's row. It still counts once.
		await t.browser({
			site: t.a.siteKey,
			type: "pageview",
			url: "https://a.test/p9",
		});
		const eleventh = await t.send(
			body(t.a, { url: "https://a.test/p10" }),
			key.headers,
		);
		expect(await eleventh.json()).toEqual({
			outcome: "dropped",
			reason: "address_rate",
		});
		await t.sink.settled();
		expect(t.store.events).toHaveLength(10);
		expect(t.store.events.at(-1)?.origin).toBe("request");
	});

	it("refuses a key without the ingest scope with 403, and stores nothing", async () => {
		const t = await setup();
		const key = await testKey(t.keys, {
			scopes: ["read", "manage", "revenue"],
		});
		const res = await t.send(body(t.a), key.headers);
		expect(res.status).toBe(403);
		await t.sink.settled();
		expect(t.store.events).toEqual([]);
	});

	it("refuses a key restricted to another site with 403, also for a site key that names no site, and takes one restricted to this site", async () => {
		const t = await setup();
		const onB = await testKey(t.keys, { scopes: ["ingest"], siteId: t.b.id });
		const res = await t.send(body(t.a), onB.headers);
		expect(res.status).toBe(403);
		expect(((await res.json()) as ErrorAnswer).error.code).toBe("forbidden");
		const unknown = await t.send(body("mm_nothing_here"), onB.headers);
		expect(unknown.status).toBe(403);
		const own = await t.send(
			body(t.b, { url: "https://b.test/" }),
			onB.headers,
		);
		expect(own.status).toBe(202);
		await t.sink.settled();
		expect(t.store.events.map((e) => e.siteId)).toEqual([t.b.id]);
	});

	it("answers 404 for a site key that names no site, and for an archived site", async () => {
		const t = await setup();
		const key = await testKey(t.keys, { scopes: ["ingest"] });
		for (const site of ["mm_nothing_here", t.old]) {
			const res = await t.send(body(site), key.headers);
			expect(res.status).toBe(404);
			expect(((await res.json()) as ErrorAnswer).error.code).toBe("not_found");
		}
		await t.sink.settled();
		expect(t.store.events).toEqual([]);
	});

	it("takes the owner's session with its CSRF token, and refuses it without one", async () => {
		const t = await setup();
		const session = await ownerSession(t.owners);
		expect((await t.send(body(t.a), session.headers)).status).toBe(202);
		const bare = await t.send(body(t.a), { cookie: session.cookie });
		expect(bare.status).toBe(403);
	});

	it("refuses a body that does not match with 400, naming the fields and never a value", async () => {
		const t = await setup();
		const key = await testKey(t.keys, { scopes: ["ingest"] });
		const cases: [unknown, string[]][] = [
			[body(t.a, { address: `not-an-address-${ADDRESS}` }), ["address"]],
			[body(t.a, { address: `${ADDRESS}:443` }), ["address"]],
			[body(t.a, { url: `/pricing-${AGENT}` }), ["url"]],
			[
				body(t.a, { user_agent: `${AGENT}${"x".repeat(2048)}` }),
				["user_agent"],
			],
			[body(t.a, { consent: `yes-${AGENT}` }), ["consent"]],
			[{ site: t.a.siteKey }, ["url", "address", "user_agent"]],
		];
		for (const [sent, fields] of cases) {
			const res = await t.send(sent, key.headers);
			expect(res.status).toBe(400);
			const answer = await res.text();
			const error = JSON.parse(answer).error;
			expect(error.code).toBe("validation_failed");
			expect([...error.fields].sort()).toEqual([...fields].sort());
			for (const planted of [ADDRESS, AGENT]) {
				expect(answer).not.toContain(planted);
			}
		}
		expect((await t.send("{not json", key.headers)).status).toBe(400);
		await t.sink.settled();
		expect(t.store.events).toEqual([]);
		for (const planted of [ADDRESS, AGENT]) {
			expect(t.lines.join("\n")).not.toContain(planted);
		}
	});
});

/**
 * What the cleaning must drop from a reported page, planted where it cannot be
 * found by chance (#291). The stored row holds random ids in hex and base64,
 * so a short value such as `abc` was found in a site id about once in 140
 * runs. Each marker has letters hex cannot spell and is long enough that
 * base64 will not spell it either.
 */
const GONE = {
	user: "planteduserqz",
	password: "plantedpwqz",
	session: "plantedsessionqz",
	param: "plantedsecretqz",
	value: "plantedvalueqz",
	clickId: "plantedclickqz",
	fragment: "plantedfragmentqz",
};

describe("the checks a reported page request goes through", () => {
	it("cleans the page as a browser's: the query allowlist, no fragment, a click id as a yes or no", async () => {
		const t = await setup({ allowed_params: ["plan"] });
		const key = await testKey(t.keys, { scopes: ["ingest"] });
		await t.send(
			body(t.a, {
				url: `https://${GONE.user}:${GONE.password}@a.test:8443/pricing;jsessionid=${GONE.session}?plan=pro&${GONE.param}=${GONE.value}&utm_source=news&gclid=${GONE.clickId}#${GONE.fragment}`,
			}),
			key.headers,
		);
		await t.sink.settled();
		const [event] = t.store.events;
		expect(event?.hostname).toBe("a.test");
		expect(event?.path).toBe("/pricing");
		expect(event?.params).toEqual({ plan: "pro", utm_source: "news" });
		expect(event?.hasClickId).toBe(true);
		const stored = JSON.stringify(t.store.events);
		for (const gone of [...Object.values(GONE), "jsessionid"]) {
			expect(stored).not.toContain(gone);
		}
	});

	it("drops a page on a host that is not the site's, and one on an excluded path, and says why", async () => {
		const t = await setup({ excluded_paths: ["/admin/*"] });
		const key = await testKey(t.keys, { scopes: ["ingest"] });
		const elsewhere = await t.send(
			body(t.a, { url: "https://evil.test/pricing" }),
			key.headers,
		);
		expect(await elsewhere.json()).toEqual({
			outcome: "dropped",
			reason: "hostname_not_allowed",
		});
		const excluded = await t.send(
			body(t.a, { url: "https://a.test/admin/users" }),
			key.headers,
		);
		expect(await excluded.json()).toEqual({
			outcome: "dropped",
			reason: "excluded_path",
		});
		await t.sink.settled();
		expect(t.store.events).toEqual([]);
		expect(t.notes).toEqual([
			[t.a.id, "hostname_not_allowed"],
			[t.a.id, "excluded_path"],
		]);
	});

	it("follows the site's consent choices from what the backend says", async () => {
		const t = await setup({ require_consent: true });
		const key = await testKey(t.keys, { scopes: ["ingest"] });
		const without = await t.send(body(t.a), key.headers);
		expect(await without.json()).toEqual({
			outcome: "dropped",
			reason: "consent_missing",
		});
		const gpc = await t.send(
			body(t.a, { consent: true, gpc: true }),
			key.headers,
		);
		expect(await gpc.json()).toEqual({ outcome: "dropped", reason: "gpc" });
		const given = await t.send(body(t.a, { consent: true }), key.headers);
		expect(await given.json()).toEqual({ outcome: "stored", reason: null });
		await t.sink.settled();
		expect(t.store.events).toHaveLength(1);
	});

	it("never reads the backend's own Sec-GPC header, only the field", async () => {
		const t = await setup();
		const key = await testKey(t.keys, { scopes: ["ingest"] });
		const res = await t.send(body(t.a), { ...key.headers, "sec-gpc": "1" });
		expect(await res.json()).toEqual({ outcome: "stored", reason: null });
	});

	it("limits the address the backend passed on, not the backend's own", async () => {
		const t = await setup({ address_event_burst: 10 });
		const key = await testKey(t.keys, { scopes: ["ingest"] });
		const outcomes: string[] = [];
		for (let i = 0; i < 11; i++) {
			const res = await t.send(
				body(t.a, { url: `https://a.test/p${i}` }),
				key.headers,
			);
			outcomes.push(
				((await res.json()) as { reason: string | null }).reason ?? "stored",
			);
		}
		expect(outcomes.slice(0, 10)).toEqual(Array(10).fill("stored"));
		expect(outcomes[10]).toBe("address_rate");
		// Another visitor behind the same backend has a bucket of its own.
		const other = await t.send(
			body(t.a, { address: "203.0.113.78", url: "https://a.test/other" }),
			key.headers,
		);
		expect(await other.json()).toEqual({ outcome: "stored", reason: null });
	});

	it("keeps an unknown user agent a person, as the browser path does", async () => {
		const t = await setup();
		const key = await testKey(t.keys, { scopes: ["ingest"] });
		for (const agent of [
			"curl/8.11.1",
			"python-requests/2.32",
			"SomethingNew/1",
		]) {
			const res = await t.send(body(t.a, { user_agent: agent }), key.headers);
			expect(await res.json(), agent).toEqual({
				outcome: "stored",
				reason: null,
			});
		}
	});
});

describe("a declared bot on the script-free path (#57, #89)", () => {
	const GPTBOT =
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)";

	it("is counted by name and path and stores no visit under count, the default", async () => {
		const t = await setup();
		const key = await testKey(t.keys, { scopes: ["ingest"] });
		const res = await t.send(body(t.a, { user_agent: GPTBOT }), key.headers);
		expect(await res.json()).toEqual({ outcome: "bot", reason: null });
		const empty = await t.send(body(t.a, { user_agent: "" }), key.headers);
		expect(await empty.json()).toEqual({ outcome: "bot", reason: null });
		await t.sink.settled();
		expect(t.store.events).toEqual([]);
		expect(t.store.sessions.size).toBe(0);
		expect(t.bots).toEqual([
			[t.a.id, "GPTBot", "/pricing"],
			[t.a.id, "(empty user agent)", "/pricing"],
		]);
	});

	it("keeps the backend's crawler report without creating a visit (#213)", async () => {
		const t = await setup({ declared_bots: "keep", require_consent: true });
		const key = await testKey(t.keys, { scopes: ["ingest"] });
		for (const [user_agent, consent, gpc, outcome, reason] of [
			[GPTBOT, false, false, "dropped", "consent_missing"],
			[GPTBOT, true, true, "dropped", "gpc"],
			[GPTBOT, true, false, "stored", null],
			["Googlebot/2.1", true, false, "stored", null],
		] as const) {
			const res = await t.send(
				body(t.a, { user_agent, consent, gpc }),
				key.headers,
			);
			expect(await res.json()).toEqual({ outcome, reason });
		}
		await t.sink.settled();
		expect(t.store.events).toMatchObject(
			["GPTBot", "Googlebot"].map((declaredBot) => ({
				declaredBot,
				kind: "crawler",
				origin: "request",
				path: "/pricing",
			})),
		);
		expect(t.store.sessions.size).toBe(0);
		expect(t.bots).toHaveLength(2);
	});

	it("is dropped and counted as declared_bot under drop", async () => {
		const t = await setup({ declared_bots: "drop" });
		const key = await testKey(t.keys, { scopes: ["ingest"] });
		const res = await t.send(body(t.a, { user_agent: GPTBOT }), key.headers);
		expect(await res.json()).toEqual({
			outcome: "dropped",
			reason: "declared_bot",
		});
		await t.sink.settled();
		expect(t.store.events).toEqual([]);
		expect(t.notes).toEqual([[t.a.id, "declared_bot"]]);
		expect(t.bots).toEqual([]);
	});

	it("reads the user agent the backend passed on, never the backend's own", async () => {
		const t = await setup();
		const key = await testKey(t.keys, { scopes: ["ingest"] });
		const res = await t.send(body(t.a), {
			...key.headers,
			"user-agent": GPTBOT,
		});
		expect(await res.json()).toEqual({ outcome: "stored", reason: null });
	});
});

/**
 * Every path that counts a drop for a page request (#282). The route counts
 * the address's bucket, `acceptEvent` counts its checks and the pair, and the
 * buffer counts what it could not write. One refused page request adds one to
 * one reason, whichever path refused it. The host name is checked in two
 * places in `acceptEvent`, before and after the excluded paths, and each has
 * a case.
 *
 * A report that a traffic rule matches is counted under the rule and
 * answered `internal`, and is not a drop. On a site that requires consent, a
 * matched report without consent is also counted as `consent_missing` (#114),
 * once, so it has a case too.
 *
 * Paths a page request cannot reach are left out. It has no name and no
 * properties, so the plan's checks of names and keys, the caps, the reserved
 * key and the register have nothing to judge.
 */
describe("one refused page request adds one to one reason (#282)", () => {
	type Setup = Awaited<ReturnType<typeof setup>>;
	/** A buffer over a database that is down, so nothing leaves it. */
	const down =
		(capacity: number) =>
		(store: EventStore, drops: DropSink): EventBuffer =>
			createEventBuffer({
				store: {
					...store,
					insertBatch: async () => {
						throw new Error("down");
					},
				},
				logger: captureLogger().logger,
				drops,
				capacity,
			});
	/** A buffer over a database that refuses every event alone. */
	const refusing = (store: EventStore, drops: DropSink): EventBuffer =>
		createEventBuffer({
			store: {
				...store,
				insertBatch: async () => {
					throw new DataRefusedError("23503");
				},
			},
			logger: captureLogger().logger,
			drops,
		});
	/** A report of a page the script sent first, after one that made the site's pairs. */
	const matchedReport = async (
		t: Setup,
		headers: Record<string, string>,
		browser: Record<string, unknown> = {},
	) => {
		await t.send(body(t.a, { url: "https://a.test/warm" }), headers);
		await t.browser({
			site: t.a.siteKey,
			type: "pageview",
			url: "https://a.test/docs",
			...browser,
		});
		await t.buffer?.flush();
		t.notes.length = 0;
		return t.send(body(t.a, { url: "https://a.test/docs" }), headers);
	};

	const cases: {
		reason: DropReason;
		via: string;
		outcome?: string;
		/** The answer, when it is not the outcome and the reason. */
		answer?: { outcome: string; reason: string | null };
		run: (
			t: Setup,
			headers: Record<string, string>,
		) => Response | Promise<Response>;
		settings?: Record<string, unknown>;
		translations?: string[];
		buffer?: (store: EventStore, drops: DropSink) => EventBuffer;
	}[] = [
		{
			reason: "address_rate",
			via: "the route's bucket of the address",
			settings: { address_event_burst: 10 },
			run: async (t, headers) => {
				for (let i = 0; i < 10; i++) {
					await t.send(body(t.a, { url: `https://a.test/p${i}` }), headers);
				}
				t.notes.length = 0;
				return t.send(body(t.a, { url: "https://a.test/p10" }), headers);
			},
		},
		{
			reason: "site_rate",
			via: "acceptEvent, the site's bucket",
			settings: { site_event_burst: 10 },
			run: async (t, headers) => {
				for (let i = 0; i < 10; i++) {
					await t.send(body(t.a, { url: `https://a.test/p${i}` }), headers);
				}
				t.notes.length = 0;
				return t.send(body(t.a, { url: "https://a.test/p10" }), headers);
			},
		},
		{
			reason: "hostname_not_allowed",
			via: "acceptEvent, the host name",
			run: (t, headers) =>
				t.send(body(t.a, { url: "https://evil.test/" }), headers),
		},
		{
			reason: "hostname_not_allowed",
			via: "acceptEvent, the host name of a page on an excluded path",
			settings: { excluded_paths: ["/admin/*"] },
			run: (t, headers) =>
				t.send(body(t.a, { url: "https://evil.test/admin/x" }), headers),
		},
		{
			reason: "excluded_path",
			via: "acceptEvent, the excluded paths",
			settings: { excluded_paths: ["/admin/*"] },
			run: (t, headers) =>
				t.send(body(t.a, { url: "https://a.test/admin/x" }), headers),
		},
		{
			reason: "declared_bot",
			via: "acceptEvent, the declared bots under drop",
			settings: { declared_bots: "drop" },
			run: (t, headers) =>
				t.send(body(t.a, { user_agent: "GPTBot/1.2" }), headers),
		},
		{
			reason: "consent_missing",
			via: "acceptEvent, the consent choices",
			settings: { require_consent: true },
			run: (t, headers) => t.send(body(t.a), headers),
		},
		{
			reason: "consent_missing",
			via: "acceptEvent, a traffic rule on a site that requires consent",
			answer: { outcome: "internal", reason: null },
			settings: {
				require_consent: true,
				traffic_rules: [
					{ name: "uptime", action: "internal", user_agent: "molted-pinger" },
				],
			},
			run: (t, headers) =>
				t.send(body(t.a, { user_agent: "molted-pinger/1.0" }), headers),
		},
		{
			reason: "gpc",
			via: "acceptEvent, Global Privacy Control",
			run: (t, headers) => t.send(body(t.a, { gpc: true }), headers),
		},
		{
			reason: "duplicate_page_view",
			via: "acceptEvent, the pair, with the script's page view first",
			outcome: "duplicate",
			run: matchedReport,
		},
		{
			reason: "duplicate_page_view",
			via: "acceptEvent, the pair, with a page a traffic rule counted first",
			outcome: "duplicate",
			settings: {
				traffic_rules: [{ name: "e2e", action: "internal", marker: "e2e-run" }],
			},
			run: (t, headers) => matchedReport(t, headers, { marker: "e2e-run" }),
		},
		{
			reason: "duplicate_page_view",
			via: "acceptEvent, the pair, with the buffer full",
			outcome: "duplicate",
			buffer: down(2),
			run: matchedReport,
		},
		{
			reason: "duplicate_page_view",
			via: "acceptEvent, the pair, with the database refusing it alone",
			outcome: "duplicate",
			buffer: refusing,
			run: matchedReport,
		},
		{
			reason: "buffer_full",
			via: "the buffer, with no room",
			buffer: down(1),
			run: async (t, headers) => {
				await t.send(body(t.a, { url: "https://a.test/first" }), headers);
				t.notes.length = 0;
				return t.send(body(t.a), headers);
			},
		},
		{
			reason: "unstorable",
			via: "the buffer, refused alone by the database",
			// The buffer writes after the answer, so the answer of a refusal by
			// the database cannot name it. `stored` means handed to the buffer,
			// and the count is the only record of what happened next.
			answer: { outcome: "stored", reason: null },
			buffer: refusing,
			run: (t, headers) => t.send(body(t.a), headers),
		},
	];

	for (const c of cases) {
		it(`${c.reason}, through ${c.via}`, async () => {
			const t = await setup(
				c.settings ?? {},
				c.buffer === undefined ? {} : { buffer: c.buffer },
			);
			const key = await testKey(t.keys, { scopes: ["ingest"] });
			const res = await c.run(t, key.headers);
			expect(res.status).toBe(202);
			const answer = (await res.json()) as {
				outcome: string;
				reason: string | null;
			};
			// The answer and the count say the same thing on every path, a full
			// buffer included (#320).
			expect(answer).toEqual(
				c.answer ?? { outcome: c.outcome ?? "dropped", reason: c.reason },
			);
			await t.buffer?.flush();
			await t.sink.settled();
			expect(t.notes).toEqual([[t.a.id, c.reason]]);
			// The third thing (#343). The visitor's session counts exactly the
			// page views the buffer took, so a refused page leaves no trace in it.
			// A page view that takes a report's place, and a report that writes no
			// row, are no row of their own. A refusal by the database comes after
			// the session counted the page, so there the session counts one row
			// that `unstorable` says was never written.
			const open = await t.visitors.openSession({
				siteId: t.a.id,
				client: { address: ADDRESS, userAgent: AGENT },
				at: new Date(),
			});
			const rows = t.taken.filter(
				(e) =>
					e.siteId === t.a.id &&
					e.latestOnly !== true &&
					e.replacesRequest !== true,
			);
			expect(new Set(rows.map((e) => e.sessionId)).size).toBeLessThanOrEqual(1);
			if (rows.length > 0) expect(rows[0]?.sessionId).toBe(open?.id);
			expect(open?.pageviews ?? 0).toBe(rows.length);
			expect(open?.events ?? 0).toBe(rows.length);
		});
	}
});

describe("a page request the full buffer refused (#343)", () => {
	it("is in no session and leaves no mark, so the backend's retry counts the page once", async () => {
		let down = true;
		const t = await setup(
			{},
			{
				buffer: (store, drops) =>
					createEventBuffer({
						store: {
							...store,
							insertBatch: (events) =>
								down
									? Promise.reject(new Error("down"))
									: store.insertBatch(events),
						},
						logger: captureLogger().logger,
						drops,
						capacity: 1,
					}),
			},
		);
		const key = await testKey(t.keys, { scopes: ["ingest"] });
		const first = await t.send(
			body(t.a, { url: "https://a.test/first" }),
			key.headers,
		);
		expect(await first.json()).toEqual({ outcome: "stored", reason: null });
		const refused = await t.send(
			body(t.a, { url: "https://a.test/docs" }),
			key.headers,
		);
		expect(await refused.json()).toEqual({
			outcome: "dropped",
			reason: "buffer_full",
		});
		down = false;
		await t.buffer?.flush();
		// The backend sends the refused report again, and it is stored. A few
		// milliseconds later, so the two reports were received at two times.
		await new Promise((done) => setTimeout(done, 5));
		const retry = await t.send(
			body(t.a, { url: "https://a.test/docs" }),
			key.headers,
		);
		expect(await retry.json()).toEqual({ outcome: "stored", reason: null });
		await t.buffer?.flush();
		// The script's page view of /docs takes the retry's place.
		await t.browser({
			site: t.a.siteKey,
			type: "pageview",
			url: "https://a.test/docs",
		});
		await t.buffer?.flush();
		expect(t.store.events.map((e) => [e.origin ?? "browser", e.path])).toEqual([
			["request", "/first"],
			["browser", "/docs"],
		]);
		const session = t.store.sessions.get(
			t.store.events[0]?.sessionId as string,
		);
		expect(session).toMatchObject({ pageviews: 2, events: 2 });
		expect(t.notes).toEqual([[t.a.id, "buffer_full"]]);
	});
});
