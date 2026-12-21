import { randomBytes, randomUUID } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONSENT_REQUIRED, configJsonSchema } from "@folkstats/core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { EXIT, run } from "./run.js";
import { type FakeApi, type Routes, startFakeApi } from "./testing/fake-api.js";
import {
	errorFixture,
	siteFixture,
	trackingPlanFixture,
} from "./testing/fixtures.js";
import { fakeApiKey } from "./testing/secrets.js";

/**
 * The config file's commands (#82). `validate` and `schema` run with no
 * server and no credentials. `apply` runs against a fake of the API on a
 * loopback port, which records every request, so a test sees what was sent.
 */

let dir = "";
let api: FakeApi | undefined;
const key = fakeApiKey();

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "mm-cli-config-"));
});
afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
});
afterEach(async () => {
	await api?.close();
	api = undefined;
});

async function serve(routes: Routes): Promise<FakeApi> {
	api = await startFakeApi(routes);
	return api;
}

interface Result {
	code: number;
	out: string;
	err: string;
	fetches: number;
}

async function cli(
	argv: string[],
	options: { server?: boolean } = {},
): Promise<Result> {
	const out: string[] = [];
	const err: string[] = [];
	let fetches = 0;
	const env: Record<string, string | undefined> = { HOME: dir };
	if (options.server !== false && api) {
		env.METRICS_URL = api.url;
		env.METRICS_API_KEY = key;
	}
	const code = await run(argv, {
		env,
		out: (text) => out.push(text),
		err: (text) => err.push(text),
		fetch: (request) => {
			fetches += 1;
			return fetch(request);
		},
	});
	return { code, out: out.join("\n"), err: err.join("\n"), fetches };
}

let files = 0;
/** Writes a config file into the test's folder and gives its path. */
function file(content: unknown): string {
	files += 1;
	const path = join(dir, `config-${files}.json`);
	writeFileSync(
		path,
		typeof content === "string" ? content : JSON.stringify(content),
	);
	return path;
}

const SITE = siteFixture();
it("plans and applies an identity change then pulls the actual settings #99", async () => {
	const settings = { identity_mode: "persistent", cookie_lifetime: "P30D" };
	const site = siteFixture();
	site.settings.require_consent = false;
	const deployed = { ...site, settings: { ...site.settings, ...settings } };
	let applied = false;
	const fake = await serve({
		"GET /v1/sites": () => ({
			status: 200,
			body: { sites: [applied ? deployed : site] },
		}),
		"PATCH /v1/sites/{id}": () => {
			applied = true;
			return { status: 200, body: deployed };
		},
		"GET /v1/sites/{id}/tracking-plan": {
			status: 200,
			body: {
				site_id: site.id,
				strict: false,
				page_properties: {},
				events: {},
			},
		},
		"GET /v1/sites/{id}/funnels": {
			status: 200,
			body: { funnels: [], next_after: null },
		},
	});
	const config = file({
		version: 1,
		site: { slug: site.slug, settings },
		privacy: { mode: "extended", require_consent: false },
	});
	const plan = await cli(["plan", config]);
	expect(plan.code).toBe(2);
	expect(plan.out).toContain("settings.identity_mode");
	expect(plan.out).toContain("settings.cookie_lifetime");
	expect((await cli(["apply", config])).code).toBe(0);
	expect(
		JSON.parse(fake.requests.find((r) => r.method === "PATCH")?.body ?? "{}"),
	).toEqual({ settings });
	expect((await cli(["plan", config])).code).toBe(0);
	const path = join(dir, "identity.json");
	expect((await cli(["pull", "--site", site.slug, path])).code).toBe(0);
	expect(JSON.parse(readFileSync(path, "utf8")).site.settings).toMatchObject(
		settings,
	);
});

it("plans and applies marker delivery then pulls the actual settings #449", async () => {
	const settings = { marker_automation: true };
	const site = siteFixture();
	site.settings.require_consent = false;
	const deployed = { ...site, settings: { ...site.settings, ...settings } };
	let applied = false;
	const fake = await serve({
		"GET /v1/sites": () => ({
			status: 200,
			body: { sites: [applied ? deployed : site] },
		}),
		"PATCH /v1/sites/{id}": () => {
			applied = true;
			return { status: 200, body: deployed };
		},
		"GET /v1/sites/{id}/tracking-plan": {
			status: 200,
			body: {
				site_id: site.id,
				strict: false,
				page_properties: {},
				events: {},
			},
		},
		"GET /v1/sites/{id}/funnels": {
			status: 200,
			body: { funnels: [], next_after: null },
		},
	});
	const config = file({
		version: 1,
		site: { slug: site.slug, settings },
		privacy: { mode: "extended", require_consent: false },
	});
	const plan = await cli(["plan", config]);
	expect(plan.code).toBe(2);
	expect(plan.out).toContain("settings.marker_automation");

	expect((await cli(["apply", config])).code).toBe(0);
	expect(
		JSON.parse(fake.requests.find((r) => r.method === "PATCH")?.body ?? "{}"),
	).toEqual({ settings });
	expect((await cli(["plan", config])).code).toBe(0);
	const path = join(dir, "markers.json");
	expect((await cli(["pull", "--site", site.slug, path])).code).toBe(0);
	expect(JSON.parse(readFileSync(path, "utf8")).site.settings).toMatchObject(
		settings,
	);
});

it("plans, applies and pulls only opaque recipient grants (#22)", async () => {
	const email = {
		recipients: [randomUUID()],
		digest: true,
		digest_weekday: 1,
		digest_mode: "combined",
		digest_search: false,
		digest_changes: false,
		silence: false,
		silence_window_minutes: 120,
		silence_threshold: 5,
		sales: "off",
		sales_test: false,
		daily_caps: { digest: 3, sale: 10, silence: 4 },
	};
	const settings = { email };
	const site = siteFixture();
	site.settings.require_consent = false;
	const deployed = { ...site, settings: { ...site.settings, ...settings } };
	let applied = false;
	const fake = await serve({
		"GET /v1/sites": () => ({
			status: 200,
			body: { sites: [applied ? deployed : site] },
		}),
		"PATCH /v1/sites/{id}": () => {
			applied = true;
			return { status: 200, body: deployed };
		},
		"GET /v1/sites/{id}/tracking-plan": {
			status: 200,
			body: {
				site_id: site.id,
				strict: false,
				page_properties: {},
				events: {},
			},
		},
		"GET /v1/sites/{id}/funnels": {
			status: 200,
			body: { funnels: [], next_after: null },
		},
	});
	const config = file({
		version: 1,
		site: { slug: site.slug },
		email,
		privacy: { mode: "extended", require_consent: false },
	});
	const plan = await cli(["plan", config]);
	expect(plan.code).toBe(2);
	expect(plan.out).toContain("email");

	expect((await cli(["apply", config])).code).toBe(0);
	expect(
		JSON.parse(fake.requests.find((r) => r.method === "PATCH")?.body ?? "{}"),
	).toEqual({ settings });
	expect((await cli(["plan", config])).code).toBe(0);
	const path = join(dir, "email.json");
	expect((await cli(["pull", "--site", site.slug, path])).code).toBe(0);
	expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject(settings);
});

/** A file that declares exactly what SITE holds. */
function matching(): Record<string, unknown> {
	return {
		$schema: "./metrics.config.schema.json",
		version: 1,
		site: {
			slug: SITE.slug,
			name: SITE.name,
			hostnames: SITE.hostnames,
			time_zone: SITE.time_zone,
			base_currency: SITE.base_currency,
			settings: {
				excluded_paths: SITE.settings.excluded_paths,
				allowed_params: SITE.settings.allowed_params,
				stale_after_minutes: SITE.settings.stale_after_minutes,
			},
		},
		privacy: { require_consent: false, respect_gpc: true },
	};
}

/** The site as it is once a file that matches has been applied. */
const APPLIED = siteFixture({
	...SITE,
	settings: { ...SITE.settings, require_consent: false },
});

const writes = (fake: FakeApi) =>
	fake.requests.filter((request) => request.method !== "GET");

