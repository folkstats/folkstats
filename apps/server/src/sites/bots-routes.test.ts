import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { createBotCounter } from "../bots/counter.js";
import { BOT_RULES, EMPTY_USER_AGENT } from "../bots/rules.js";
import { createLogger } from "../log.js";
import type {
	BotCountQuery,
	BotCountStore,
	BotCounts,
} from "../store/bot-count-store.js";
import {
	fakeKeyStore,
	fakeOwnerStore,
	fakeSiteStore,
	ownerSession,
	requestFromPeer,
	testKey,
	testOptions,
} from "../test-helpers.js";

/**
 * The route that reads the counts of declared bots (#57), and the site
 * setting that chooses between counting and dropping them, on stores in
 * memory. The integration tests run the counts on Postgres, through ingest.
 */

const NEW_SITE = { timeZone: "UTC", baseCurrency: "USD", settings: {} };

const COUNTS: BotCounts = {
	bots: [
		{ bot: "GPTBot", count: 7 },
		{ bot: EMPTY_USER_AGENT, count: 2 },
		{ bot: "RetiredBot", count: 1 },
	],
	days: [
		{ day: "2026-12-09", bot: "GPTBot", count: 3 },
		{ day: "2026-12-10", bot: "GPTBot", count: 4 },
	],
	paths: [
		{ bot: "GPTBot", path: "/pricing", count: 5 },
		{ bot: "GPTBot", path: null, count: 2 },
	],
	pathsComplete: false,
};

function fakeBotCountStore(): BotCountStore & { queries: BotCountQuery[] } {
	const queries: BotCountQuery[] = [];
	return {
		queries,
		addBotCounts: async () => {},
		listBotCounts: async (query) => {
			queries.push(query);
			return COUNTS;
		},
	};
}

async function setup() {
	const sites = fakeSiteStore();
	const owners = fakeOwnerStore();
	const keys = fakeKeyStore();
	const botCountStore = fakeBotCountStore();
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
		settings: { declared_bots: "drop" },
	});
	const botCounts = createBotCounter({
		store: botCountStore,
		logger: createLogger(() => {}),
	});
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			sites,
			owners,
			keys,
			botCountStore,
			botCounts,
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
	return { sites, keys, owner, a, b, send, botCountStore };
}

// biome-ignore lint/suspicious/noExplicitAny: an answer read by a test
const json = async (res: Response): Promise<any> => res.json();

