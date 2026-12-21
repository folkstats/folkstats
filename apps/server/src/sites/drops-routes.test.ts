import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { createDropCounter } from "../drops.js";
import { createLogger } from "../log.js";
import {
	fakeDropStore,
	fakeKeyStore,
	fakeOwnerStore,
	fakeSiteStore,
	ownerSession,
	requestFromPeer,
	testKey,
	testOptions,
} from "../test-helpers.js";

/**
 * The routes that read the drop counters (#66), on stores in memory. The
 * integration tests run the same on Postgres, through ingest.
 */

const NEW_SITE = {
	timeZone: "UTC",
	baseCurrency: "USD",
	settings: {},
};

async function setup() {
	const sites = fakeSiteStore();
	const owners = fakeOwnerStore();
	const keys = fakeKeyStore();
	const dropStore = fakeDropStore();
	const a = await sites.create({
		...NEW_SITE,
		slug: "a",
		name: "A",
		hostnames: ["a.test"],
	});
	const b = await sites.create({
		...NEW_SITE,
		slug: "b",
		name: "B",
		hostnames: ["b.test"],
	});
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			sites,
			owners,
			keys,
			dropStore,
		}),
	);
	const owner = await ownerSession(owners);
	const today = new Date().toISOString().slice(0, 10);
	await dropStore.addDrops([
		{ siteId: a.id, day: today, reason: "site_rate", count: 4 },
		{ siteId: a.id, day: today, reason: "hostname_not_allowed", count: 1 },
		{ siteId: a.id, day: "2026-01-05", reason: "site_rate", count: 2 },
		{ siteId: b.id, day: today, reason: "address_rate", count: 9 },
		{ siteId: null, day: today, reason: "unknown_site", count: 7 },
	]);
	const get = (path: string, headers: Record<string, string>) =>
		requestFromPeer(app, "127.0.0.1", path, { headers });
	return { app, sites, keys, owner, a, b, today, get };
}

describe("GET /v1/sites/{id}/drops (#66)", () => {
	it("answers one site's drops by reason and by day, over the last 30 days by default", async () => {
		const { owner, a, today, get } = await setup();
		const res = await get(`/v1/sites/${a.id}/drops`, owner.headers);
		expect(res.status).toBe(200);
		// biome-ignore lint/suspicious/noExplicitAny: an answer read by a test
		const body: any = await res.json();
		expect(body).toMatchObject({ site_id: a.id, to: today, total: 5 });
		expect((Date.parse(body.to) - Date.parse(body.from)) / 86_400_000).toBe(29);
		expect(body.reasons).toEqual([
			{ reason: "site_rate", count: 4 },
			{ reason: "hostname_not_allowed", count: 1 },
		]);
		expect(body.days).toEqual([
			{ day: today, reason: "hostname_not_allowed", count: 1 },
			{ day: today, reason: "site_rate", count: 4 },
		]);
	});

	it("reads the range it is given, both days included", async () => {
		const { owner, a, get } = await setup();
		const res = await get(
			`/v1/sites/${a.id}/drops?from=2026-01-05&to=2026-01-05`,
			owner.headers,
		);
		expect(await res.json()).toMatchObject({
			from: "2026-01-05",
			to: "2026-01-05",
			total: 2,
			days: [{ day: "2026-01-05", reason: "site_rate", count: 2 }],
		});
	});

	it("refuses a day that is not one, a range that runs backwards and one over 366 days, naming the field", async () => {
		const { owner, a, get } = await setup();
		for (const [query, field] of [
			["from=2026-02-30", "from"],
			["to=yesterday", "to"],
			["from=2026-03-02&to=2026-03-01", "from"],
			["from=2025-01-01&to=2026-12-31", "from"],
		] as const) {
			const res = await get(`/v1/sites/${a.id}/drops?${query}`, owner.headers);
			expect(res.status, query).toBe(400);
			// biome-ignore lint/suspicious/noExplicitAny: an answer read by a test
			const body: any = await res.json();
			expect(body.error.code).toBe("validation_failed");
			expect(body.error.fields).toEqual([field]);
			expect(JSON.stringify(body)).not.toContain("yesterday");
		}
	});

	it("answers 404 for a site that does not exist", async () => {
		const { owner, get } = await setup();
		const res = await get(
			"/v1/sites/00000000-0000-4000-8000-000000000099/drops",
			owner.headers,
		);
		expect(res.status).toBe(404);
	});

	it("is read with the read scope, and a key restricted to another site gets 404", async () => {
		const { keys, a, b, get } = await setup();
		const read = await testKey(keys, { scopes: ["read"] });
		expect((await get(`/v1/sites/${a.id}/drops`, read.headers)).status).toBe(
			200,
		);
		const manage = await testKey(keys, { scopes: ["manage", "ingest"] });
		expect((await get(`/v1/sites/${a.id}/drops`, manage.headers)).status).toBe(
			403,
		);
		const onlyB = await testKey(keys, { scopes: ["read"], siteId: b.id });
		expect((await get(`/v1/sites/${b.id}/drops`, onlyB.headers)).status).toBe(
			200,
		);
		expect((await get(`/v1/sites/${a.id}/drops`, onlyB.headers)).status).toBe(
			404,
		);
		expect((await get(`/v1/sites/${a.id}/drops`, {})).status).toBe(401);
	});
});

