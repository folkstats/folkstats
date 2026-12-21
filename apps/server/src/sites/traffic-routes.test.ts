import type { TrafficRule } from "@folkstats/core";
import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { createTrustedProxies } from "../client-address.js";
import { createLogger } from "../log.js";
import type {
	TrafficCountQuery,
	TrafficCountStore,
	TrafficCounts,
} from "../store/traffic-count-store.js";
import {
	fakeKeyStore,
	fakeOwnerStore,
	fakeSiteStore,
	fakeStore,
	ownerSession,
	requestFromPeer,
	testKey,
	testOptions,
} from "../test-helpers.js";
import { createTrafficCounter } from "../traffic/counter.js";

/**
 * The route that reads the counts of the traffic rules (#114), and the site
 * setting `traffic_rules`, on stores in memory. The integration tests run the
 * counts on Postgres, through ingest.
 */

const NEW_SITE = { timeZone: "UTC", baseCurrency: "USD", settings: {} };

const RULES: TrafficRule[] = [
	{ name: "uptime", action: "internal", user_agent: "molted-pinger" },
	{ name: "office", action: "internal", address: "203.0.113.0/24" },
	{ name: "e2e", action: "internal", marker: "e2e-run" },
];

const COUNTS: TrafficCounts = {
	rules: [
		{ rule: "office", count: 7 },
		{ rule: "old-office", count: 2 },
		{ rule: "uptime", count: 1 },
	],
	days: [
		{ day: "2026-12-09", rule: "office", count: 3 },
		{ day: "2026-12-10", rule: "office", count: 4 },
	],
};

/** The site's stored events that a rule could have judged, from the event store (recheck). */
const STORED = 90;
/** Those of them that came from a browser (#273). */
const STORED_BROWSER = 60;

/** An event store that answers the count, and records what it was asked. */
function countingStore(stored: number, browser: number) {
	const asked: { siteId: string; from: Date; to: Date }[] = [];
	return {
		asked,
		store: {
			...fakeStore(),
			countJudgedEvents: async (query: {
				siteId: string;
				from: Date;
				to: Date;
			}) => {
				asked.push(query);
				return { judged: stored, browser, declared: 0 };
			},
		},
	};
}

function fakeTrafficCountStore(
	answer: TrafficCounts = COUNTS,
): TrafficCountStore & {
	queries: TrafficCountQuery[];
} {
	const queries: TrafficCountQuery[] = [];
	return {
		queries,
		addTrafficCounts: async () => {},
		listTrafficCounts: async (query) => {
			queries.push(query);
			return answer;
		},
	};
}

async function setup(options: { trustedProxies?: string[] } = {}) {
	const sites = fakeSiteStore();
	const owners = fakeOwnerStore();
	const keys = fakeKeyStore();
	const trafficCountStore = fakeTrafficCountStore();
	const a = await sites.create({
		...NEW_SITE,
		slug: "a",
		name: "A",
		hostnames: ["a.test"],
		settings: { traffic_rules: RULES },
	});
	const b = await sites.create({
		...NEW_SITE,
		slug: "b",
		name: "B",
		hostnames: ["b.test"],
	});
	const trafficCounts = createTrafficCounter({
		// A wall clock can put the proxy prefix "10.9" in counter.since at :10.917Z.
		now: () => new Date("2026-12-10T12:00:00.000Z"),
		store: trafficCountStore,
		logger: createLogger(() => {}),
	});
	const counting = countingStore(STORED, STORED_BROWSER);
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			sites,
			owners,
			keys,
			store: counting.store,
			trafficCountStore,
			trafficCounts,
			...(options.trustedProxies === undefined
				? {}
				: { trustedProxies: createTrustedProxies(options.trustedProxies) }),
		}),
	);
	const owner = await ownerSession(owners);
	const send = (
		path: string,
		headers: Record<string, string>,
		init: { method?: string; body?: unknown } = {},
	) =>
		requestFromPeer(app, "127.0.0.1", path, {
			method: init.method ?? "GET",
			headers: {
				...headers,
				...(init.body === undefined
					? {}
					: { "content-type": "application/json" }),
			},
			...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
		});
	return { sites, keys, owner, a, b, send, trafficCountStore };
}

// biome-ignore lint/suspicious/noExplicitAny: an answer read by a test
const json = async (res: Response): Promise<any> => res.json();

const RANGE = "from=2026-12-01&to=2026-12-10";