describe("retention on an upgraded site #102", () => {
	function pending() {
		return siteFixture({
			...APPLIED,
			settings: { ...APPLIED.settings, retention_months: null },
		});
	}

	it("shows a pending decision in plain text and preserves null in JSON", async () => {
		const site = pending();
		await serve({ "GET /v1/sites": { status: 200, body: { sites: [site] } } });
		const show = ["sites", "show", site.slug];
		const result = await cli(show);
		expect(result.code).toBe(EXIT.ok);
		expect(result.out).toMatch(/retention +pending.*purge off/i);
		expect(
			JSON.parse((await cli([...show, "--json"])).out).settings
				.retention_months,
		).toBeNull();
	});

	it("round trips a pending site without enrolling it, then applies an explicit 24 once", async () => {
		const site = pending();
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [site] } },
			"GET /v1/sites/{id}/tracking-plan": {
				status: 200,
				body: {
					site_id: site.id,
					strict: false,
					page_properties: {},
					events: {},
				},
			},
			"GET /v1/sites/{id}/funnels": {
				status: 200,
				body: { funnels: [], next_after: null },
			},
			"PATCH /v1/sites/{id}": ({ body }) => {
				Object.assign(site.settings, JSON.parse(body).settings);
				return { status: 200, body: site };
			},
		});
		const path = join(dir, "pending.json");
		const pull = ["pull", "--site", site.slug, path];
		const initial = await cli(pull);
		expect(initial.code, initial.err).toBe(EXIT.ok);
		const read = () => JSON.parse(readFileSync(path, "utf8"));
		const config = read();
		expect(config.site.settings).not.toHaveProperty("retention_months");
		for (const command of ["validate", "plan", "apply"])
			expect((await cli([command, path])).code).toBe(EXIT.ok);
		expect(writes(fake)).toHaveLength(0);
		config.site.settings.stale_after_minutes = 60;
		expect((await cli(["apply", file(config)])).code).toBe(EXIT.ok);
		expect(site.settings.retention_months).toBeNull();
		config.site.settings.retention_months = 24;
		const explicit = file(config);
		const plan = await cli(["plan", explicit]);
		expect(plan.code).toBe(2);
		expect(plan.out).toContain("settings.retention_months");
		expect((await cli(["apply", explicit])).code).toBe(EXIT.ok);
		expect((await cli(["plan", explicit])).code).toBe(EXIT.ok);
		expect((await cli(["apply", explicit])).code).toBe(EXIT.ok);
		expect(writes(fake).map((r) => JSON.parse(r.body))).toEqual([
			{ settings: { stale_after_minutes: 60 } },
			{ settings: { retention_months: 24 } },
		]);
		expect((await cli([...pull, "--confirm"])).code).toBe(EXIT.ok);
		expect(read().site.settings.retention_months).toBe(24);
	});

	it("leaves a pending policy alone on unrelated updates and reports refused enrollment", async () => {
		const site = pending();
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [site] } },
			"PATCH /v1/sites/{id}": {
				status: 403,
				body: errorFixture("forbidden", "The request was refused."),
			},
		});
		const config = file({
			version: 1,
			site: { slug: site.slug, settings: { retention_months: 24 } },
			privacy: { require_consent: false },
		});
		const update = ["sites", "update", site.slug];
		for (const args of [
			[...update, "--strict", "true"],
			[...update, "--retention-months", "24"],
			["apply", config],
		]) {
			const result = await cli(args);
			expect(result.code).toBe(EXIT.failure);
			expect(result.err).toContain("forbidden");
		}
		expect(writes(fake).map((r) => JSON.parse(r.body))).toEqual([
			{ settings: { strict: true } },
			{ settings: { retention_months: 24 } },
			{ settings: { retention_months: 24 } },
		]);
		expect((await cli(["plan", config])).code).toBe(2);
	});

	it("leaves the creation default to the server and accepts both explicit bounds", async () => {
		const site = siteFixture();
		site.settings.analytics_mode = "privacy";
		const fake = await serve({
			"POST /v1/sites": { status: 201, body: site },
			"PATCH /v1/sites/{id}": ({ body }) => ({
				status: 200,
				body: {
					...site,
					settings: { ...site.settings, ...JSON.parse(body).settings },
				},
			}),
		});
		const result = await cli([
			"sites",
			"create",
			"--name",
			site.name,
			"--slug",
			site.slug,
			"--hostname",
			"shop.example",
		]);
		expect(result.code).toBe(EXIT.ok);
		expect(result.out).toMatch(/retention +24 months/);
		for (const months of [1, 120]) {
			const update = await cli([
				"sites",
				"update",
				site.id,
				"--retention-months",
				String(months),
			]);
			expect(update.code).toBe(EXIT.ok);
			expect(update.out).toContain(months === 1 ? "1 month" : "120 months");
		}
		const settings = writes(fake).map((r) => JSON.parse(r.body).settings);
		expect(settings[0]).not.toHaveProperty("retention_months");
		expect(settings.slice(1)).toEqual([
			{ retention_months: 1 },
			{ retention_months: 120 },
		]);
	});

	it("rejects null and invalid windows before contacting a server", async () => {
		const fake = await serve({});
		for (const value of [null, 0, 121, 2.5]) {
			const config = file({
				version: 1,
				site: { slug: SITE.slug, settings: { retention_months: value } },
				privacy: { require_consent: false },
			});
			expect((await cli(["apply", config])).code).toBe(EXIT.failure);
			expect(
				(
					await cli([
						"sites",
						"update",
						SITE.slug,
						"--retention-months",
						String(value),
					])
				).code,
			).toBe(EXIT.usage);
		}
		expect(fake.requests).toHaveLength(0);
	});
});

describe("analytics mode #405", () => {
	it("installs a Privacy declaration before adopting a dashboard funnel that uses it", async () => {
		const site = {
			...APPLIED,
			settings: { ...APPLIED.settings, analytics_mode: "privacy" },
		};
		const funnel = {
			slug: "join",
			name: "Join",
			steps: [{ path: "/" }, { event: "signup" }],
			window_days: 7,
		};
		const revision = randomUUID();
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [site] } },
			"GET /v1/sites/{id}/tracking-plan": {
				status: 200,
				body: {
					site_id: site.id,
					events: {},
					page_properties: {},
					strict: false,
				},
			},
			"GET /v1/sites/{id}/funnels": {
				status: 200,
				body: {
					funnels: [{ ...funnel, revision, managed_by: "dashboard" }],
					next_after: null,
				},
			},
			"PUT /v1/sites/{id}/tracking-plan": { status: 200, body: {} },
			"PUT /v1/sites/{id}/funnels/{slug}": { status: 200, body: {} },
		});
		const path = file({
			...matching(),
			funnels: [{ ...funnel, adopt_revision: revision }],
			tracking_plan: {
				strict: false,
				events: { signup: { description: "Joined" } },
			},
		});
		const result = await cli(["apply", path]);
		expect(result.code, result.err).toBe(0);
		expect(writes(fake).map((r) => r.path.split("/").at(-1))).toEqual([
			"tracking-plan",
			"join",
		]);
	});
	it.each([true, false])(
		"refuses an undeclared Privacy funnel before any writes when new=%s",
		async (fresh) => {
			const privacy = {
				...APPLIED,
				settings: { ...APPLIED.settings, analytics_mode: "privacy" },
			};
			const fake = await serve({
				"GET /v1/sites": {
					status: 200,
					body: { sites: fresh ? [] : [privacy] },
				},
				"GET /v1/sites/{id}/tracking-plan": {
					status: 200,
					body: {
						site_id: privacy.id,
						events: {},
						page_properties: {},
						strict: false,
					},
				},
				"GET /v1/sites/{id}/funnels": {
					status: 200,
					body: { funnels: [], next_after: null },
				},
			});
			const path = file({
				...matching(),
				funnels: [
					{
						slug: "test",
						name: "Test",
						steps: [{ path: "/" }, { event: "signup" }],
					},
				],
			});
			for (const command of ["plan", "apply"]) {
				const result = await cli([command, path]);
				expect(result.err).toMatch(/Privacy/);
				expect(result.code).toBe(1);
			}
			expect(writes(fake)).toEqual([]);
		},
	);
	it("requires compatible settings when mode is omitted on a new site", async () => {
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [] } },
		});
		for (const section of [
			{ stripe: { account_id_from: "none" } },
			{
				tracking_plan: {
					strict: false,
					page_properties: {
						email: { type: "string", description: "Contact" },
					},
				},
			},
		]) {
			const result = await cli(["apply", file({ ...matching(), ...section })]);
			expect(result.err).toMatch(/Privacy/);
			expect(result.code).toBe(1);
		}
		expect(writes(fake)).toEqual([]);
	});
	it("rejects duplicated mode flags before a request", async () => {
		const args = [
			"sites",
			"create",
			"--slug",
			"shop",
			"--name",
			"Shop",
			"--hostname",
			"shop.example",
			"--analytics-mode",
			"privacy",
			"--analytics-mode",
			"extended",
		];
		await serve({});
		const result = await cli(args);
		expect(result.err).toMatch(/only once/);
		expect(result.fetches).toBe(0);
	});
	it("sends explicit Privacy on config and direct create", async () => {
		const site = {
			...APPLIED,
			settings: { ...APPLIED.settings, analytics_mode: "privacy" },
		};
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [] } },
			"POST /v1/sites": { status: 201, body: site },
		});
		expect((await cli(["apply", file(matching())])).code).toBe(0);
		const create = [
			"sites",
			"create",
			"--slug",
			"shop",
			"--name",
			"Shop",
			"--hostname",
			"shop.example",
		];
		expect((await cli(create)).code).toBe(0);
		expect(
			writes(fake).map((r) => JSON.parse(r.body).settings?.analytics_mode),
		).toEqual(["privacy", "privacy"]);
		expect((await cli([...create, "--analytics-mode", "auto"])).code).toBe(2);
	});
	it("keeps an omitted Extended mode and refuses a switch before any writes", async () => {
		const fake = await serve({
			"GET /v1/sites": {
				status: 200,
				body: {
					sites: [
						{
							...APPLIED,
							settings: { ...APPLIED.settings, analytics_mode: "extended" },
						},
					],
				},
			},
		});
		expect((await cli(["apply", file(matching())])).code).toBe(0);
		for (const command of ["plan", "apply"]) {
			const result = await cli([
				command,
				file({
					...matching(),
					privacy: { require_consent: true, mode: "privacy" },
				}),
			]);
			expect(result.err).toMatch(/new site/);
			expect(result.code).toBe(1);
		}
		expect(writes(fake)).toEqual([]);
	});
	it.each([undefined, "extended"])(
		"refuses an unconfirmed create response with mode %s",
		async (mode) => {
			const fake = await serve({
				"GET /v1/sites": { status: 200, body: { sites: [] } },
				"POST /v1/sites": {
					status: 201,
					body: {
						...APPLIED,
						settings: { ...APPLIED.settings, analytics_mode: mode },
					},
				},
			});
			for (const args of [
				[
					"sites",
					"create",
					"--slug",
					"shop",
					"--name",
					"Shop",
					"--hostname",
					"shop.example",
					"--json",
				],
				[
					"apply",
					file({
						...matching(),
						tracking_plan: {
							events: { signup: { description: "Joined" } },
							strict: true,
						},
					}),
				],
			]) {
				const result = await cli(args);
				expect(result.code).toBe(1);
				expect(result.err).toMatch(/analytics mode/i);
			}
			expect(writes(fake).map((r) => r.path)).toEqual([
				"/v1/sites",
				"/v1/sites",
			]);
		},
	);
	it("refuses older servers with no mode before any writes", async () => {
		const fake = await serve({
			"GET /v1/sites": {
				status: 200,
				body: {
					sites: [
						{
							...SITE,
							settings: { ...SITE.settings, analytics_mode: undefined },
						},
					],
				},
			},
		});
		for (const args of [
			["apply", file(matching())],
			["plan", file(matching())],
			["pull", "--site", SITE.slug, join(dir, "old.json")],
		])
			expect((await cli(args)).err).toMatch(/upgrade/i);
		expect(writes(fake)).toEqual([]);
	});
});

