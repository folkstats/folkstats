import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { EXIT, run } from "./run.js";
import { type FakeApi, type Routes, startFakeApi } from "./testing/fake-api.js";
import { siteFixture, trackingPlanFixture } from "./testing/fixtures.js";
import { HOSTILE_TERMINAL, RAW_UNSAFE } from "./testing/hostile.js";
import { fakeApiKey } from "./testing/secrets.js";

/**
 * `sites tracking-plan` and the `--strict` flag (#192), against a fake of the
 * API on a loopback port.
 */

let home = "";
let api: FakeApi | undefined;
const key = fakeApiKey();

beforeAll(() => {
	home = mkdtempSync(join(tmpdir(), "mm-cli-plan-"));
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

describe("sites tracking-plan (#192)", () => {
	it("prints the plan with its strict setting, and the answer with --json", async () => {
		const plan = trackingPlanFixture({ site_id: SITE.id });
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [SITE] } },
			"GET /v1/sites/{id}/tracking-plan": { status: 200, body: plan },
		});
		const result = await cli(["sites", "tracking-plan", "shop"]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(fake.requests.map((r) => `${r.method} ${r.route}`)).toEqual([
			"GET /v1/sites",
			"GET /v1/sites/{id}/tracking-plan",
		]);
		expect(result.out).toMatch(/strict\s+yes/);
		expect(result.out).toMatch(/section\s+string\s+The part of the site\./);
		expect(result.out).toMatch(/signup\s+A person finished signing up\./);
		expect(result.out).toMatch(
			/signup\s+plan\s+string\s+The plan they chose\./,
		);
		const json = await cli(["sites", "tracking-plan", SITE.id, "--json"]);
		expect(JSON.parse(json.out)).toEqual(plan);
	});

	it("shows which events count as conversions even outside strict mode", async () => {
		const body = trackingPlanFixture({
			site_id: SITE.id,
			strict: false,
			events: {
				signup: { description: "Joins", properties: {}, conversion: true },
			},
		});
		await serve({ "GET /v1/sites/{id}/tracking-plan": { status: 200, body } });
		expect((await cli(["sites", "tracking-plan", SITE.id])).out).toContain(
			"Conversion. Joins",
		);
	});

	it("says what an empty plan means, in strict mode and out of it", async () => {
		const empty = { page_properties: {}, events: {} };
		await serve({
			"GET /v1/sites/{id}/tracking-plan": {
				status: 200,
				body: trackingPlanFixture({ site_id: SITE.id, strict: true, ...empty }),
			},
		});
		const on = await cli(["sites", "tracking-plan", SITE.id]);
		expect(on.out).toContain(
			"Strict mode is on and the plan declares no events, so every custom event is dropped.",
		);
		await api?.close();
		await serve({
			"GET /v1/sites/{id}/tracking-plan": {
				status: 200,
				body: trackingPlanFixture({
					site_id: SITE.id,
					strict: false,
					...empty,
				}),
			},
		});
		const off = await cli(["sites", "tracking-plan", SITE.id]);
		expect(off.out).toContain(
			"Strict mode is off, so nothing is dropped for the site's plan.",
		);
		expect(off.out).toContain("The plan declares no events.");
	});

	it("escapes every name, key and description the server sends", async () => {
		const hostile = Object.values(HOSTILE_TERMINAL);
		const plan = trackingPlanFixture({
			site_id: SITE.id,
			page_properties: Object.fromEntries(
				hostile.map((value, i) => [
					`${value}${i}`,
					{ type: "string" as const, description: value },
				]),
			),
			events: Object.fromEntries(
				hostile.map((value, i) => [
					`${value}${i}`,
					{
						description: value,
						properties: {
							[value]: { type: "number" as const, description: value },
						},
					},
				]),
			),
		});
		await serve({
			"GET /v1/sites/{id}/tracking-plan": { status: 200, body: plan },
		});
		for (const args of [[], ["--json"]]) {
			const result = await cli(["sites", "tracking-plan", SITE.id, ...args]);
			expect(result.code).toBe(EXIT.ok);
			for (const line of result.out.split("\n")) {
				expect(line).not.toMatch(RAW_UNSAFE);
			}
		}
	});
});

describe("--strict (#192)", () => {
	it("sites update sends the strict setting, and sites show prints it", async () => {
		const fake = await serve({
			"PATCH /v1/sites/{id}": {
				status: 200,
				body: { ...SITE, settings: { ...SITE.settings, strict: true } },
			},
		});
		const result = await cli(["sites", "update", SITE.id, "--strict", "true"]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(JSON.parse(fake.requests[0]?.body ?? "")).toEqual({
			settings: { strict: true },
		});
		expect(result.out).toMatch(/strict mode\s+yes/);
	});

	it("sites create takes it too", async () => {
		const fake = await serve({ "POST /v1/sites": { status: 201, body: SITE } });
		const result = await cli([
			"sites",
			"create",
			"--name",
			"S",
			"--slug",
			"s",
			"--hostname",
			"s.example",
			"--strict",
			"false",
		]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(JSON.parse(fake.requests[0]?.body ?? "")).toEqual({
			name: "S",
			slug: "s",
			hostnames: ["s.example"],
			settings: { analytics_mode: "privacy", strict: false },
		});
	});

	it("refuses any value but true or false, and sends nothing", async () => {
		const fake = await serve({
			"PATCH /v1/sites/{id}": { status: 200, body: SITE },
		});
		for (const value of ["yes", "null", "1"]) {
			const result = await cli(["sites", "update", SITE.id, "--strict", value]);
			expect(result.code, value).toBe(EXIT.usage);
			expect(result.err).toContain("--strict takes true or false.");
		}
		expect(fake.requests).toEqual([]);
	});
});