describe("GET /v1/sites/{id}/bots (#57)", () => {
	it("answers the counts by bot with its group, by day and by path, with the rules version and the counter", async () => {
		const { owner, a, send, botCountStore } = await setup();
		const res = await send(`/v1/sites/${a.id}/bots`, owner.headers);
		expect(res.status).toBe(200);
		const body = await json(res);
		const today = new Date().toISOString().slice(0, 10);
		expect(body).toMatchObject({
			site_id: a.id,
			to: today,
			declared_bots: "count",
			rules_version: BOT_RULES.version,
			path_cap: 200,
			total: 10,
			paths_complete: false,
		});
		expect(body.bots).toEqual([
			{ bot: "GPTBot", group: "ai", count: 7 },
			{ bot: EMPTY_USER_AGENT, group: "empty", count: 2 },
			// A name a later rules file dropped has no group, and is still shown.
			{ bot: "RetiredBot", group: null, count: 1 },
		]);
		expect(body.days).toEqual(COUNTS.days);
		expect(body.paths).toEqual(COUNTS.paths);
		expect(body.counter).toMatchObject({ complete: true, lost: 0 });
		expect(botCountStore.queries[0]).toMatchObject({
			siteId: a.id,
			to: today,
			pathLimit: 100,
		});
		expect(botCountStore.queries[0]?.bot).toBeUndefined();
	});

	it("takes one bot by its name in the rules file, and a limit", async () => {
		const { owner, a, send, botCountStore } = await setup();
		const res = await send(
			`/v1/sites/${a.id}/bots?bot=GPTBot&limit=5&from=2026-12-01&to=2026-12-10`,
			owner.headers,
		);
		expect(res.status).toBe(200);
		expect(botCountStore.queries[0]).toEqual({
			siteId: a.id,
			from: "2026-12-01",
			to: "2026-12-10",
			bot: "GPTBot",
			pathLimit: 5,
		});
		const empty = await send(
			`/v1/sites/${a.id}/bots?bot=${encodeURIComponent(EMPTY_USER_AGENT)}`,
			owner.headers,
		);
		expect(empty.status).toBe(200);
	});

	it("refuses a bot the rules file does not name, a bad limit and a bad range, naming the field and never the value", async () => {
		const { owner, a, send } = await setup();
		const cases: [string, string][] = [
			["bot=<script>nobot</script>", "bot"],
			["bot=gptbot", "bot"],
			["limit=0", "limit"],
			["limit=1001", "limit"],
			["limit=ten", "limit"],
			["from=yesterday", "from"],
			["from=2026-12-10&to=2026-12-01", "from"],
		];
		for (const [query, field] of cases) {
			const res = await send(`/v1/sites/${a.id}/bots?${query}`, owner.headers);
			expect(res.status, query).toBe(400);
			const body = await json(res);
			expect(body.error.code).toBe("validation_failed");
			expect(body.error.fields).toEqual([field]);
			const text = JSON.stringify(body);
			expect(text).not.toContain("nobot");
			expect(text).not.toContain("yesterday");
			expect(text).not.toContain("ten");
		}
	});

	it("is read with the read scope, and a key restricted to another site gets 404", async () => {
		const { keys, a, b, send } = await setup();
		const read = await testKey(keys, { scopes: ["read"] });
		expect((await send(`/v1/sites/${a.id}/bots`, read.headers)).status).toBe(
			200,
		);
		const ingestOnly = await testKey(keys, { scopes: ["ingest"] });
		expect(
			(await send(`/v1/sites/${a.id}/bots`, ingestOnly.headers)).status,
		).toBe(403);
		const onlyB = await testKey(keys, { scopes: ["read"], siteId: b.id });
		expect((await send(`/v1/sites/${a.id}/bots`, onlyB.headers)).status).toBe(
			404,
		);
		expect((await send(`/v1/sites/${b.id}/bots`, onlyB.headers)).status).toBe(
			200,
		);
		expect((await send(`/v1/sites/${a.id}/bots`, {})).status).toBe(401);
	});

	it("says which setting is in force", async () => {
		const { owner, b, send } = await setup();
		const body = await json(
			await send(`/v1/sites/${b.id}/bots`, owner.headers),
		);
		expect(body.declared_bots).toBe("drop");
	});
});