describe("validate (#82)", () => {
	const reserved = {
		["__proto__"]: { type: "string", description: "Hidden." },
	};
	it.each([
		["events", { events: { ["__proto__"]: { description: "Hidden." } } }],
		["page_properties", { page_properties: reserved }],
		[
			"events.signup.properties",
			{ events: { signup: { description: "Signup.", properties: reserved } } },
		],
	] as const)(
		"rejects a reserved plan key in %s before any request (#241)",
		async (field, plan) => {
			const path = file({
				...matching(),
				tracking_plan: { strict: false, ...plan },
			});
			for (const command of ["validate", "apply"]) {
				const result = await cli([command, path], { server: false });
				expect(result.code).toBe(EXIT.failure);
				expect(result.fetches).toBe(0);
				expect(result.out).toContain(`tracking_plan.${field}`);
				expect(result.out).toContain("reserved");
				expect(result.out + result.err).not.toContain("__proto__");
			}
		},
	);

	it("checks a file with no server, no credentials and no network", async () => {
		const result = await cli(["validate", file(matching())], { server: false });
		expect(result.err).toBe("");
		expect(result.code).toBe(EXIT.ok);
		expect(result.out).toContain("The file is valid.");
		expect(result.fetches).toBe(0);
	});

	it("makes no request even when an address and a key are set", async () => {
		const fake = await serve({
			"GET /health": { status: 200, body: {} },
			"GET /v1/sites": { status: 200, body: { sites: [SITE] } },
		});
		const good = await cli(["validate", file(matching())]);
		expect(good.code).toBe(EXIT.ok);
		const bad = await cli(["validate", file({ version: 1 })]);
		expect(bad.code).toBe(EXIT.failure);
		expect(good.fetches + bad.fetches).toBe(0);
		expect(fake.requests).toEqual([]);
	});

	it("lists each problem with its path and exits 1", async () => {
		const bad = matching();
		(bad.site as Record<string, unknown>).hostnames = ["https://a.example/"];
		(bad.site as Record<string, unknown>).time_zone = "Mars/Olympus";
		const result = await cli(["validate", file(bad)], { server: false });
		expect(result.code).toBe(EXIT.failure);
		const lines = result.out.split("\n");
		expect(lines.some((line) => line.startsWith("site.hostnames[0]"))).toBe(
			true,
		);
		expect(lines.some((line) => line.startsWith("site.time_zone"))).toBe(true);
		expect(result.err).toMatch(/2 problems/);
	});

	it("refuses a file without require_consent with one plain sentence", async () => {
		const bad = matching();
		bad.privacy = { respect_gpc: true };
		const result = await cli(["validate", file(bad)], { server: false });
		expect(result.code).toBe(EXIT.failure);
		expect(result.out).toContain(CONSENT_REQUIRED);
	});

	it("prints the problems as JSON with --json", async () => {
		const result = await cli(
			["validate", file({ version: 1, site: { slug: "a" } }), "--json"],
			{ server: false },
		);
		expect(result.code).toBe(EXIT.failure);
		const body = JSON.parse(result.out);
		expect(body.valid).toBe(false);
		expect(body.problems).toEqual([
			{ path: "privacy", message: CONSENT_REQUIRED },
		]);
		const good = await cli(["validate", file(matching()), "--json"], {
			server: false,
		});
		expect(JSON.parse(good.out)).toEqual({ valid: true, problems: [] });
	});

	it("reads ./metrics.config.json when no file is named", async () => {
		const result = await cli(["validate"], { server: false });
		expect(result.code).toBe(EXIT.failure);
		expect(result.err).toContain("metrics.config.json");
		expect(result.fetches).toBe(0);
	});

	it("says when the file is missing or is not JSON, and never prints what it read", async () => {
		const missing = await cli(["validate", join(dir, "nothing-here.json")], {
			server: false,
		});
		expect(missing.code).toBe(EXIT.failure);
		expect(missing.err).toMatch(/No file/);
		const secret = ["sk", "live", randomBytes(18).toString("hex")].join("_");
		const broken = await cli(
			["validate", file(`{"version": 1, "site": ${secret}}`)],
			{ server: false },
		);
		expect(broken.code).toBe(EXIT.failure);
		expect(broken.out).toContain("The file is not valid JSON.");
		expect(`${broken.out}${broken.err}`).not.toContain(secret);
	});

	it("refuses a secret in the file by its path, and never prints it", async () => {
		const secret = ["whsec", randomBytes(24).toString("hex")].join("_");
		const bad = matching();
		(bad.site as Record<string, unknown>).name = secret;
		const result = await cli(["validate", file(bad)], { server: false });
		expect(result.code).toBe(EXIT.failure);
		expect(result.out).toMatch(/^site\.name\s/m);
		expect(`${result.out}${result.err}`).not.toContain(secret);
	});
});