describe("GET /v1/sites/{id}/traffic-rules (#114)", () => {
	it("answers the rules in force with their counts, the counts of names no rule holds now, the days and the counter", async () => {
		const { owner, a, send, trafficCountStore } = await setup();
		const res = await send(
			`/v1/sites/${a.id}/traffic-rules?${RANGE}`,
			owner.headers,
		);
		expect(res.status).toBe(200);
		const body = await json(res);
		expect(body).toMatchObject({
			site_id: a.id,
			from: "2026-12-01",
			to: "2026-12-10",
			total: 10,
			stored_events: 90,
			stored_declared_bots: 0,
			// The browser's own stored events, beside every origin (#273).
			stored_browser_events: 60,
			// All rules together, the number a warning reads (recheck).
			total_share: 0.1,
		});
		// Each count beside what it is measured against, the browser events of
		// the same range stored and counted by a rule together (review).
		expect(body.rules).toEqual([
			{ ...RULES[0], count: 1, share: 0.01 },
			{ ...RULES[1], count: 7, share: 0.07 },
			{ ...RULES[2], count: 0, share: 0 },
		]);
		expect(body.retired).toEqual([
			{ rule: "old-office", count: 2, share: 0.02 },
		]);
		expect(body.days).toEqual(COUNTS.days);
		expect(body.counter).toMatchObject({ complete: true, lost: 0 });
		expect(trafficCountStore.queries).toEqual([
			{ siteId: a.id, from: "2026-12-01", to: "2026-12-10" },
		]);
	});

	it("says whether the server trusts a proxy, and never which one or how many (#273)", async () => {
		const proxies = ["172.18.0.1", "10.9.0.0/16"];
		for (const [list, trusts] of [
			[undefined, false],
			[[], false],
			[proxies, true],
		] as const) {
			const { owner, a, send } = await setup(
				list === undefined ? {} : { trustedProxies: [...list] },
			);
			const res = await send(
				`/v1/sites/${a.id}/traffic-rules?${RANGE}`,
				owner.headers,
			);
			expect(res.status).toBe(200);
			const text = await res.text();
			const body = JSON.parse(text);
			expect(body.trusts_proxies, JSON.stringify(list)).toBe(trusts);
			for (const entry of [...proxies, "172.18", "10.9"]) {
				expect(text).not.toContain(entry);
			}
		}
	});

	it("refuses a bad range, naming the field and never the value", async () => {
		const { owner, a, send } = await setup();
		for (const [query, field] of [
			["from=yesterday", "from"],
			["from=2026-12-10&to=2026-12-01", "from"],
		] as const) {
			const res = await send(
				`/v1/sites/${a.id}/traffic-rules?${query}`,
				owner.headers,
			);
			expect(res.status, query).toBe(400);
			const body = await json(res);
			expect(body.error.code).toBe("validation_failed");
			expect(body.error.fields).toEqual([field]);
			expect(JSON.stringify(body)).not.toContain("yesterday");
		}
	});

	it("is read with the read scope, and a key restricted to another site gets 404", async () => {
		const { keys, a, b, send, trafficCountStore } = await setup();
		const path = (id: string) => `/v1/sites/${id}/traffic-rules?${RANGE}`;
		const read = await testKey(keys, { scopes: ["read"] });
		expect((await send(path(a.id), read.headers)).status).toBe(200);
		const ingestOnly = await testKey(keys, { scopes: ["ingest"] });
		expect((await send(path(a.id), ingestOnly.headers)).status).toBe(403);
		const onlyB = await testKey(keys, { scopes: ["read"], siteId: b.id });
		const before = trafficCountStore.queries.length;
		expect((await send(path(a.id), onlyB.headers)).status).toBe(404);
		expect(trafficCountStore.queries).toHaveLength(before);
		const own = await send(path(b.id), onlyB.headers);
		expect(own.status).toBe(200);
		expect((await json(own)).rules).toEqual([]);
		expect((await send(path(a.id), {})).status).toBe(401);
	});
});