describe("scored traffic bounds (#113)", () => {
	for (const [key, min, max] of [
		["speed", 20, 240],
		["regular", 8, 120],
		["breadth", 15, 240],
		["script_free", 8, 240],
		["burst", 5, 100],
	] as const) {
		it(`holds the lower and upper limits for ${key}`, async () => {
			const { owner, a, send } = await setup();
			const patch = (n: number) =>
				send(`/v1/sites/${a.id}`, owner.headers, {
					method: "PATCH",
					body: { settings: { bot_thresholds: { [key]: n } } },
				});
			for (const n of [min, max]) expect((await patch(n)).status).toBe(200);
			for (const n of [min - 1, max + 1, min + 0.5])
				expect((await patch(n)).status).toBe(400);
		});
	}
	it("refuses unknown modes and thresholds", async () => {
		const { owner, a, send } = await setup();
		for (const settings of [
			{ bots: "drop" },
			{ bot_thresholds: { headers: 3 } },
		]) {
			expect(
				(
					await send(`/v1/sites/${a.id}`, owner.headers, {
						method: "PATCH",
						body: { settings },
					})
				).status,
			).toBe(400);
		}
	});
});
describe("the declared_bots setting (#57)", () => {
	it("is count on a new site, and takes count and drop on create and update", async () => {
		const { owner, send } = await setup();
		const made = await send("/v1/sites", owner.headers, {
			method: "POST",
			body: { slug: "c", name: "C", hostnames: ["c.test"] },
		});
		expect(made.status).toBe(201);
		const site = await json(made);
		expect(site.settings.declared_bots).toBe("count");
		const dropped = await send(`/v1/sites/${site.id}`, owner.headers, {
			method: "PATCH",
			body: { settings: { declared_bots: "drop" } },
		});
		expect(dropped.status).toBe(200);
		expect((await json(dropped)).settings.declared_bots).toBe("drop");
		// Another key left out keeps it.
		const other = await send(`/v1/sites/${site.id}`, owner.headers, {
			method: "PATCH",
			body: { settings: { strict: true } },
		});
		expect((await json(other)).settings.declared_bots).toBe("drop");
		const made2 = await send("/v1/sites", owner.headers, {
			method: "POST",
			body: {
				slug: "d",
				name: "D",
				hostnames: ["d.test"],
				settings: { declared_bots: "drop" },
			},
		});
		expect((await json(made2)).settings.declared_bots).toBe("drop");
	});

	it("accepts keep on update (#213)", async () => {
		const { owner, a, send } = await setup();
		const res = await send(`/v1/sites/${a.id}`, owner.headers, {
			method: "PATCH",
			body: { settings: { declared_bots: "keep" } },
		});
		expect(res.status).toBe(200);
		expect((await json(res)).settings.declared_bots).toBe("keep");
	});

	it("refuses any other value by its field only", async () => {
		const { owner, a, send, sites } = await setup();
		for (const value of ["Keep", "block", 1, null]) {
			const res = await send(`/v1/sites/${a.id}`, owner.headers, {
				method: "PATCH",
				body: { settings: { declared_bots: value } },
			});
			expect(res.status, String(value)).toBe(400);
			const body = await json(res);
			expect(body.error.code).toBe("validation_failed");
			expect(body.error.fields).toEqual(["settings.declared_bots"]);
			expect(JSON.stringify(body)).not.toContain("block");
			const created = await send("/v1/sites", owner.headers, {
				method: "POST",
				body: {
					slug: "e",
					name: "E",
					hostnames: ["e.test"],
					settings: { declared_bots: value },
				},
			});
			expect(created.status, String(value)).toBe(400);
		}
		expect(
			sites.sites.find((site) => site.id === a.id)?.settings.declared_bots,
		).toBe("count");
	});
});

it("default kinds are nonempty, distinct and scoped to the site (#116)", async () => {
	const { owner, a, b, send } = await setup();
	const url = (id: string) => `/v1/sites/${id}`;
	const read = async (id: string) =>
		(await json(await send(url(id), owner.headers))).settings.default_kinds;
	const patch = (default_kinds: unknown) =>
		send(url(a.id), owner.headers, {
			method: "PATCH",
			body: { settings: { default_kinds } },
		});
	expect(await read(a.id)).toEqual(["person"]);
	const all = ["agent", "person", "bot", "crawler"];
	expect((await patch(all)).status).toBe(200);
	expect(await read(a.id)).toEqual(all);
	expect(await read(b.id)).toEqual(["person"]);
	for (const values of [
		[],
		["bot", "bot"],
		["unknown"],
		"person",
		null,
		["internal"],
	])
		expect((await patch(values)).status).toBe(400);
	expect(await read(a.id)).toEqual(all);
});

it("keeps bot totals but omits unsafe stored paths in Privacy mode", async () => {
	const { a, owner, send, botCountStore } = await setup();
	botCountStore.listBotCounts = async () => ({
		...COUNTS,
		pathsComplete: true,
		paths: [
			...COUNTS.paths,
			{ bot: "GPTBot", path: "/reset?token=hidden", count: 1 },
			{ bot: "GPTBot", path: "/accounts/22", count: 1 },
		],
	});
	const result = await json(
		await send(`/v1/sites/${a.id}/bots`, owner.headers),
	);
	expect(result.paths).toEqual(COUNTS.paths);
	expect(result.total).toBe(10);
	expect(result.paths_complete).toBe(false);
});