describe("apply (#82)", () => {
	it("creates a missing site from the file, with its name defaulting to the slug", async () => {
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [] } },
			"POST /v1/sites": {
				status: 201,
				body: {
					...APPLIED,
					settings: { ...APPLIED.settings, analytics_mode: "privacy" },
				},
			},
		});
		const declared = matching();
		delete (declared.site as Record<string, unknown>).name;
		const result = await cli(["apply", file(declared)]);
		expect(result.err).toBe("");
		expect(result.code).toBe(EXIT.ok);
		const posts = fake.requests.filter((r) => r.method === "POST");
		expect(posts).toHaveLength(1);
		expect(JSON.parse(posts[0]?.body ?? "")).toEqual({
			slug: SITE.slug,
			name: SITE.slug,
			hostnames: SITE.hostnames,
			time_zone: SITE.time_zone,
			base_currency: SITE.base_currency,
			settings: {
				excluded_paths: SITE.settings.excluded_paths,
				allowed_params: SITE.settings.allowed_params,
				analytics_mode: "privacy",
				stale_after_minutes: SITE.settings.stale_after_minutes,
				require_consent: false,
				respect_gpc: true,
			},
		});
		expect(result.out).toMatch(/Created/);
		// The site was looked up by its slug, archived sites included.
		const lookup = fake.requests[0];
		expect(lookup?.query.get("q")).toBe(SITE.slug);
		expect(lookup?.query.get("include_archived")).toBe("true");
	});

	it("refuses to create a site whose file names no host name, and sends nothing", async () => {
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [] } },
			"POST /v1/sites": {
				status: 201,
				body: {
					...APPLIED,
					settings: { ...APPLIED.settings, analytics_mode: "privacy" },
				},
			},
		});
		const declared = matching();
		delete (declared.site as Record<string, unknown>).hostnames;
		const result = await cli(["apply", file(declared)]);
		expect(result.code).toBe(EXIT.failure);
		expect(result.err).toMatch(/hostnames/);
		expect(writes(fake)).toEqual([]);
	});

	it("changes only the declared fields that differ, and names each one", async () => {
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [SITE] } },
			"PATCH /v1/sites/{id}": { status: 200, body: APPLIED },
		});
		const declared = matching();
		const site = declared.site as Record<string, unknown>;
		site.name = "Shop renamed";
		site.hostnames = ["SHOP.example.", "www.shop.example", "shop.example"];
		delete site.time_zone;
		(site.settings as Record<string, unknown>).allowed_params = ["ref_code"];
		const result = await cli(["apply", file(declared)]);
		expect(result.err).toBe("");
		expect(result.code).toBe(EXIT.ok);
		const patches = writes(fake);
		expect(patches).toHaveLength(1);
		expect(patches[0]?.path).toBe(`/v1/sites/${SITE.id}`);
		// The host names normalise to what the site holds, so they are not sent.
		expect(JSON.parse(patches[0]?.body ?? "")).toEqual({
			name: "Shop renamed",
			settings: { allowed_params: ["ref_code"], require_consent: false },
		});
		expect(result.out).toContain("name");
		expect(result.out).toContain("settings.allowed_params");
		expect(result.out).toContain("privacy.require_consent");
		expect(result.out).not.toContain("hostnames");
		expect(result.out).not.toContain("time_zone");
	});

	it("applies the lookback window of last touch, and only when it differs (#18)", async () => {
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [APPLIED] } },
			"PATCH /v1/sites/{id}": { status: 200, body: APPLIED },
		});
		const declared = matching();
		const settings = (declared.site as Record<string, unknown>)
			.settings as Record<string, unknown>;
		settings.attribution_lookback_days = 7;
		const result = await cli(["apply", file(declared)]);
		expect(result.err).toBe("");
		expect(result.code).toBe(EXIT.ok);
		expect(JSON.parse(writes(fake)[0]?.body ?? "")).toEqual({
			settings: { attribution_lookback_days: 7 },
		});
		expect(result.out).toContain("settings.attribution_lookback_days");
		settings.attribution_lookback_days = 30;
		const same = await cli(["apply", file(declared)]);
		expect(same.code).toBe(EXIT.ok);
		expect(writes(fake)).toHaveLength(1);
	});

	it("applies the caps on names and keys under the API's own names, and only when they differ (#180)", async () => {
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [APPLIED] } },
			"PATCH /v1/sites/{id}": { status: 200, body: APPLIED },
		});
		const declared = matching();
		const settings = (declared.site as Record<string, unknown>)
			.settings as Record<string, unknown>;
		settings.max_event_names = 500;
		settings.max_property_keys = 40;
		const result = await cli(["apply", file(declared)]);
		expect(result.err).toBe("");
		expect(result.code).toBe(EXIT.ok);
		expect(JSON.parse(writes(fake)[0]?.body ?? "")).toEqual({
			settings: { max_property_keys: 40 },
		});
		expect(result.out).toContain("settings.max_property_keys");
		expect(result.out).not.toContain("settings.max_event_names");
	});

	it("applies the trait keys as a whole list and the email switch, and only when they differ (#178)", async () => {
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [APPLIED] } },
			"PATCH /v1/sites/{id}": { status: 200, body: APPLIED },
		});
		const declared = matching();
		const settings = (declared.site as Record<string, unknown>)
			.settings as Record<string, unknown>;
		settings.trait_keys = ["plan", "seats", "plan"];
		settings.traits_allow_email = false;
		const result = await cli(["apply", file(declared)]);
		expect(result.err).toBe("");
		expect(result.code).toBe(EXIT.ok);
		expect(JSON.parse(writes(fake)[0]?.body ?? "")).toEqual({
			settings: { trait_keys: ["plan", "seats"] },
		});
		expect(result.out).toContain("settings.trait_keys");
		expect(result.out).not.toContain("settings.traits_allow_email");
		settings.trait_keys = [];
		settings.traits_allow_email = true;
		const again = await cli(["apply", file(declared)]);
		expect(again.code, again.err).toBe(EXIT.ok);
		expect(JSON.parse(writes(fake)[1]?.body ?? "")).toEqual({
			settings: { traits_allow_email: true },
		});
	});

	it("sends no write and says so when nothing differs, so a second run changes nothing", async () => {
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [APPLIED] } },
			"PATCH /v1/sites/{id}": { status: 200, body: APPLIED },
			"POST /v1/sites": {
				status: 201,
				body: {
					...APPLIED,
					settings: { ...APPLIED.settings, analytics_mode: "privacy" },
				},
			},
		});
		const result = await cli(["apply", file(matching())]);
		expect(result.code).toBe(EXIT.ok);
		expect(writes(fake)).toEqual([]);
		expect(result.out).toContain("Nothing to change.");
		const json = await cli(["apply", file(matching()), "--json"]);
		expect(JSON.parse(json.out)).toMatchObject({
			action: "unchanged",
			changed: [],
		});
	});

	it("refuses an archived site, names sites restore and never restores it", async () => {
		const archived = siteFixture({
			...APPLIED,
			archived_at: "2026-12-05T10:00:00.000Z",
		});
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [archived] } },
			"PATCH /v1/sites/{id}": { status: 200, body: APPLIED },
		});
		const result = await cli(["apply", file(matching())]);
		expect(result.code).toBe(EXIT.failure);
		expect(result.err).toContain(`folkstats sites restore ${archived.slug}`);
		expect(writes(fake)).toEqual([]);
	});

	it("never reads or changes another site", async () => {
		const other = siteFixture({
			slug: `${SITE.slug}-two`,
			name: "Other",
			hostnames: ["other.example"],
		});
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [other, SITE] } },
			"PATCH /v1/sites/{id}": { status: 200, body: APPLIED },
		});
		const result = await cli(["apply", file(matching())]);
		expect(result.code).toBe(EXIT.ok);
		const sent = writes(fake);
		expect(sent).toHaveLength(1);
		expect(sent[0]?.path).toBe(`/v1/sites/${SITE.id}`);
		expect(fake.requests.some((r) => r.path.includes(other.id))).toBe(false);
	});

	it("creates the site when only a site with a longer slug exists", async () => {
		const other = siteFixture({ slug: `${SITE.slug}-two` });
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [other] } },
			"POST /v1/sites": {
				status: 201,
				body: {
					...APPLIED,
					settings: { ...APPLIED.settings, analytics_mode: "privacy" },
				},
			},
		});
		const result = await cli(["apply", file(matching())]);
		expect(result.code).toBe(EXIT.ok);
		expect(writes(fake).map((r) => r.method)).toEqual(["POST"]);
	});

	it("exits 1 with the server's code when the server refuses the change", async () => {
		await serve({
			"GET /v1/sites": { status: 200, body: { sites: [SITE] } },
			"PATCH /v1/sites/{id}": {
				status: 403,
				body: errorFixture("forbidden", "The request was refused."),
			},
		});
		const declared = matching();
		(declared.site as Record<string, unknown>).hostnames = ["new.example"];
		const result = await cli(["apply", file(declared)]);
		expect(result.code).toBe(EXIT.failure);
		expect(result.err).toContain("forbidden");
	});

	it("validates first, and sends nothing for a file with a problem", async () => {
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [SITE] } },
			"PATCH /v1/sites/{id}": { status: 200, body: APPLIED },
		});
		const without = matching();
		without.privacy = {};
		const consent = await cli(["apply", file(without)]);
		expect(consent.code).toBe(EXIT.failure);
		expect(consent.out).toContain(CONSENT_REQUIRED);
		expect(fake.requests).toEqual([]);
	});

	it("validates and applies require_consent true, and sends it (#93)", async () => {
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [APPLIED] } },
			"PATCH /v1/sites/{id}": { status: 200, body: APPLIED },
		});
		const declared = matching();
		declared.privacy = { require_consent: true, respect_gpc: true };
		const checked = await cli(["validate", file(declared)], { server: false });
		expect(checked.code, checked.out).toBe(EXIT.ok);
		const result = await cli(["apply", file(declared)]);
		expect(result.code, result.err).toBe(EXIT.ok);
		const patches = writes(fake);
		expect(patches).toHaveLength(1);
		expect(JSON.parse(patches[0]?.body ?? "")).toEqual({
			settings: { require_consent: true },
		});
		expect(result.out).toContain("privacy.require_consent");
	});
});

