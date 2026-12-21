import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { EXIT, run } from "./run.js";
import { type FakeApi, type Routes, startFakeApi } from "./testing/fake-api.js";
import { botsFixture, siteFixture } from "./testing/fixtures.js";
import { RAW_UNSAFE } from "./testing/hostile.js";
import { fakeApiKey } from "./testing/secrets.js";

/**
 * `sites bots` and `--declared-bots` (#57), against a fake of the API on a
 * loopback port.
 */

let home = "";
let api: FakeApi | undefined;
const key = fakeApiKey();

beforeAll(() => {
	home = mkdtempSync(join(tmpdir(), "mm-cli-bots-"));
});
afterAll(() => {
	rmSync(home, { recursive: true, force: true });
});
afterEach(async () => {
	await api?.close();
	api = undefined;
});

async function serve(routes: Routes): Promise<FakeApi> {
	api = await startFakeApi(routes);
	return api;
}

async function cli(argv: string[]) {
	const out: string[] = [];
	const err: string[] = [];
	const code = await run(argv, {
		env: { HOME: home, METRICS_URL: api?.url, METRICS_API_KEY: key },
		out: (text) => out.push(text),
		err: (text) => err.push(text),
	});
	return { code, out: out.join("\n"), err: err.join("\n") };
}

const SITE = siteFixture();
SITE.settings.analytics_mode = "privacy";

describe("sites bots", () => {
	it("prints the bots with their groups and the paths, escapes a path, and passes the answer with --json", async () => {
		const bots = botsFixture({ site_id: SITE.id });
		const fake = await serve({
			"GET /v1/sites/{id}/bots": { status: 200, body: bots },
		});
		const result = await cli(["sites", "bots", SITE.id]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(fake.requests[0]?.path).toBe(`/v1/sites/${SITE.id}/bots`);
		expect(result.out).toMatch(/GPTBot\s+ai\s+6/);
		expect(result.out).toMatch(/Googlebot\s+search\s+3/);
		expect(result.out).toContain("/pricing");
		expect(result.out).toContain("(other)");
		expect(result.out).toMatch(/total\s+9/);
		expect(result.out).toContain("More paths were counted than are shown.");
		expect(RAW_UNSAFE.test(result.out.replaceAll("\n", ""))).toBe(false);
		const json = await cli(["sites", "bots", SITE.id, "--json"]);
		expect(JSON.parse(json.out)).toEqual(bots);
	});

	it("passes the range, the bot and the limit", async () => {
		const fake = await serve({
			"GET /v1/sites/{id}/bots": { status: 200, body: botsFixture() },
		});
		const result = await cli([
			"sites",
			"bots",
			SITE.id,
			"--from",
			"2026-12-01",
			"--to",
			"2026-12-09",
			"--bot",
			"GPTBot",
			"--limit",
			"5",
		]);
		expect(result.code, result.err).toBe(EXIT.ok);
		const asked = fake.requests[0];
		expect(asked?.query.get("from")).toBe("2026-12-01");
		expect(asked?.query.get("to")).toBe("2026-12-09");
		expect(asked?.query.get("bot")).toBe("GPTBot");
		expect(asked?.query.get("limit")).toBe("5");
	});

	it("refuses a bad day or limit and sends nothing", async () => {
		const fake = await serve({});
		for (const argv of [
			["--from", "today"],
			["--limit", "ten"],
		]) {
			const result = await cli(["sites", "bots", SITE.id, ...argv]);
			expect(result.code).toBe(EXIT.usage);
		}
		expect(fake.requests).toEqual([]);
	});

	it("says when nothing was counted, and when the site drops its bots instead", async () => {
		await serve({
			"GET /v1/sites/{id}/bots": {
				status: 200,
				body: botsFixture({
					declared_bots: "drop",
					total: 0,
					bots: [],
					days: [],
					paths: [],
					paths_complete: true,
				}),
			},
		});
		const result = await cli(["sites", "bots", SITE.id]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(result.out).toContain("No declared bot was counted in this range.");
		expect(result.out).toContain("declared_bot in sites drops");
	});

	it("never says nothing was counted when the counter is blind", async () => {
		await serve({
			"GET /v1/sites/{id}/bots": {
				status: 200,
				body: botsFixture({
					total: 0,
					bots: [],
					days: [],
					paths: [],
					paths_complete: true,
					counter: null,
				}),
			},
		});
		const result = await cli(["sites", "bots", SITE.id]);
		expect(result.out).toContain("keeps no bot counter");
		expect(result.out).not.toContain("No declared bot was counted");
	});
});

describe("--declared-bots (#57)", () => {
	it.each(["drop", "keep"] as const)(
		"sends %s on create and update, and sites show prints it",
		async (mode) => {
			const fake = await serve({
				"POST /v1/sites": { status: 201, body: SITE },
				"PATCH /v1/sites/{id}": { status: 200, body: SITE },
				"GET /v1/sites/{id}": {
					status: 200,
					body: siteFixture({
						...SITE,
						settings: { ...SITE.settings, declared_bots: mode },
					}),
				},
			});
			const created = await cli([
				"sites",
				"create",
				"--name",
				"Shop",
				"--slug",
				"shop",
				"--hostname",
				"shop.example",
				"--declared-bots",
				mode,
			]);
			expect(created.code, created.err).toBe(EXIT.ok);
			const post = fake.requests.find((r) => r.method === "POST");
			expect(JSON.parse(post?.body ?? "").settings).toEqual({
				analytics_mode: "privacy",
				declared_bots: mode,
			});
			const updated = await cli([
				"sites",
				"update",
				SITE.id,
				"--declared-bots",
				mode === "keep" ? mode : "count",
			]);
			expect(updated.code, updated.err).toBe(EXIT.ok);
			const patch = fake.requests.find((r) => r.method === "PATCH");
			expect(JSON.parse(patch?.body ?? "")).toEqual({
				settings: { declared_bots: mode === "keep" ? mode : "count" },
			});
			const shown = await cli(["sites", "show", SITE.id]);
			expect(shown.out).toMatch(new RegExp(`declared bots\\s+${mode}`));
		},
	);

	it("refuses unknown values and sends nothing", async () => {
		const fake = await serve({});
		const other = await cli([
			"sites",
			"update",
			SITE.id,
			"--declared-bots",
			"block",
		]);
		expect(other.code).toBe(EXIT.usage);
		expect(other.err).toContain("count, drop or keep");
		expect(fake.requests).toEqual([]);
	});
});

it("sites create, update and show handle default kinds (#116)", async () => {
	const fake = await serve({
		"POST /v1/sites": { status: 201, body: SITE },
		"PATCH /v1/sites/{id}": { status: 200, body: SITE },
		"GET /v1/sites/{id}": { status: 200, body: SITE },
	});
	const update = ["sites", "update", SITE.id, "--default-kinds"];
	for (const kinds of ["person,", "agent,agent", "robots", ""])
		expect((await cli([...update, kinds])).code).toBe(EXIT.usage);
	expect(fake.requests).toHaveLength(0);
	expect(
		(
			await cli([
				"sites",
				"create",
				"--name",
				"Shop",
				"--slug",
				"shop",
				"--hostname",
				"shop.example",
				"--default-kinds",
				"person,agent",
			])
		).code,
	).toBe(EXIT.ok);
	expect((await cli([...update, "crawler"])).code).toBe(EXIT.ok);
	expect(
		fake.requests.map((r) => JSON.parse(r.body).settings.default_kinds),
	).toEqual([["person", "agent"], ["crawler"]]);
	expect((await cli(["sites", "show", SITE.id])).out).toMatch(
		/default kinds\s+person/,
	);
});