describe("the traffic_rules setting (#114)", () => {
	it("is empty on a new site, takes a list on create and update, normalises an address, and keeps it when another key changes", async () => {
		const { owner, send } = await setup();
		const made = await send("/v1/sites", owner.headers, {
			method: "POST",
			body: { slug: "c", name: "C", hostnames: ["c.test"] },
		});
		expect(made.status).toBe(201);
		const site = await json(made);
		expect(site.settings.traffic_rules).toEqual([]);
		const set = await send(`/v1/sites/${site.id}`, owner.headers, {
			method: "PATCH",
			body: {
				settings: {
					traffic_rules: [
						{ name: "v6", action: "internal", address: "2001:DB8:0:0::/32" },
						{ name: "mapped", action: "internal", address: "::ffff:192.0.2.1" },
						RULES[0],
					],
				},
			},
		});
		expect(set.status).toBe(200);
		expect((await json(set)).settings.traffic_rules).toEqual([
			{ name: "v6", action: "internal", address: "2001:db8::/32" },
			{ name: "mapped", action: "internal", address: "192.0.2.1" },
			RULES[0],
		]);
		const other = await send(`/v1/sites/${site.id}`, owner.headers, {
			method: "PATCH",
			body: { settings: { strict: true } },
		});
		expect((await json(other)).settings.traffic_rules).toHaveLength(3);
		const cleared = await send(`/v1/sites/${site.id}`, owner.headers, {
			method: "PATCH",
			body: { settings: { traffic_rules: [] } },
		});
		expect((await json(cleared)).settings.traffic_rules).toEqual([]);
	});

	it("refuses a malformed rule by its field only, and stores nothing", async () => {
		const { owner, a, send, sites } = await setup();
		const planted = "zz-planted-zz";
		for (const rule of [
			{ name: "r", action: "person", marker: "m" },
			{ name: "r", action: "crawler", marker: "m" },
			{ name: "r", action: "internal", address: `${planted}/24` },
			{ name: "r", action: "internal", address: "0.0.0.0/0" },
			{ name: "r", action: "internal" },
			{ name: "r", action: "internal", marker: "m", user_agent: "abc" },
			{ name: planted.toUpperCase(), action: "internal", marker: "m" },
			{ name: "r", action: "internal", marker: "m", kind: "person" },
		]) {
			const res = await send(`/v1/sites/${a.id}`, owner.headers, {
				method: "PATCH",
				body: { settings: { traffic_rules: [rule] } },
			});
			expect(res.status, JSON.stringify(rule)).toBe(400);
			const body = await json(res);
			expect(body.error.code).toBe("validation_failed");
			expect(
				body.error.fields.every((field: string) =>
					field.startsWith("settings.traffic_rules"),
				),
			).toBe(true);
			expect(JSON.stringify(body)).not.toContain("zz-planted");
		}
		expect(
			sites.sites.find((site) => site.id === a.id)?.settings.traffic_rules,
		).toEqual(RULES);
	});
});

describe("the share of a rule (#114, review)", () => {
	it("is null with nothing to measure against, and says when a rule took most of a site's traffic", async () => {
		const sites = fakeSiteStore();
		const owners = fakeOwnerStore();
		const site = await sites.create({
			...NEW_SITE,
			slug: "eaten",
			name: "E",
			hostnames: ["eaten.test"],
			settings: { traffic_rules: RULES },
		});
		const run = async (answer: TrafficCounts, stored: number) => {
			const app = createApp(
				testOptions({
					dashboardOrigin: "http://127.0.0.1:9",
					sites,
					owners,
					store: countingStore(stored, stored).store,
					trafficCountStore: fakeTrafficCountStore(answer),
				}),
			);
			const owner = await ownerSession(owners);
			const res = await requestFromPeer(
				app,
				"127.0.0.1",
				`/v1/sites/${site.id}/traffic-rules?${RANGE}`,
				{ headers: owner.headers },
			);
			return json(res);
		};
		const none = await run({ rules: [], days: [] }, 0);
		expect(none.total_share).toBeNull();
		expect(none.rules.map((rule: { share: unknown }) => rule.share)).toEqual([
			null,
			null,
			null,
		]);
		const eaten = await run(
			{ rules: [{ rule: "office", count: 950 }], days: [] },
			50,
		);
		expect(eaten.rules[1]).toMatchObject({ name: "office", share: 0.95 });
		// Many rules that each take a little take a lot together.
		const spread = await run(
			{
				rules: [
					{ rule: "uptime", count: 20 },
					{ rule: "office", count: 20 },
					{ rule: "e2e", count: 20 },
				],
				days: [],
			},
			40,
		);
		expect(spread.rules.map((rule: { share: number }) => rule.share)).toEqual([
			0.2, 0.2, 0.2,
		]);
		expect(spread.total_share).toBe(0.6);
	});
});

describe("the count a share is measured against (#114, recheck)", () => {
	it("is asked of the event store over the UTC days of the range, the day after the last as the end", async () => {
		const sites = fakeSiteStore();
		const owners = fakeOwnerStore();
		const site = await sites.create({
			...NEW_SITE,
			slug: "measured",
			name: "M",
			hostnames: ["measured.test"],
			settings: { traffic_rules: RULES },
		});
		const counting = countingStore(5, 5);
		const app = createApp(
			testOptions({
				dashboardOrigin: "http://127.0.0.1:9",
				sites,
				owners,
				store: counting.store,
				trafficCountStore: fakeTrafficCountStore(),
			}),
		);
		const owner = await ownerSession(owners);
		await requestFromPeer(
			app,
			"127.0.0.1",
			`/v1/sites/${site.id}/traffic-rules?${RANGE}`,
			{ headers: owner.headers },
		);
		expect(counting.asked).toEqual([
			{
				siteId: site.id,
				from: new Date("2026-12-01T00:00:00.000Z"),
				to: new Date("2026-12-11T00:00:00.000Z"),
			},
		]);
	});
});