describe("apply with a tracking plan (#192)", () => {
	const DECLARED = {
		strict: true,
		events: {
			signup: {
				description: "A person finished signing up.",
				conversion: true,
				properties: {
					plan: { type: "string", description: "The plan they chose." },
				},
			},
		},
		page_properties: {
			section: { type: "string", description: "The part of the site." },
		},
	};
	/** The plan as the server answers it once the file's plan is stored. */
	const STORED = (strict: boolean) =>
		trackingPlanFixture({
			site_id: APPLIED.id,
			strict,
			page_properties: DECLARED.page_properties as never,
			events: DECLARED.events as never,
		});
	const EMPTY = trackingPlanFixture({
		site_id: APPLIED.id,
		strict: false,
		page_properties: {},
		events: {},
	});
	const withPlan = (plan: unknown = DECLARED) => ({
		...matching(),
		tracking_plan: plan,
	});
	const sent = (fake: FakeApi) =>
		writes(fake).map((request) => `${request.method} ${request.route}`);

	it("writes the plan and then strict mode when they differ, and names each", async () => {
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [APPLIED] } },
			"GET /v1/sites/{id}/tracking-plan": { status: 200, body: EMPTY },
			"PUT /v1/sites/{id}/tracking-plan": { status: 200, body: STORED(false) },
			"PATCH /v1/sites/{id}": {
				status: 200,
				body: { ...APPLIED, settings: { ...APPLIED.settings, strict: true } },
			},
		});
		const result = await cli(["apply", file(withPlan()), "--json"]);
		expect(result.code, result.err).toBe(EXIT.ok);
		// The plan first, so strict mode never holds events to the old one.
		expect(sent(fake)).toEqual([
			"PUT /v1/sites/{id}/tracking-plan",
			"PATCH /v1/sites/{id}",
		]);
		const [put, patch] = writes(fake);
		expect(JSON.parse(put?.body ?? "")).toEqual({
			page_properties: DECLARED.page_properties,
			events: DECLARED.events,
		});
		expect(JSON.parse(patch?.body ?? "")).toEqual({
			settings: { strict: true },
		});
		expect(JSON.parse(result.out)).toMatchObject({
			action: "changed",
			changed: ["tracking_plan.strict", "tracking_plan"],
		});
		const human = await cli(["apply", file(withPlan())]);
		expect(human.out).toContain("  tracking_plan");
	});

	it("sends no write when the plan and strict mode match, whatever the order of the file", async () => {
		const fake = await serve({
			"GET /v1/sites": {
				status: 200,
				body: {
					sites: [
						{ ...APPLIED, settings: { ...APPLIED.settings, strict: true } },
					],
				},
			},
			"GET /v1/sites/{id}/tracking-plan": { status: 200, body: STORED(true) },
		});
		const reordered = {
			page_properties: DECLARED.page_properties,
			events: DECLARED.events,
			strict: true,
		};
		const result = await cli(["apply", file(withPlan(reordered))]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(result.out).toContain("Nothing to change.");
		expect(writes(fake)).toEqual([]);
	});

	it("leaves the plan alone, and never reads it, when the file has no tracking_plan", async () => {
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [APPLIED] } },
		});
		const result = await cli(["apply", file(matching())]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(
			fake.requests.filter((request) =>
				request.route.includes("tracking-plan"),
			),
		).toEqual([]);
	});

	it("creates a site in strict mode and then writes its plan", async () => {
		const created = {
			...APPLIED,
			settings: { ...APPLIED.settings, strict: true },
		};
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [] } },
			"POST /v1/sites": { status: 201, body: created },
			"PUT /v1/sites/{id}/tracking-plan": { status: 200, body: STORED(true) },
		});
		const result = await cli([
			"apply",
			file({
				...withPlan(),
				privacy: { mode: "extended", require_consent: false },
			}),
			"--json",
		]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(sent(fake)).toEqual([
			"POST /v1/sites",
			"PUT /v1/sites/{id}/tracking-plan",
		]);
		expect(JSON.parse(writes(fake)[0]?.body ?? "").settings.strict).toBe(true);
		expect(JSON.parse(result.out).action).toBe("created");
	});

	it("warns on standard error when strict mode is on and the plan declares no events", async () => {
		await serve({
			"GET /v1/sites": {
				status: 200,
				body: {
					sites: [
						{ ...APPLIED, settings: { ...APPLIED.settings, strict: true } },
					],
				},
			},
			"GET /v1/sites/{id}/tracking-plan": {
				status: 200,
				body: { ...EMPTY, strict: true },
			},
		});
		const result = await cli(["apply", file(withPlan({ strict: true }))]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(result.err).toBe(
			"Strict mode is on and the plan declares no events, so every custom event the site sends will be dropped.",
		);
		const off = await cli(["apply", file(withPlan({ strict: false }))]);
		expect(off.err).not.toContain("Strict mode is on");
	});

	it("stops at a refused plan and changes nothing else", async () => {
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [APPLIED] } },
			"GET /v1/sites/{id}/tracking-plan": { status: 200, body: EMPTY },
			"PUT /v1/sites/{id}/tracking-plan": {
				status: 403,
				body: errorFixture("forbidden", "Not allowed."),
			},
			"PATCH /v1/sites/{id}": { status: 200, body: APPLIED },
		});
		const result = await cli(["apply", file(withPlan())]);
		expect(result.code).toBe(EXIT.failure);
		expect(sent(fake)).toEqual(["PUT /v1/sites/{id}/tracking-plan"]);
	});
});

describe("schema (#82)", () => {
	it("prints the JSON Schema of the config file with no server", async () => {
		const result = await cli(["schema"], { server: false });
		expect(result.code).toBe(EXIT.ok);
		expect(JSON.parse(result.out)).toEqual(configJsonSchema());
		expect(result.fetches).toBe(0);
	});
});

describe("the flags for parity with the file (#82)", () => {
	it("sites create takes --base-currency, --require-consent and --respect-gpc", async () => {
		const fake = await serve({
			"POST /v1/sites": {
				status: 201,
				body: {
					...SITE,
					settings: { ...SITE.settings, analytics_mode: "privacy" },
				},
			},
		});
		const result = await cli([
			"sites",
			"create",
			"--name",
			"S",
			"--slug",
			"s",
			"--hostname",
			"s.example",
			"--base-currency",
			"NOK",
			"--require-consent",
			"false",
			"--respect-gpc",
			"false",
		]);
		expect(result.err).toBe("");
		expect(result.code).toBe(EXIT.ok);
		expect(JSON.parse(fake.requests[0]?.body ?? "")).toEqual({
			name: "S",
			slug: "s",
			hostnames: ["s.example"],
			base_currency: "NOK",
			settings: {
				analytics_mode: "privacy",
				require_consent: false,
				respect_gpc: false,
			},
		});
	});

	it("sites update takes them too, and null sets require_consent back to not decided", async () => {
		const fake = await serve({
			"PATCH /v1/sites/{id}": { status: 200, body: SITE },
		});
		const result = await cli([
			"sites",
			"update",
			SITE.id,
			"--base-currency",
			"SEK",
			"--require-consent",
			"null",
			"--respect-gpc",
			"true",
		]);
		expect(result.code).toBe(EXIT.ok);
		expect(JSON.parse(fake.requests[0]?.body ?? "")).toEqual({
			base_currency: "SEK",
			settings: { require_consent: null, respect_gpc: true },
		});
	});

	it("refuses any other value for the two, and sends nothing", async () => {
		const fake = await serve({
			"PATCH /v1/sites/{id}": { status: 200, body: SITE },
		});
		for (const args of [
			["--require-consent", "yes"],
			["--respect-gpc", "null"],
		]) {
			const result = await cli(["sites", "update", SITE.id, ...args]);
			expect(result.code, args.join(" ")).toBe(EXIT.usage);
		}
		expect(fake.requests).toEqual([]);
	});
});

describe("the traffic section in apply (#57)", () => {
	it("applies scored bot settings once and validates threshold bounds", async () => {
		const settings = {
			default_kinds: ["agent", "person"],
			bots: "stop",
			bot_thresholds: { speed: 72 },
		};
		const fileName = file({ ...matching(), traffic: settings });
		const applied = {
			...APPLIED,
			settings: { ...APPLIED.settings, ...settings },
		};
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [APPLIED] } },
			"PATCH /v1/sites/{id}": { status: 200, body: applied },
		});
		const result = await cli(["apply", fileName]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(writes(fake).map((r) => JSON.parse(r.body))).toEqual([{ settings }]);
		const same = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [applied] } },
		});
		expect((await cli(["apply", fileName])).code).toBe(EXIT.ok);
		expect(writes(same)).toEqual([]);
		const invalid = await cli([
			"validate",
			file({ ...matching(), traffic: { bot_thresholds: { speed: 0 } } }),
		]);
		expect(invalid.code).not.toBe(EXIT.ok);
		expect(invalid.out + invalid.err).toContain("traffic.bot_thresholds.speed");
		for (const default_kinds of [[], ["agent", "agent"], ["robot"]]) {
			const bad = await cli([
				"validate",
				file({ ...matching(), traffic: { default_kinds } }),
			]);
			expect(bad.code).not.toBe(EXIT.ok);
			expect(bad.out + bad.err).toContain("traffic.default_kinds");
		}
	});
	it("sets declared_bots when it differs, and sends nothing when it matches", async () => {
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [APPLIED] } },
			"PATCH /v1/sites/{id}": {
				status: 200,
				body: {
					...APPLIED,
					settings: { ...APPLIED.settings, declared_bots: "drop" },
				},
			},
		});
		const result = await cli([
			"apply",
			file({ ...matching(), traffic: { declared_bots: "drop" } }),
			"--json",
		]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(writes(fake).map((r) => JSON.parse(r.body))).toEqual([
			{ settings: { declared_bots: "drop" } },
		]);
		expect(JSON.parse(result.out)).toMatchObject({
			action: "changed",
			changed: ["traffic.declared_bots"],
		});
		const same = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [APPLIED] } },
		});
		const again = await cli([
			"apply",
			file({ ...matching(), traffic: { declared_bots: "count" } }),
			"--json",
		]);
		expect(again.code, again.err).toBe(EXIT.ok);
		expect(writes(same)).toEqual([]);
	});

	it("validates keep locally (#213)", async () => {
		const result = await cli(
			["validate", file({ ...matching(), traffic: { declared_bots: "keep" } })],
			{ server: false },
		);
		expect(result.code).toBe(EXIT.ok);
		expect(result.fetches).toBe(0);
	});
});

