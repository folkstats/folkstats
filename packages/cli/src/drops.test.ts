import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { EXIT, run } from "./run.js";
import { type FakeApi, type Routes, startFakeApi } from "./testing/fake-api.js";
import { dropsFixture, siteFixture } from "./testing/fixtures.js";
import { HOSTILE_TERMINAL } from "./testing/hostile.js";
import { fakeApiKey } from "./testing/secrets.js";

/**
 * `sites drops` and `drops` (#66), against a fake of the API on a loopback
 * port, and the limits on rate in `sites show`.
 */

let home = "";
let api: FakeApi | undefined;
const key = fakeApiKey();

beforeAll(() => {
	home = mkdtempSync(join(tmpdir(), "mm-cli-drops-"));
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

describe("sites drops", () => {
	it("prints a site's drops by reason and by day, and the answer with --json", async () => {
		const drops = dropsFixture({ site_id: SITE.id });
		const fake = await serve({
			"GET /v1/sites/{id}/drops": { status: 200, body: drops },
		});
		const result = await cli(["sites", "drops", SITE.id]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(fake.requests[0]?.path).toBe(`/v1/sites/${SITE.id}/drops`);
		expect(result.out).toContain("hostname_not_allowed");
		expect(result.out).toMatch(/total\s+12/);
		expect(result.out).toContain("2026-12-08");
		const json = await cli(["sites", "drops", SITE.id, "--json"]);
		expect(JSON.parse(json.out)).toEqual(drops);
	});

	it("finds the site by its slug and passes the range", async () => {
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [SITE] } },
			"GET /v1/sites/{id}/drops": {
				status: 200,
				body: dropsFixture({ site_id: SITE.id }),
			},
		});
		const result = await cli([
			"sites",
			"drops",
			"shop",
			"--from",
			"2026-12-01",
			"--to",
			"2026-12-09",
		]);
		expect(result.code, result.err).toBe(EXIT.ok);
		const asked = fake.requests.find((r) => r.path.endsWith("/drops"));
		expect(asked?.query.get("from")).toBe("2026-12-01");
		expect(asked?.query.get("to")).toBe("2026-12-09");
	});

	it("refuses a day that is not YYYY-MM-DD and sends nothing", async () => {
		const fake = await serve({});
		const result = await cli(["sites", "drops", SITE.id, "--from", "today"]);
		expect(result.code).toBe(EXIT.usage);
		expect(fake.requests).toEqual([]);
	});

	it("says so when nothing was dropped", async () => {
		await serve({
			"GET /v1/sites/{id}/drops": {
				status: 200,
				body: dropsFixture({ total: 0, reasons: [], days: [] }),
			},
		});
		const result = await cli(["sites", "drops", SITE.id]);
		expect(result.out).toContain("Nothing was dropped");
	});
});

describe("drops", () => {
	it("prints the drops that named no site", async () => {
		const fake = await serve({
			"GET /v1/drops": {
				status: 200,
				body: dropsFixture({
					site_id: null,
					total: 3,
					reasons: [{ reason: "unknown_site", count: 3 }],
					days: [{ day: "2026-12-08", reason: "unknown_site", count: 3 }],
				}),
			},
		});
		const result = await cli(["drops", "--to", "2026-12-09"]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(fake.requests[0]?.path).toBe("/v1/drops");
		expect(fake.requests[0]?.query.get("to")).toBe("2026-12-09");
		expect(result.out).toContain("unknown_site");
	});
});

describe("sites show", () => {
	it("prints the limits on rate in force", async () => {
		await serve({ "GET /v1/sites/{id}": { status: 200, body: SITE } });
		const result = await cli(["sites", "show", SITE.id]);
		expect(result.out).toMatch(/site rate\s+6000 a minute, burst 3000/);
		expect(result.out).toMatch(/address rate\s+600 a minute, burst 300/);
	});

	it("escapes text from the server in the drops it prints", async () => {
		await serve({
			"GET /v1/sites/{id}/drops": {
				status: 200,
				body: dropsFixture({
					from: HOSTILE_TERMINAL.clear_screen,
				}),
			},
		});
		const result = await cli(["sites", "drops", SITE.id]);
		expect(result.out).not.toContain("\u001b");
	});
});

describe("the review of #66: counts that may be incomplete", () => {
	const none = { total: 0, reasons: [], days: [] };
	const counter = (over: Record<string, unknown> = {}) => ({
		since: "2026-12-09T08:00:00.000Z",
		complete: true,
		failing: false,
		failed_writes: 0,
		last_failed_at: null,
		lost: 0,
		...over,
	});

	it("says nothing was dropped only when the counter is complete", async () => {
		await serve({
			"GET /v1/drops": {
				status: 200,
				body: {
					...dropsFixture({ site_id: null }),
					...none,
					counter: counter(),
				},
			},
		});
		const result = await cli(["drops"]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(result.out).toContain("Nothing was dropped in this range.");
	});

	it("says the counts are incomplete when a write failed or counts were lost, and --json carries why", async () => {
		const failing = counter({
			complete: false,
			failing: true,
			failed_writes: 4,
			last_failed_at: "2026-12-09T09:59:00.000Z",
			lost: 2,
		});
		await serve({
			"GET /v1/drops": {
				status: 200,
				body: { ...dropsFixture({ site_id: null }), ...none, counter: failing },
			},
		});
		const result = await cli(["drops"]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(result.out).not.toContain("Nothing was dropped");
		expect(result.out).toContain("The counts are incomplete");
		expect(result.out).toMatch(/lost\s+2/);
		expect(result.out).toMatch(/failed writes\s+4/);
		const json = await cli(["drops", "--json"]);
		expect(JSON.parse(json.out).counter).toEqual(failing);
	});

	it("says the server keeps no counter when it has none", async () => {
		await serve({
			"GET /v1/drops": {
				status: 200,
				body: { ...dropsFixture({ site_id: null }), ...none, counter: null },
			},
		});
		const result = await cli(["drops"]);
		expect(result.out).not.toContain("Nothing was dropped");
		expect(result.out).toContain("keeps no drop counter");
	});
});