describe("GET /v1/drops (#66)", () => {
	it("answers the drops that named no site, and nothing of any site", async () => {
		const { owner, today, get } = await setup();
		const res = await get("/v1/drops", owner.headers);
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			site_id: null,
			total: 7,
			reasons: [{ reason: "unknown_site", count: 7 }],
			days: [{ day: today, reason: "unknown_site", count: 7 }],
		});
	});

	it("is for the owner and a read key for every site, and refuses a key restricted to a site", async () => {
		const { keys, b, get } = await setup();
		const read = await testKey(keys, { scopes: ["read"] });
		expect((await get("/v1/drops", read.headers)).status).toBe(200);
		const onlyB = await testKey(keys, { scopes: ["read"], siteId: b.id });
		expect((await get("/v1/drops", onlyB.headers)).status).toBe(403);
		expect((await get("/v1/drops", {})).status).toBe(401);
	});
});

describe("the counts through the counter", () => {
	it("reach the route once the counter has written them", async () => {
		const sites = fakeSiteStore();
		const owners = fakeOwnerStore();
		const dropStore = fakeDropStore();
		const drops = createDropCounter({
			store: dropStore,
			logger: createLogger(() => {}),
		});
		const a = await sites.create({
			...NEW_SITE,
			slug: "a",
			name: "A",
			hostnames: ["a.test"],
		});
		const app = createApp(
			testOptions({
				dashboardOrigin: "http://127.0.0.1:9",
				sites,
				owners,
				dropStore,
				drops,
			}),
		);
		const owner = await ownerSession(owners);
		await requestFromPeer(app, "127.0.0.1", "/api/event", {
			method: "POST",
			headers: { "content-type": "text/plain" },
			body: JSON.stringify({
				site: a.siteKey,
				type: "pageview",
				url: "https://elsewhere.test/",
			}),
		});
		await drops.flush();
		const res = await requestFromPeer(
			app,
			"127.0.0.1",
			`/v1/sites/${a.id}/drops`,
			{
				headers: owner.headers,
			},
		);
		expect(((await res.json()) as { reasons: unknown }).reasons).toEqual([
			{ reason: "hostname_not_allowed", count: 1 },
		]);
	});
});

describe("the review of #66: the days the routes take", () => {
	it("refuses a day outside the years 2000 to 2100 with a 400 that names the field, and keeps the default range inside them", async () => {
		const { owner, a, get } = await setup();
		for (const [query, fields] of [
			["from=0000-01-01&to=0000-01-31", ["from", "to"]],
			["to=0000-01-15", ["to"]],
			["from=1999-12-01&to=1999-12-31", ["from", "to"]],
			["from=2101-01-01&to=2101-01-02", ["from", "to"]],
		] as const) {
			for (const path of ["/v1/drops", `/v1/sites/${a.id}/drops`]) {
				const res = await get(`${path}?${query}`, owner.headers);
				expect(res.status, `${path}?${query}`).toBe(400);
				// biome-ignore lint/suspicious/noExplicitAny: an answer read by a test
				const body: any = await res.json();
				expect(body.error.code).toBe("validation_failed");
				expect(body.error.fields).toEqual(fields);
			}
		}
		const early = await get("/v1/drops?to=2000-01-10", owner.headers);
		expect(early.status).toBe(200);
		expect(await early.json()).toMatchObject({
			from: "2000-01-01",
			to: "2000-01-10",
		});
	});
});

describe("the review of #66: a counter that cannot write", () => {
	async function withCounter(
		store: Parameters<typeof createDropCounter>[0]["store"],
		maxRows?: number,
	) {
		const sites = fakeSiteStore();
		const owners = fakeOwnerStore();
		const drops = createDropCounter({
			store,
			logger: createLogger(() => {}),
			now: () => new Date("2026-12-09T10:00:00Z"),
			...(maxRows === undefined ? {} : { maxRows }),
		});
		const a = await sites.create({
			...NEW_SITE,
			slug: "a",
			name: "A",
			hostnames: ["a.test"],
		});
		const app = createApp(
			testOptions({
				dashboardOrigin: "http://127.0.0.1:9",
				sites,
				owners,
				dropStore: fakeDropStore(),
				drops,
			}),
		);
		const owner = await ownerSession(owners);
		const read = async (path: string) => {
			const res = await requestFromPeer(app, "127.0.0.1", path, {
				headers: owner.headers,
			});
			// biome-ignore lint/suspicious/noExplicitAny: an answer read by a test
			return (await res.json()) as any;
		};
		return { drops, a, read };
	}

	it("says the counts are incomplete when a write failed and when counts were lost", async () => {
		const failing = {
			addDrops: async () => {
				throw Object.assign(new Error("down"), { code: "57P01" });
			},
		};
		const { drops, a, read } = await withCounter(failing, 1);
		drops.note(a.id, "site_rate");
		drops.note(null, "unknown_site");
		await drops.flush();
		for (const path of ["/v1/drops", `/v1/sites/${a.id}/drops`]) {
			const body = await read(path);
			expect(body.total, path).toBe(0);
			expect(body.counter, path).toMatchObject({
				complete: false,
				failing: true,
				failed_writes: 1,
				lost: 1,
			});
			expect(typeof body.counter.last_failed_at).toBe("string");
			expect(typeof body.counter.since).toBe("string");
		}
	});

	it("says the counts are complete when every write went through", async () => {
		const { drops, a, read } = await withCounter({ addDrops: async () => {} });
		drops.note(a.id, "site_rate");
		await drops.flush();
		expect((await read("/v1/drops")).counter).toMatchObject({
			complete: true,
			failing: false,
			failed_writes: 0,
			last_failed_at: null,
			lost: 0,
		});
	});

	it("says so when the server keeps no counter, so nothing is counted", async () => {
		const { owner, get } = await setup();
		const body = await (await get("/v1/drops", owner.headers)).json();
		expect((body as { counter: unknown }).counter).toBeNull();
	});
});