it("applies the Polar scope once and leaves an omitted scope alone", async () => {
	const polar = {
		organization_id: randomUUID(),
		product_ids: [randomUUID(), randomUUID()],
		require_site_tag: true,
		trust_external_customer_id: false,
	};
	const site = { ...APPLIED, settings: { ...APPLIED.settings, polar } };
	const f = await serve({
		"GET /v1/sites": { status: 200, body: { sites: [APPLIED] } },
		"PATCH /v1/sites/{id}": { status: 200, body: site },
	});
	const args = ["apply", file({ ...matching(), polar }), "--json"];
	const first = await cli(args);
	expect(first.code, first.err).toBe(EXIT.ok);
	expect(writes(f).map((r) => JSON.parse(r.body))).toEqual([
		{ settings: { polar } },
	]);
	for (const config of [
		{ ...matching(), polar },
		{
			...matching(),
			polar: { ...polar, product_ids: polar.product_ids.toReversed() },
		},
		matching(),
	]) {
		const f2 = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [site] } },
		});
		const again = await cli(["apply", file(config), "--json"]);
		expect(again.code, again.err).toBe(EXIT.ok);
		expect(writes(f2)).toEqual([]);
	}
});
describe("the stripe section in apply (#36)", () => {
	it("sets the whole stripe setting when it differs, and sends nothing when it matches", async () => {
		const wanted = {
			account_id_from: "checkout_metadata",
			account_id_key: "account_id",
			require_site_tag: true,
			products: [],
		};
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [APPLIED] } },
			"PATCH /v1/sites/{id}": {
				status: 200,
				body: { ...APPLIED, settings: { ...APPLIED.settings, stripe: wanted } },
			},
		});
		const result = await cli([
			"apply",
			file({
				...matching(),
				stripe: {
					account_id_from: "checkout_metadata",
					account_id_key: "account_id",
					require_site_tag: true,
					products: [],
				},
			}),
			"--json",
		]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(writes(fake).map((r) => JSON.parse(r.body))).toEqual([
			{ settings: { stripe: wanted } },
		]);
		expect(JSON.parse(result.out)).toMatchObject({
			action: "changed",
			changed: ["stripe"],
		});
		// A section that says only what the defaults say matches a site that never chose.
		const same = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [APPLIED] } },
		});
		const again = await cli([
			"apply",
			file({ ...matching(), stripe: { account_id_from: "none" } }),
			"--json",
		]);
		expect(again.code, again.err).toBe(EXIT.ok);
		expect(writes(same)).toEqual([]);
	});

	it("refuses subscription metadata without a key in validate, with no server (#264)", async () => {
		const result = await cli(
			[
				"validate",
				file({
					...matching(),
					stripe: { account_id_from: "subscription_metadata" },
				}),
			],
			{ server: false },
		);
		expect(result.code).not.toBe(EXIT.ok);
		expect(result.fetches).toBe(0);
		expect(`${result.out}${result.err}`).toContain("stripe.account_id_key");
	});
});

describe("the traffic rules in apply (#114)", () => {
	const RULES = [
		{ name: "uptime", action: "internal", user_agent: "molted-pinger" },
		{ name: "office", action: "internal", address: "2001:DB8:0:0::/32" },
		{ name: "job", action: "agent", server_marker: "worker" },
	];
	const STORED = [
		{ name: "uptime", action: "internal", user_agent: "molted-pinger" },
		{ name: "office", action: "internal", address: "2001:db8::/32" },
		{ name: "job", action: "agent", server_marker: "worker" },
	];

	it("sets the whole list when it differs, compares an address in its one spelling, and sends nothing when it matches", async () => {
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [APPLIED] } },
			"PATCH /v1/sites/{id}": {
				status: 200,
				body: {
					...APPLIED,
					settings: { ...APPLIED.settings, traffic_rules: STORED },
				},
			},
		});
		const result = await cli([
			"apply",
			file({ ...matching(), traffic: { rules: RULES } }),
			"--json",
		]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(writes(fake).map((r) => JSON.parse(r.body))).toEqual([
			{ settings: { traffic_rules: STORED } },
		]);
		expect(JSON.parse(result.out)).toMatchObject({
			action: "changed",
			changed: ["traffic.rules"],
		});
		const same = await serve({
			"GET /v1/sites": {
				status: 200,
				body: {
					sites: [
						{
							...APPLIED,
							settings: { ...APPLIED.settings, traffic_rules: STORED },
						},
					],
				},
			},
		});
		const again = await cli([
			"apply",
			file({ ...matching(), traffic: { rules: RULES } }),
			"--json",
		]);
		expect(again.code, again.err).toBe(EXIT.ok);
		expect(writes(same)).toEqual([]);
	});

	it("removes every rule with an empty list, and leaves them alone when the key is left out", async () => {
		const withRules = {
			...APPLIED,
			settings: { ...APPLIED.settings, traffic_rules: STORED },
		};
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [withRules] } },
			"PATCH /v1/sites/{id}": { status: 200, body: APPLIED },
		});
		const left = await cli(["apply", file(matching()), "--json"]);
		expect(left.code, left.err).toBe(EXIT.ok);
		expect(writes(fake)).toEqual([]);
		const cleared = await cli([
			"apply",
			file({ ...matching(), traffic: { rules: [] } }),
			"--json",
		]);
		expect(cleared.code, cleared.err).toBe(EXIT.ok);
		expect(writes(fake).map((r) => JSON.parse(r.body))).toEqual([
			{ settings: { traffic_rules: [] } },
		]);
	});

	it("refuses a malformed range and an action that is a kind in validate, with no server", async () => {
		const result = await cli(
			[
				"validate",
				file({
					...matching(),
					traffic: {
						rules: [
							{ name: "a", action: "internal", address: "203.0.113.0/33" },
							{ name: "b", action: "person", marker: "m" },
						],
					},
				}),
			],
			{ server: false },
		);
		expect(result.code).not.toBe(EXIT.ok);
		expect(result.fetches).toBe(0);
		const said = `${result.out}${result.err}`;
		expect(said).toContain("traffic.rules[0].address");
		expect(said).toContain("traffic.rules[1].action");
		expect(said).toContain("server_marker");
		expect(said).not.toContain("203.0.113.0/33");
	});
});

describe("funnel list and apply", () => {
	const funnel = {
		slug: "join",
		name: "Join",
		steps: [
			{ event: "signup", filters: [{ key: "amount", value: 0 }] },
			{ path: "/welcome" },
		],
	};
	const stored = { ...funnel, window_days: 7, managed_by: "config" };
	const routes = {
		"GET /v1/sites": { status: 200, body: { sites: [APPLIED] } },
		"PUT /v1/sites/{id}/funnels/{slug}": { status: 200, body: stored },
		"POST /v1/sites/{id}/funnels": { status: 201, body: stored },
	};
	it("sends no second write for a filter with a signed zero", async () => {
		let created = false;
		const fake = await serve({
			...routes,
			"GET /v1/sites/{id}/funnels": () => ({
				status: 200,
				body: { funnels: created ? [stored] : [], next_after: null },
			}),
			"POST /v1/sites/{id}/funnels": () => {
				created = true;
				return { status: 201, body: stored };
			},
		});
		const raw = JSON.stringify({ ...matching(), funnels: [funnel] }).replace(
			'"value":0',
			'"value":-0',
		);
		const path = file(raw);
		expect((await cli(["apply", path])).code).toBe(0);
		expect(writes(fake)).toHaveLength(1);
		expect((await cli(["apply", path])).code).toBe(0);
		expect(writes(fake)).toHaveLength(1);
	});
	it("lists all pages and compares the stored definition on the last page", async () => {
		const fake = await serve({
			...routes,
			"GET /v1/sites/{id}/funnels": ({ query }) => ({
				status: 200,
				body:
					query.get("after") === "begin"
						? { funnels: [stored], next_after: null }
						: { funnels: [{ ...stored, slug: "begin" }], next_after: "begin" },
			}),
		});
		const list = await cli(["funnels", "list", SITE.id, "--json"]);
		expect(JSON.parse(list.out).funnels).toMatchObject([
			{ slug: "begin" },
			{ slug: "join" },
		]);
		expect(
			(await cli(["apply", file({ ...matching(), funnels: [funnel] })])).code,
		).toBe(0);
		expect(writes(fake)).toEqual([]);
		expect(
			fake.requests.filter((r) => r.query.get("after") === "begin"),
		).toHaveLength(2);
	});
	it("stops a repeated cursor before another request", async () => {
		// A broken cursor guard should fail the request count without looping.
		let requests = 0;
		const fake = await serve({
			"GET /v1/sites/{id}/funnels": () => {
				requests++;
				if (requests > 2)
					return {
						status: 500,
						body: errorFixture("internal_error", "Unexpected third request."),
					};
				return { status: 200, body: { funnels: [stored], next_after: "join" } };
			},
		});
		expect((await cli(["funnels", "list", SITE.id])).code).toBe(EXIT.failure);
		expect(fake.requests).toHaveLength(2);
	});
});

