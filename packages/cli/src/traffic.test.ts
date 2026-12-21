import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { EXIT, run } from "./run.js";
import { type FakeApi, type Routes, startFakeApi } from "./testing/fake-api.js";
import { siteFixture, trafficRulesFixture } from "./testing/fixtures.js";
import { RAW_UNSAFE } from "./testing/hostile.js";
import { fakeApiKey } from "./testing/secrets.js";

/**
 * `traffic rules` (#114), against a fake of the API on a loopback port.
 */

let home = "";
let api: FakeApi | undefined;
const key = fakeApiKey();

beforeAll(() => {
	home = mkdtempSync(join(tmpdir(), "mm-cli-traffic-"));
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

describe("traffic rules", () => {
	it("prints each rule with what it matches on and its count, the retired counts, escapes every string, and passes the answer with --json", async () => {
		const answer = trafficRulesFixture({ site_id: SITE.id });
		answer.rules.push({
			name: "job",
			server_marker: "worker",
			action: "agent",
			count: 0,
			share: 0,
		});
		const fake = await serve({
			"GET /v1/sites/{id}/traffic-rules": { status: 200, body: answer },
		});
		const result = await cli(["traffic", "rules", SITE.id]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(fake.requests[0]?.path).toBe(`/v1/sites/${SITE.id}/traffic-rules`);
		expect(result.out).toMatch(
			/uptime\s+user_agent\s+molted-pinger\s+internal\s+6\s+6\.0%/,
		);
		expect(result.out).toMatch(
			/office\s+address\s+203\.0\.113\.0\/24\s+internal\s+0\s+0\.0%/,
		);
		expect(result.out).toMatch(/old-office\s+1\s+1\.0%/);
		expect(result.out).toMatch(/stored events\s+91/);
		expect(result.out).toMatch(/all rules\s+9\.0%/);
		expect(result.out).toContain("public");
		expect(result.out).toMatch(/job\s+server_marker\s+worker\s+agent/);
		expect(result.out).not.toContain("more than half");
		expect(result.out).toMatch(/total\s+9/);
		expect(RAW_UNSAFE.test(result.out.replaceAll("\n", ""))).toBe(false);
		const json = await cli(["traffic", "rules", SITE.id, "--json"]);
		expect(JSON.parse(json.out)).toEqual(answer);
	});

	it("passes the range, and refuses a bad day and sends nothing", async () => {
		const fake = await serve({
			"GET /v1/sites/{id}/traffic-rules": {
				status: 200,
				body: trafficRulesFixture(),
			},
		});
		const result = await cli([
			"traffic",
			"rules",
			SITE.id,
			"--from",
			"2026-12-01",
			"--to",
			"2026-12-09",
		]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(fake.requests[0]?.query.get("from")).toBe("2026-12-01");
		expect(fake.requests[0]?.query.get("to")).toBe("2026-12-09");
		const bad = await cli(["traffic", "rules", SITE.id, "--from", "today"]);
		expect(bad.code).toBe(EXIT.usage);
		expect(fake.requests).toHaveLength(1);
	});

	it("says how to add a rule when the site has none, and never says nothing matched when the counter is blind", async () => {
		await serve({
			"GET /v1/sites/{id}/traffic-rules": {
				status: 200,
				body: trafficRulesFixture({
					total: 0,
					rules: [],
					retired: [],
					days: [],
					counter: null,
				}),
			},
		});
		const result = await cli(["traffic", "rules", SITE.id]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(result.out).toContain("This site has no traffic rules.");
		expect(result.out).toContain("keeps no traffic counter");
	});

	it("is shown by sites show as the number of rules", async () => {
		await serve({
			"GET /v1/sites/{id}": {
				status: 200,
				body: siteFixture({
					...SITE,
					settings: {
						...SITE.settings,
						traffic_rules: [
							{ name: "e2e", action: "internal", marker: "e2e-run" },
						],
					},
				}),
			},
		});
		const shown = await cli(["sites", "show", SITE.id]);
		expect(shown.out).toMatch(/traffic rules\s+1/);
	});
});

describe("traffic rules, a rule that takes most of a site", () => {
	it("says so plainly, and shows a dash for a share with nothing to measure", async () => {
		const answer = trafficRulesFixture();
		await serve({
			"GET /v1/sites/{id}/traffic-rules": {
				status: 200,
				body: {
					...answer,
					rules: [
						{ ...answer.rules[0], count: 900, share: 0.9 },
						{ ...answer.rules[1], count: 0, share: null },
					],
				},
			},
		});
		const result = await cli(["traffic", "rules", SITE.id]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(result.out).toMatch(/uptime.*90\.0%/);
		expect(result.out).toMatch(/office.*\s-$/m);
		expect(result.out).toContain("more than half");
	});
});

describe("traffic rules, many rules that take most of a site together (recheck)", () => {
	it("warns on the share of every rule together, when no one rule passes half", async () => {
		const answer = trafficRulesFixture();
		await serve({
			"GET /v1/sites/{id}/traffic-rules": {
				status: 200,
				body: {
					...answer,
					total_share: 0.6,
					rules: answer.rules.map((rule) => ({ ...rule, share: 0.2 })),
					retired: [],
				},
			},
		});
		const result = await cli(["traffic", "rules", SITE.id]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(result.out).toMatch(/all rules\s+60\.0%/);
		expect(result.out).toContain("together took more than half");
	});
});