describe("config plan and prune (#88)", () => {
	const funnel = {
		slug: "join",
		name: "Join",
		steps: [{ event: "signup" }, { path: "/welcome" }],
	};
	const stored = { ...funnel, window_days: 7, managed_by: "config" };
	const routes = {
		"GET /v1/sites": { status: 200, body: { sites: [APPLIED] } },
		"GET /v1/sites/{id}/funnels": {
			status: 200,
			body: {
				funnels: [
					stored,
					{ ...stored, slug: "manual", managed_by: "dashboard" },
					{ ...stored, slug: "old", name: "Old\u001b[2J" },
				],
				next_after: null,
			},
		},
		"DELETE /v1/sites/{id}/funnels/{slug}": {
			status: 200,
			body: { deleted: true },
		},
	};
	const searchMatches = Array.from({ length: 500 }, (_, i) => ({
		...APPLIED,
		slug: `${SITE.slug}-other-${i}`,
	}));
	it.each(["plan", "apply"])(
		"stops %s before proposing or creating a site when 500 results omit the exact slug",
		async (command) => {
			const fake = await serve({
				"GET /v1/sites": { status: 200, body: { sites: searchMatches } },
				"POST /v1/sites": {
					status: 201,
					body: {
						...APPLIED,
						settings: { ...APPLIED.settings, analytics_mode: "privacy" },
					},
				},
			});
			const result = await cli([command, file(matching())]);
			expect(result.code).toBe(EXIT.failure);
			expect(result.err).toContain("500");
			expect(result.out).toBe("");
			expect(writes(fake)).toEqual([]);
		},
	);
	it("accepts the exact slug as the last of 500 results", async () => {
		const sites = [...searchMatches.slice(0, -1), APPLIED];
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites } },
		});
		const result = await cli(["plan", file(matching())]);
		expect(result.code).toBe(EXIT.ok);
		expect(result.out).toContain("Nothing to change");
		expect(writes(fake)).toEqual([]);
	});
	it("previews creates, updates and optional deletes as JSON and escaped text, with no writes", async () => {
		const fake = await serve(routes);
		const path = file({
			...matching(),
			site: { slug: SITE.slug, name: "Rename" },
			funnels: [
				{ ...funnel, name: "Changed" },
				{ ...funnel, slug: "new" },
			],
		});
		const json = await cli(["plan", path, "--json"]);
		expect(json.err).toBe("");
		expect(json.code).toBe(2);
		expect(JSON.parse(json.out)).toEqual({
			site: SITE.slug,
			creates: [{ resource: "funnel", slug: "new" }],
			updates: [
				{ resource: "site", slug: SITE.slug, fields: ["name"] },
				{ resource: "funnel", slug: "join" },
			],
			deletes: [{ resource: "funnel", slug: "old" }],
		});
		const human = await cli(["plan", path]);
		expect(human.code).toBe(2);
		expect(human.out).toContain("Create funnel new");
		expect(human.out).toContain("Update funnel join");
		expect(human.out).toContain("Delete funnel old");
		expect(human.out).toContain("Old\\u{1b}[2J");
		expect(human.out).not.toContain("\u001b");
		expect(human.out).not.toContain("manual");
		expect(human.out).toContain("--prune --confirm");
		expect(writes(fake)).toEqual([]);
	});
	it("previews a new site and tracking plan without trying to read its resources", async () => {
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [] } },
		});
		const path = file({
			...matching(),
			tracking_plan: {
				strict: false,
				events: { signup: { description: "Joined" } },
			},
			funnels: [funnel],
		});
		const result = await cli(["plan", path, "--json"]);
		expect(result.code).toBe(2);
		expect(JSON.parse(result.out).creates).toEqual([
			{ resource: "site", slug: SITE.slug },
			{ resource: "tracking_plan", slug: SITE.slug },
			{ resource: "funnel", slug: "join" },
		]);
		expect(fake.requests.map((r) => r.path)).toEqual(["/v1/sites"]);
	});
	it("leaves an omitted section alone even with confirmed pruning", async () => {
		const fake = await serve(routes);
		const path = file(matching());
		const plan = await cli(["plan", path]);
		expect(plan.code).toBe(0);
		expect(plan.out).toContain("Nothing to change");
		expect((await cli(["apply", path, "--prune", "--confirm"])).code).toBe(0);
		expect(fake.requests.map((r) => r.path)).toEqual([
			"/v1/sites",
			"/v1/sites",
		]);
	});
	it("reports pending deletion alone only for an explicit list", async () => {
		const fake = await serve(routes);
		const path = file({ ...matching(), funnels: [] });
		const result = await cli(["plan", path, "--json"]);
		expect(result.code).toBe(EXIT.pending);
		expect(result.err).toBe("");
		expect(JSON.parse(result.out)).toEqual({
			site: SITE.slug,
			creates: [],
			updates: [],
			deletes: [
				{ resource: "funnel", slug: "join" },
				{ resource: "funnel", slug: "old" },
			],
		});
		expect(writes(fake)).toEqual([]);
	});
	it("requires both pruning flags before any request", async () => {
		const fake = await serve(routes);
		const path = file({ ...matching(), funnels: [] });
		for (const flag of ["--prune", "--confirm"]) {
			const result = await cli(["apply", path, flag]);
			expect(result.code).toBe(2);
			expect(result.err).toContain("--prune --confirm");
		}
		expect(fake.requests).toEqual([]);
	});
	it("keeps every manual funnel and prunes only omitted config slugs with confirmation", async () => {
		const fake = await serve(routes);
		const path = file({ ...matching(), funnels: [funnel] });
		expect((await cli(["apply", path])).code).toBe(0);
		expect(writes(fake)).toEqual([]);
		const result = await cli(["apply", path, "--prune", "--confirm", "--json"]);
		expect(result.code, result.err).toBe(0);
		expect(JSON.parse(result.out).deleted).toEqual(["funnels.old"]);
		expect(
			writes(fake).map((r) => [r.method, r.path, Object.fromEntries(r.query)]),
		).toEqual([
			[
				"DELETE",
				`/v1/sites/${SITE.id}/funnels/old`,
				{ managed_by: "config", confirm: "true" },
			],
		]);
	});
	it("never prunes after an earlier update fails", async () => {
		const fake = await serve({
			...routes,
			"PATCH /v1/sites/{id}": {
				status: 403,
				body: errorFixture("forbidden", "Denied."),
			},
		});
		const path = file({
			...matching(),
			site: { slug: SITE.slug, name: "Rename" },
			funnels: [],
		});
		expect((await cli(["apply", path, "--prune", "--confirm"])).code).toBe(1);
		expect(writes(fake).map((r) => r.method)).toEqual(["PATCH"]);
	});
});

describe("pull #92", () => {
	const revision = randomUUID();
	const name = "Shop\u202e";
	const hostile = 'Click \u202e " || alert(1)';
	const site = { ...APPLIED, name };
	const plan = trackingPlanFixture({
		site_id: site.id,
		strict: site.settings.strict,
		events: { [hostile]: { description: "Declared event.", properties: {} } },
	});
	const manual = {
		slug: "join",
		name: "Join",
		steps: [{ path: "/" }, { event: hostile }],
		window_days: 6,
		managed_by: "dashboard",
		revision,
	};
	const next = { ...manual, slug: "other", managed_by: "config" };
	const routes: Routes = {
		"GET /v1/sites": {
			status: 200,
			body: {
				sites: [
					{ ...site, hash: randomBytes(32).toString("hex"), api_key: key },
				],
			},
		},
		"GET /v1/sites/{id}/tracking-plan": { status: 200, body: plan },
		"GET /v1/sites/{id}/funnels": ({ query }) => ({
			status: 200,
			body: query.has("after")
				? { funnels: [next], next_after: null }
				: { funnels: [manual], next_after: "join" },
		}),
	};
	const fresh = () => join(dir, `${randomUUID()}.json`);
	const args = (path: string) => ["pull", "--site", site.slug, path];
	it("reads every page, preserves hostile labels as data and escapes its summary", async () => {
		const fake = await serve(routes);
		const path = fresh();
		const result = await cli(args(path));
		expect(result.code, result.err).toBe(0);
		expect(result.out).toContain("Shop\\u{202e}");
		expect(result.out).not.toContain(hostile);
		const raw = readFileSync(path, "utf8");
		expect(raw.includes(key)).toBe(false);
		expect(raw.includes(site.site_key)).toBe(false);
		expect(raw).not.toMatch(/api_key|site_key|hash|\u202e/u);
		const config = JSON.parse(raw);
		expect(config.privacy.mode).toBe("extended");
		expect(config.tracking_plan.events[hostile]).toEqual(plan.events[hostile]);
		expect(config.funnels).toEqual([
			{
				slug: "join",
				name: "Join",
				steps: manual.steps,
				window_days: 6,
				adopt_revision: revision,
			},
			{ slug: "other", name: "Join", steps: manual.steps, window_days: 6 },
		]);
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect((await cli(["plan", path])).code).toBe(0);
		expect(writes(fake)).toEqual([]);
	});
	it("previews the file being replaced and requires confirmation even with --json", async () => {
		await serve(routes);
		const path = file("old private text");
		const before = statSync(path);
		const preview = await cli(args(path));
		expect(preview.code).toBe(EXIT.failure);
		expect(preview.out).toContain(path);
		expect(preview.out).toContain("--confirm");
		expect(preview.out).not.toContain("old private text");
		const json = await cli([...args(path), "--json"]);
		expect(JSON.parse(json.out)).toMatchObject({
			path,
			site: site.slug,
			action: "would_replace",
		});
		expect(json.code).toBe(EXIT.failure);
		expect(readFileSync(path, "utf8")).toBe("old private text");
		const written = await cli([...args(path), "--confirm"]);
		expect(written.code, written.err).toBe(EXIT.ok);
		expect(statSync(path).ino).not.toBe(before.ino);
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(JSON.parse(readFileSync(path, "utf8")).site.slug).toBe(site.slug);
	});
	it("rejects links and non-files even with confirmation", async () => {
		await serve(routes);
		const target = file("keep me");
		const link = fresh();
		symlinkSync(target, link);
		for (const path of [link, dir]) {
			expect((await cli([...args(path), "--confirm"])).code).toBe(EXIT.failure);
		}
		expect(lstatSync(link).isSymbolicLink()).toBe(true);
		expect(readFileSync(target, "utf8")).toBe("keep me");
	});
	it.each([true, false])(
		"preserves concurrent file writes when replacing=%s",
		async (replacing) => {
			const path = replacing ? file("old") : fresh();
			await serve({
				...routes,
				"GET /v1/sites": () => {
					writeFileSync(path, "a concurrent writer");
					return { status: 200, body: { sites: [site] } };
				},
			});
			expect((await cli([...args(path), "--confirm"])).code).toBe(EXIT.failure);
			expect(readFileSync(path, "utf8")).toBe("a concurrent writer");
		},
	);
	const identifySecret = `mmis_${randomBytes(32).toString("base64url")}`;
	it.each([
		["unset consent", SITE],
		["archived", { ...site, archived_at: "2026-01-01" }],
		["unknown", { ...site, slug: "other" }],
		["secret in text", { ...site, name: `Shop ${key}` }],
		["identify secret in text", { ...site, name: `Shop ${identifySecret}` }],
		["site key in text", { ...site, name: `Shop ${site.site_key}` }],
		[
			"hash in text",
			{ ...site, name: `Shop ${randomBytes(32).toString("hex")}` },
		],
	] as const)(
		"refuses %s without replacing or printing the original",
		async (_, value) => {
			const path = file("keep this");
			await serve({
				...routes,
				"GET /v1/sites": { status: 200, body: { sites: [value] } },
			});
			const result = await cli([...args(path), "--confirm"]);
			expect(result.code).toBe(EXIT.failure);
			expect(readFileSync(path, "utf8")).toBe("keep this");
			for (const secret of ["keep this", key, site.site_key, identifySecret])
				expect((result.out + result.err).includes(secret)).toBe(false);
		},
	);
	it("refuses a second site flag before connecting", async () => {
		await serve(routes);
		const path = fresh();
		const result = await cli([...args(path), "--site", site.slug]);
		expect(result.code).toBe(EXIT.usage);
		expect(result.fetches).toBe(0);
		expect(existsSync(path)).toBe(false);
	});
	it.each([{ revision: randomUUID() }, { name: "New" }])(
		"stops a stale adoption before any writes %o",
		async (change) => {
			const current = { ...manual };
			const fake = await serve({
				...routes,
				"GET /v1/sites/{id}/funnels": () => ({
					status: 200,
					body: { funnels: [current], next_after: null },
				}),
			});
			const path = fresh();
			expect((await cli(args(path))).code).toBe(0);
			Object.assign(current, change);
			expect((await cli(["plan", path])).code).toBe(1);
			expect((await cli(["apply", path])).code).toBe(1);
			expect(writes(fake)).toEqual([]);
		},
	);
	it("refuses a different site's plan and a missing dashboard revision", async () => {
		let count = 0;
		const path = fresh();
		await serve({
			...routes,
			"GET /v1/sites/{id}/tracking-plan": () => ({
				status: 200,
				body: count++ === 0 ? { ...plan, site_id: randomUUID() } : plan,
			}),
			"GET /v1/sites/{id}/funnels": {
				status: 200,
				body: {
					funnels: [{ ...manual, revision: undefined }],
					next_after: null,
				},
			},
		});
		expect((await cli(args(path))).err).toContain("tracking plan");
		expect((await cli(args(path))).err).toContain("revision");
		expect(existsSync(path)).toBe(false);
	});
	it("never recreates a missing funnel marked for adoption", async () => {
		let deleted = false;
		const fake = await serve({
			...routes,
			"GET /v1/sites/{id}/funnels": () => ({
				status: 200,
				body: { funnels: deleted ? [] : [manual], next_after: null },
			}),
		});
		const path = fresh();
		expect((await cli(args(path))).code).toBe(0);
		deleted = true;
		expect((await cli(["plan", path])).code).toBe(1);
		expect((await cli(["apply", path])).code).toBe(1);
		expect(writes(fake)).toEqual([]);
	});
	it("rejects oversized config before creating a file", async () => {
		const path = fresh();
		const rows = Array.from({ length: 20 }, (_, i) => ({
			...manual,
			slug: `step-${i}`,
			steps: Array.from({ length: 8 }, () => ({
				event: "join",
				filters: Array.from({ length: 20 }, (_, j) => ({
					key: `x${j}`,
					value: "x".repeat(500),
				})),
			})),
		}));
		await serve({
			...routes,
			"GET /v1/sites/{id}/funnels": {
				status: 200,
				body: { funnels: rows, next_after: null },
			},
		});
		const result = await cli(args(path));
		expect(result.code).toBe(EXIT.failure);
		expect(result.err).toContain("1 MiB");
		expect(existsSync(path)).toBe(false);
	});
});

it("plans and applies the public search boundary, schedule and pulls no secret #445 #446", async () => {
	const settings = {
		search_console: {
			schedule: "daily",
			refresh_days: 6,
			property: "https://shop.example/guides/",
			coverage: "url_prefix",
		},
	};
	const site = siteFixture();
	site.settings.require_consent = false;
	const deployed = { ...site, settings: { ...site.settings, ...settings } };
	let applied = false;
	const fake = await serve({
		"GET /v1/sites": () => ({
			status: 200,
			body: { sites: [applied ? deployed : site] },
		}),
		"PATCH /v1/sites/{id}": () => {
			applied = true;
			return { status: 200, body: deployed };
		},
		"GET /v1/sites/{id}/tracking-plan": {
			status: 200,
			body: {
				site_id: site.id,
				strict: false,
				page_properties: {},
				events: {},
			},
		},
		"GET /v1/sites/{id}/funnels": {
			status: 200,
			body: { funnels: [], next_after: null },
		},
	});
	const config = file({
		version: 1,
		site: { slug: site.slug, settings },
		privacy: { mode: "extended", require_consent: false },
	});
	const plan = await cli(["plan", config]);
	expect(plan.code).toBe(2);
	expect(plan.out).toContain("settings.search_console");
	expect((await cli(["apply", config])).code).toBe(0);
	expect(
		JSON.parse(fake.requests.find((r) => r.method === "PATCH")?.body ?? "{}"),
	).toEqual({ settings });
	expect((await cli(["plan", config])).code).toBe(0);
	const path = join(dir, "search.json");
	expect((await cli(["pull", "--site", site.slug, path])).code).toBe(0);
	expect(JSON.parse(readFileSync(path, "utf8")).site.settings).toMatchObject(
		settings,
	);
});

it("keeps the marker history and credentials out of config (#449)", async () => {
	for (const bad of [
		{ marker_automation: "true" },
		{ marker_automation: { enabled: true } },
		{ markers: [] },
		{ marker_key: "should-never-be-stored" },
	]) {
		const config = file({
			version: 1,
			site: { slug: "shop", settings: bad },
			privacy: { mode: "privacy", require_consent: true },
		});
		const result = await cli(["apply", config, "--json"], { server: false });
		expect(result.code).toBe(1);
		expect(result.fetches).toBe(0);
		expect(result.err).not.toContain("should-never-be-stored");
	}
});
