import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { EXIT, run } from "./run.js";
import {
	closedPort,
	type FakeApi,
	type Routes,
	silentServer,
	startFakeApi,
} from "./testing/fake-api.js";
import {
	createdKeyFixture,
	errorFixture,
	keyFixture,
	revokedKeyFixture,
	siteFixture,
} from "./testing/fixtures.js";
import { HOSTILE_TERMINAL, RAW_UNSAFE } from "./testing/hostile.js";
import { fakeApiKey } from "./testing/secrets.js";

/**
 * Every first command against a fake of the API on a loopback port (#77).
 * The fake answers with bodies typed by the generated client and records
 * each request, so a test sees both what the CLI sent and what it printed.
 */

let home = "";
let api: FakeApi | undefined;
const key = fakeApiKey();

beforeAll(() => {
	// An empty home, so no credentials file of the machine is ever read.
	home = mkdtempSync(join(tmpdir(), "mm-cli-run-"));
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

interface Result {
	code: number;
	out: string;
	err: string;
}

async function cli(
	argv: string[],
	options: { url?: string; key?: string | null; timeoutMs?: number } = {},
): Promise<Result> {
	const out: string[] = [];
	const err: string[] = [];
	const env: Record<string, string | undefined> = { HOME: home };
	if (options.url !== undefined) env.METRICS_URL = options.url;
	else if (api) env.METRICS_URL = api.url;
	if (options.key !== null) env.METRICS_API_KEY = options.key ?? key;
	const code = await run(argv, {
		env,
		out: (text) => out.push(text),
		err: (text) => err.push(text),
		...(options.timeoutMs === undefined
			? {}
			: { timeoutMs: options.timeoutMs }),
	});
	return { code, out: out.join("\n"), err: err.join("\n") };
}

const SITE = siteFixture();
const OTHER = siteFixture({
	slug: "shop-two",
	name: "Shop two",
	hostnames: ["two.example"],
});

describe("version", () => {
	it("prints --version while offline even if a server address is set", async () => {
		const result = await cli(["--version"], {
			key: null,
			url: "http://127.0.0.1:1",
		});
		expect(result.code).toBe(EXIT.ok);
		expect(result.out).toMatch(/^\d+\.\d+\.\d+$/);
	});
	it("prints the CLI's version with no credentials and asks nothing", async () => {
		const result = await cli(["version"], { key: null, url: "" });
		expect(result.code).toBe(EXIT.ok);
		expect(result.out).toMatch(/^folkstats \d+\.\d+\.\d+$/);
		const json = await cli(["version", "--json"], { key: null, url: "" });
		expect(JSON.parse(json.out)).toEqual({
			cli: expect.stringMatching(/^\d+\.\d+\.\d+$/),
			server: null,
		});
	});

	it("adds the server's version from /health, and sends it no key", async () => {
		const fake = await serve({
			"GET /health": {
				status: 200,
				body: {
					status: "ok",
					version: "1.2.3",
					commit: "abc1234",
					startedAt: "2026-12-08T10:00:00.000Z",
					database: true,
					dashboard: true,
				},
			},
		});
		const result = await cli(["version"]);
		expect(result.code).toBe(EXIT.ok);
		expect(result.out).toContain("server 1.2.3");
		expect(result.out).toContain("abc1234");
		expect(fake.requests[0]?.headers.authorization).toBeUndefined();
		const json = await cli(["version", "--json"]);
		expect(JSON.parse(json.out).server.version).toBe("1.2.3");
	});
});

describe("sites", () => {
	it("reads both live windows, using each currency's digits, and distinguishes missing from zero", async () => {
		const body = {
			sites: [
				{
					slug: "shop",
					analytics_mode: "extended",
					last_24h: { visitors: 123 },
					revenue: {
						last_24h: [
							{ currency: "USD", net_minor: -1234, minor_unit_digits: 3 },
							{ currency: "JPY", net_minor: 0, minor_unit_digits: 0 },
						],
						previous_24h: [
							{ currency: "USD", net_minor: 127, minor_unit_digits: 2 },
							{ currency: "EUR", net_minor: null, minor_unit_digits: 2 },
						],
					},
				},
				{
					slug: "empty",
					analytics_mode: "extended",
					last_24h: { visitors: 0 },
					revenue: null,
				},
				{
					slug: "limited",
					analytics_mode: "privacy",
					last_24h: { visitors: 1 },
					revenue: null,
				},
			],
		};
		const fake = await serve({
			"GET /v1/sites/summary": { status: 200, body },
		});
		const result = await cli([
			"sites",
			"summary",
			"--archived",
			"--query",
			"a&b",
			"--sort",
			"name",
			"--direction",
			"desc",
		]);
		expect(result.code).toBe(EXIT.ok);
		expect(result.out).toContain("-USD 1.234, JPY 0");
		expect(result.out).toContain("USD 1.27, EUR unavailable");
		expect(result.out).toContain("Not connected");
		expect(result.out).toMatch(/limited.*Unavailable\s+Unavailable/);
		expect(Object.fromEntries(fake.requests[0]?.query ?? [])).toEqual({
			q: "a&b",
			include_archived: "true",
			sort: "name",
			direction: "desc",
		});
		expect(JSON.parse((await cli(["sites", "summary", "--json"])).out)).toEqual(
			body,
		);
	});

	it("lists sites with the key as a bearer token, and prints the answer as JSON with --json", async () => {
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [SITE, OTHER] } },
		});
		const result = await cli(["sites", "list"]);
		expect(result.code).toBe(EXIT.ok);
		expect(result.out).toContain("shop-two");
		expect(result.out).toContain("www.shop.example");
		expect(result.out).toContain(SITE.id);
		expect(fake.requests[0]?.headers.authorization).toBe(`Bearer ${key}`);
		expect(fake.requests[0]?.headers.cookie).toBeUndefined();
		expect(fake.requests[0]?.query.get("include_archived")).toBe("false");

		const json = await cli(["sites", "list", "--json"]);
		expect(json.code).toBe(EXIT.ok);
		expect(JSON.parse(json.out)).toEqual({ sites: [SITE, OTHER] });
		expect(json.err).toBe("");
	});

	it("passes --archived and --query as query parameters", async () => {
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [] } },
		});
		const result = await cli(["sites", "list", "--archived", "--query", "a&b"]);
		expect(result.code).toBe(EXIT.ok);
		expect(result.out).toBe("No sites.");
		expect(fake.requests[0]?.query.get("include_archived")).toBe("true");
		expect(fake.requests[0]?.query.get("q")).toBe("a&b");
	});

	it("creates, changes and shows a persistent identity and rejects excess lifetime #99", async () => {
		const site = {
			...SITE,
			settings: {
				...SITE.settings,
				identity_mode: "persistent",
				cookie_lifetime: "P13M",
			},
		};
		const fake = await serve({
			"POST /v1/sites": { status: 201, body: site },
			"PATCH /v1/sites/{id}": { status: 200, body: site },
			"GET /v1/sites/{id}": { status: 200, body: site },
		});
		const flags = [
			"--identity-mode",
			"persistent",
			"--identity-lifetime",
			"P13M",
		];
		const create = [
			"sites",
			"create",
			"--slug",
			"shop",
			"--name",
			"Shop",
			"--hostname",
			"shop.example",
			"--analytics-mode",
			"extended",
		];
		for (const argv of [
			[...create, ...flags],
			["sites", "update", SITE.id, ...flags],
			["sites", "show", SITE.id],
		]) {
			const result = await cli(argv);
			expect(result.code).toBe(0);
			expect(result.out).toMatch(/identity mode\s+persistent/);
			expect(result.out).toMatch(/cookie lifetime\s+P13M/);
		}
		for (const req of fake.requests.slice(0, 2))
			expect(JSON.parse(req.body).settings).toMatchObject({
				identity_mode: "persistent",
				cookie_lifetime: "P13M",
			});
		for (const flag of [
			["--identity-lifetime", "P13M1D"],
			["--identity-mode", "broken"],
		])
			expect((await cli([...create, ...flag])).code).toBe(2);
		expect(fake.requests).toHaveLength(3);
	});
	it("shows a site by its id", async () => {
		const fake = await serve({
			"GET /v1/sites/{id}": { status: 200, body: SITE },
		});
		const result = await cli(["sites", "show", SITE.id]);
		expect(result.code).toBe(EXIT.ok);
		expect(fake.requests[0]?.path).toBe(`/v1/sites/${SITE.id}`);
		expect(result.out).toContain("Europe/Oslo");
		expect(result.out).toContain(SITE.site_key);
		const json = await cli(["sites", "show", SITE.id, "--json"]);
		expect(JSON.parse(json.out)).toEqual(SITE);
	});

	it("shows a site by its slug, found among archived sites too, and fails for a slug no site has", async () => {
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [OTHER, SITE] } },
		});
		const result = await cli(["sites", "show", "shop", "--json"]);
		expect(result.code).toBe(EXIT.ok);
		expect(JSON.parse(result.out)).toEqual(SITE);
		expect(fake.requests[0]?.query.get("q")).toBe("shop");
		expect(fake.requests[0]?.query.get("include_archived")).toBe("true");

		const missing = await cli(["sites", "show", "nope"]);
		expect(missing.code).toBe(EXIT.failure);
		expect(missing.err).toContain("No site has that slug");
	});

	it("creates a site from its flags, host names repeated", async () => {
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
			"Shop",
			"--slug",
			"shop",
			"--hostname",
			"shop.example",
			"--hostname=www.shop.example",
			"--time-zone",
			"Europe/Oslo",
			"--json",
		]);
		expect(result.code).toBe(EXIT.ok);
		expect(JSON.parse(result.out)).toEqual({
			...SITE,
			settings: { ...SITE.settings, analytics_mode: "privacy" },
		});
		expect(JSON.parse(fake.requests[0]?.body ?? "")).toEqual({
			name: "Shop",
			slug: "shop",
			hostnames: ["shop.example", "www.shop.example"],
			time_zone: "Europe/Oslo",
			settings: { analytics_mode: "privacy" },
		});
	});

	it("refuses a create without its required flags, and sends nothing", async () => {
		const fake = await serve({});
		for (const argv of [
			["sites", "create", "--name", "Shop", "--hostname", "a.example"],
			["sites", "create", "--slug", "shop", "--hostname", "a.example"],
			["sites", "create", "--name", "Shop", "--slug", "shop"],
		]) {
			const result = await cli(argv);
			expect(result.code, argv.join(" ")).toBe(EXIT.usage);
			expect(result.err).toContain("folkstats sites create --help");
		}
		expect(fake.requests).toEqual([]);
	});

	it("updates the fields it is given, by id or by slug", async () => {
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [SITE] } },
			"PATCH /v1/sites/{id}": {
				status: 200,
				body: { ...SITE, name: "New" },
			},
		});
		const result = await cli(["sites", "update", SITE.id, "--name", "New"]);
		expect(result.code).toBe(EXIT.ok);
		expect(result.out).toContain("New");
		expect(fake.requests[0]?.method).toBe("PATCH");
		expect(JSON.parse(fake.requests[0]?.body ?? "")).toEqual({ name: "New" });

		const bySlug = await cli([
			"sites",
			"update",
			"shop",
			"--hostname",
			"a.example",
			"--hostname",
			"b.example",
		]);
		expect(bySlug.code).toBe(EXIT.ok);
		expect(fake.requests[2]?.path).toBe(`/v1/sites/${SITE.id}`);
		expect(JSON.parse(fake.requests[2]?.body ?? "")).toEqual({
			hostnames: ["a.example", "b.example"],
		});
	});

	it("changes the settings, and a list flag replaces the whole list", async () => {
		const fake = await serve({
			"PATCH /v1/sites/{id}": { status: 200, body: SITE },
		});
		const result = await cli([
			"sites",
			"update",
			SITE.id,
			"--stale-after-minutes",
			"120",
			"--excluded-path",
			"/admin/*",
			"--excluded-path",
			"/health",
			"--allowed-param",
			"ref",
			"--json",
		]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(JSON.parse(fake.requests[0]?.body ?? "")).toEqual({
			settings: {
				stale_after_minutes: 120,
				excluded_paths: ["/admin/*", "/health"],
				allowed_params: ["ref"],
			},
		});
	});

	it("clears a list with its own flag, and a flag left out keeps its list", async () => {
		const fake = await serve({
			"PATCH /v1/sites/{id}": { status: 200, body: SITE },
		});
		const cleared = await cli([
			"sites",
			"update",
			SITE.id,
			"--clear-excluded-paths",
			"--clear-allowed-params",
		]);
		expect(cleared.code, cleared.err).toBe(EXIT.ok);
		expect(JSON.parse(fake.requests[0]?.body ?? "")).toEqual({
			settings: { excluded_paths: [], allowed_params: [] },
		});
		const one = await cli([
			"sites",
			"update",
			SITE.id,
			"--clear-allowed-params",
		]);
		expect(one.code, one.err).toBe(EXIT.ok);
		expect(JSON.parse(fake.requests[1]?.body ?? "")).toEqual({
			settings: { allowed_params: [] },
		});
	});

	it("changes the limits on rate under the API's own names (#66)", async () => {
		const fake = await serve({
			"PATCH /v1/sites/{id}": { status: 200, body: SITE },
		});
		const result = await cli([
			"sites",
			"update",
			SITE.id,
			"--site-events-per-minute",
			"12000",
			"--site-event-burst",
			"4000",
			"--address-events-per-minute",
			"900",
			"--address-event-burst",
			"450",
			"--json",
		]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(JSON.parse(fake.requests[0]?.body ?? "")).toEqual({
			settings: {
				site_events_per_minute: 12000,
				site_event_burst: 4000,
				address_events_per_minute: 900,
				address_event_burst: 450,
			},
		});
		const one = await cli([
			"sites",
			"update",
			SITE.id,
			"--address-event-burst",
			"20",
		]);
		expect(one.code, one.err).toBe(EXIT.ok);
		expect(JSON.parse(fake.requests[1]?.body ?? "")).toEqual({
			settings: { address_event_burst: 20 },
		});
	});

	it("changes the lookback window of last touch under the API's own name, and refuses one that is not a whole number (#18)", async () => {
		const fake = await serve({
			"PATCH /v1/sites/{id}": { status: 200, body: SITE },
		});
		const result = await cli([
			"sites",
			"update",
			SITE.id,
			"--attribution-lookback-days",
			"7",
			"--json",
		]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(JSON.parse(fake.requests[0]?.body ?? "")).toEqual({
			settings: { attribution_lookback_days: 7 },
		});
		for (const value of ["week", "1.5", "-3", ""]) {
			const refused = await cli([
				"sites",
				"update",
				SITE.id,
				"--attribution-lookback-days",
				value,
			]);
			expect(refused.code, value).toBe(EXIT.usage);
		}
		expect(fake.requests).toHaveLength(1);
		const shown = await cli([
			"sites",
			"update",
			SITE.id,
			"--attribution-lookback-days",
			"7",
		]);
		expect(shown.out).toMatch(/lookback\s+30 days/);
	});

	it("changes the caps on names and keys under the API's own names, and refuses one that is not a whole number (#180)", async () => {
		const fake = await serve({
			"PATCH /v1/sites/{id}": { status: 200, body: SITE },
		});
		const result = await cli([
			"sites",
			"update",
			SITE.id,
			"--max-event-names",
			"50",
			"--max-property-keys",
			"200",
			"--json",
		]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(JSON.parse(fake.requests[0]?.body ?? "")).toEqual({
			settings: { max_event_names: 50, max_property_keys: 200 },
		});
		for (const flag of ["--max-event-names", "--max-property-keys"]) {
			for (const value of ["many", "1.5", "-3", ""]) {
				const refused = await cli(["sites", "update", SITE.id, flag, value]);
				expect(refused.code, `${flag} ${value}`).toBe(EXIT.usage);
				expect(refused.out).toBe("");
			}
		}
		expect(fake.requests).toHaveLength(1);
		const shown = await cli([
			"sites",
			"update",
			SITE.id,
			"--max-event-names",
			"50",
		]);
		expect(shown.code, shown.err).toBe(EXIT.ok);
		expect(shown.out).toMatch(/event names\s+at most 500/);
		expect(shown.out).toMatch(/property keys\s+at most 1000/);
	});

	it("sets the trait keys as a whole list, clears them, sets the email switch, and shows both (#178)", async () => {
		const fake = await serve({
			"PATCH /v1/sites/{id}": { status: 200, body: SITE },
		});
		const result = await cli([
			"sites",
			"update",
			SITE.id,
			"--trait-name",
			"plan",
			"--trait-name",
			"seats",
			"--traits-allow-email",
			"true",
		]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(JSON.parse(fake.requests[0]?.body ?? "")).toEqual({
			settings: { trait_keys: ["plan", "seats"], traits_allow_email: true },
		});
		expect(result.out).toMatch(/trait keys\s+none/);
		expect(result.out).toMatch(/email in traits\s+no/);
		const cleared = await cli([
			"sites",
			"update",
			SITE.id,
			"--clear-trait-names",
		]);
		expect(cleared.code, cleared.err).toBe(EXIT.ok);
		expect(JSON.parse(fake.requests[1]?.body ?? "")).toEqual({
			settings: { trait_keys: [] },
		});
		for (const argv of [
			["--trait-name", "plan", "--clear-trait-names"],
			["--traits-allow-email", "yes"],
		]) {
			const refused = await cli(["sites", "update", SITE.id, ...argv]);
			expect(refused.code, argv.join(" ")).toBe(EXIT.usage);
		}
		expect(fake.requests).toHaveLength(2);
	});

	it("refuses a limit on rate that is not a whole number, and sends nothing (#66)", async () => {
		const fake = await serve({});
		for (const flag of [
			"--site-events-per-minute",
			"--site-event-burst",
			"--address-events-per-minute",
			"--address-event-burst",
		]) {
			for (const value of ["soon", "1.5", "-3", ""]) {
				const result = await cli(["sites", "update", SITE.id, flag, value]);
				expect(result.code, `${flag} ${value}`).toBe(EXIT.usage);
				expect(result.out).toBe("");
				if (value === "soon" || value === "1.5") {
					expect(result.err).toContain(`${flag} must be a whole number.`);
				}
			}
		}
		expect(fake.requests).toEqual([]);
	});

	it("shows the server's refusal of a limit on rate out of range (#66)", async () => {
		await serve({
			"PATCH /v1/sites/{id}": {
				status: 400,
				body: errorFixture("validation_failed", "The request is not valid."),
			},
		});
		const result = await cli([
			"sites",
			"update",
			SITE.id,
			"--address-event-burst",
			"100000",
		]);
		expect(result.code).toBe(EXIT.failure);
		expect(result.err).toContain("validation_failed");
	});

	it("refuses a list flag with its clear flag, and a stale time that is not a whole number, and sends nothing", async () => {
		const fake = await serve({});
		for (const argv of [
			["--excluded-path", "/a", "--clear-excluded-paths"],
			["--allowed-param", "ref", "--clear-allowed-params"],
			["--stale-after-minutes", "soon"],
			["--stale-after-minutes", "1.5"],
			["--stale-after-minutes", "-3"],
			["--stale-after-minutes", ""],
		]) {
			const result = await cli(["sites", "update", SITE.id, ...argv]);
			expect(result.code, argv.join(" ")).toBe(EXIT.usage);
			expect(result.out).toBe("");
		}
		expect(fake.requests).toEqual([]);
	});

	it("shows the server's refusal of a stale time out of range", async () => {
		await serve({
			"PATCH /v1/sites/{id}": {
				status: 400,
				body: errorFixture("validation_failed", "The request is not valid."),
			},
		});
		const result = await cli([
			"sites",
			"update",
			SITE.id,
			"--stale-after-minutes",
			"1",
		]);
		expect(result.code).toBe(EXIT.failure);
		expect(result.err).toContain("validation_failed");
	});

	it("shows where the server found a field it does not take, as the server names it (#305)", async () => {
		const message =
			"The request did not match the schema. A field this route does not take is named (unknown) in fields, after the object that holds it.";
		await serve({
			"PATCH /v1/sites/{id}": {
				status: 400,
				body: errorFixture("validation_failed", message, [
					"(unknown)",
					"settings.traffic_rules[].(unknown)",
				]),
			},
		});
		const result = await cli(["sites", "update", SITE.id, "--name", "x"]);
		expect(result.code).toBe(EXIT.failure);
		expect(result.err).toContain(message);
		expect(result.err).toContain(
			"Fields (unknown), settings.traffic_rules[].(unknown).",
		);
	});

	it("archives a site only with --confirm, and sends nothing without it", async () => {
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [SITE] } },
			"PATCH /v1/sites/{id}": {
				status: 200,
				body: { ...SITE, archived_at: "2026-12-09T10:00:00.000Z" },
			},
		});
		const refused = await cli(["sites", "archive", SITE.id]);
		expect(refused.code).toBe(EXIT.usage);
		expect(refused.err).toContain("--confirm");
		expect(fake.requests).toEqual([]);

		const done = await cli(["sites", "archive", "shop", "--confirm"]);
		expect(done.code, done.err).toBe(EXIT.ok);
		expect(done.out).toContain("2026-12-09");
		expect(fake.requests[1]?.method).toBe("PATCH");
		expect(JSON.parse(fake.requests[1]?.body ?? "")).toEqual({
			archived: true,
		});
		const json = await cli([
			"sites",
			"archive",
			SITE.id,
			"--confirm",
			"--json",
		]);
		expect(JSON.parse(json.out).archived_at).toBe("2026-12-09T10:00:00.000Z");
	});

	it("restores a site without --confirm", async () => {
		const fake = await serve({
			"PATCH /v1/sites/{id}": { status: 200, body: SITE },
		});
		const result = await cli(["sites", "restore", SITE.id]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(JSON.parse(fake.requests[0]?.body ?? "")).toEqual({
			archived: false,
		});
		const confirmed = await cli(["sites", "restore", SITE.id, "--confirm"]);
		expect(confirmed.code).toBe(EXIT.usage);
	});

	it("pins with PUT and unpins with DELETE, by id or by slug, and prints the pinned state", async () => {
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [SITE] } },
			"PUT /v1/sites/{id}/pin": {
				status: 200,
				body: { id: SITE.id, pinned: true },
			},
			"DELETE /v1/sites/{id}/pin": {
				status: 200,
				body: { id: SITE.id, pinned: false },
			},
		});
		const pinned = await cli(["sites", "pin", SITE.id]);
		expect(pinned.code, pinned.err).toBe(EXIT.ok);
		expect(pinned.out).toContain("pinned");
		expect(fake.requests[0]?.method).toBe("PUT");
		expect(fake.requests[0]?.path).toBe(`/v1/sites/${SITE.id}/pin`);
		const unpinned = await cli(["sites", "unpin", "shop", "--json"]);
		expect(unpinned.code, unpinned.err).toBe(EXIT.ok);
		expect(JSON.parse(unpinned.out)).toEqual({ id: SITE.id, pinned: false });
		expect(fake.requests[2]?.method).toBe("DELETE");
		expect(fake.requests[2]?.path).toBe(`/v1/sites/${SITE.id}/pin`);
	});

	it("escapes hostile text from the server in the answer of archive", async () => {
		await serve({
			"PATCH /v1/sites/{id}": {
				status: 200,
				body: { ...SITE, name: HOSTILE_TERMINAL.clear_screen },
			},
		});
		const result = await cli(["sites", "restore", SITE.id]);
		expect(result.code).toBe(EXIT.ok);
		expect(result.out).not.toContain("\u001b");
		// biome-ignore lint/suspicious/noControlCharactersInRegex: the point of the test
		expect(result.out).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/);
	});

	it("refuses an update with nothing to change, and sends nothing", async () => {
		const fake = await serve({});
		const result = await cli(["sites", "update", SITE.id]);
		expect(result.code).toBe(EXIT.usage);
		expect(fake.requests).toEqual([]);
	});

	it("refuses an argument that is neither an id nor a slug, and sends nothing", async () => {
		const fake = await serve({});
		const result = await cli(["sites", "show", "Not A Slug!"]);
		expect(result.code).toBe(EXIT.usage);
		expect(fake.requests).toEqual([]);
	});
});

describe("keys", () => {
	it("lists keys and never prints a key", async () => {
		await serve({
			"GET /v1/keys": {
				status: 200,
				body: {
					keys: [
						keyFixture(),
						keyFixture({
							id: "zzzzzzzzzzz1",
							name: "Old",
							site_id: SITE.id,
							revoked_at: "2026-12-08T11:00:00.000Z",
							last_used_at: "2026-12-07T11:00:00.000Z",
						}),
					],
				},
			},
		});
		const result = await cli(["keys", "list"]);
		expect(result.code).toBe(EXIT.ok);
		expect(result.out).toContain("abcdefghij12");
		expect(result.out).toContain("read, manage");
		expect(result.out).toContain("revoked");
		expect(result.out).toContain(SITE.id);
		expect(result.out).not.toContain(key);
		const json = await cli(["keys", "list", "--json"]);
		expect(JSON.parse(json.out).keys).toHaveLength(2);
	});

	it("creates a key and prints the new key once, on standard output only", async () => {
		const created = createdKeyFixture({
			scopes: ["read", "manage"],
			site_id: SITE.id,
		});
		const fake = await serve({
			"GET /v1/sites": { status: 200, body: { sites: [SITE] } },
			"POST /v1/keys": { status: 201, body: created },
		});
		const result = await cli([
			"keys",
			"create",
			"--name",
			"Agent",
			"--scope",
			"read",
			"--scope",
			"manage",
			"--site",
			SITE.id,
		]);
		expect(result.code).toBe(EXIT.ok);
		expect(result.out.split(created.key)).toHaveLength(2);
		expect(result.err).not.toContain(created.key);
		expect(result.err).toContain("shown once");
		expect(JSON.parse(fake.requests[0]?.body ?? "")).toEqual({
			name: "Agent",
			scopes: ["read", "manage"],
			site_id: SITE.id,
		});

		const json = await cli([
			"keys",
			"create",
			"--name",
			"Agent",
			"--scope",
			"read",
			"--site",
			"shop",
			"--json",
		]);
		expect(json.code).toBe(EXIT.ok);
		expect(JSON.parse(json.out)).toEqual(created);
		expect(json.err).not.toContain(created.key);
		// The slug was looked up first, and the key was made for its id.
		expect(JSON.parse(fake.requests.at(-1)?.body ?? "").site_id).toBe(SITE.id);
	});

	it("makes a key for every site when --site is left out", async () => {
		const fake = await serve({
			"POST /v1/keys": { status: 201, body: createdKeyFixture() },
		});
		const result = await cli([
			"keys",
			"create",
			"--name",
			"A",
			"--scope",
			"read",
		]);
		expect(result.code).toBe(EXIT.ok);
		expect(JSON.parse(fake.requests[0]?.body ?? "")).toEqual({
			name: "A",
			scopes: ["read"],
			site_id: null,
		});
	});

	it("refuses an unknown scope and a create without a name or a scope, and sends nothing", async () => {
		const fake = await serve({});
		for (const argv of [
			["keys", "create", "--name", "A", "--scope", "admin"],
			["keys", "create", "--name", "A"],
			["keys", "create", "--scope", "read"],
		]) {
			expect((await cli(argv)).code, argv.join(" ")).toBe(EXIT.usage);
		}
		expect(fake.requests).toEqual([]);
	});

	it("refuses to revoke without --confirm, sends no request and reads no credentials", async () => {
		const fake = await serve({
			"DELETE /v1/keys/{id}": { status: 200, body: revokedKeyFixture() },
		});
		const result = await cli(["keys", "revoke", "abcdefghij12"], {
			url: "not an address",
			key: null,
		});
		expect(result.code).toBe(EXIT.usage);
		expect(result.err).toContain("--confirm");
		expect(result.out).toBe("");
		expect(fake.requests).toEqual([]);
		const json = await cli(["keys", "revoke", "abcdefghij12", "--json"]);
		expect(json.code).toBe(EXIT.usage);
		expect(json.out).toBe("");
		expect(fake.requests).toEqual([]);
	});

	it("revokes with --confirm", async () => {
		const fake = await serve({
			"DELETE /v1/keys/{id}": { status: 200, body: revokedKeyFixture() },
		});
		const result = await cli(["keys", "revoke", "abcdefghij12", "--confirm"]);
		expect(result.code).toBe(EXIT.ok);
		expect(result.out).toContain("abcdefghij12");
		expect(result.out).toContain("2 keys");
		expect(fake.requests[0]?.method).toBe("DELETE");
		expect(fake.requests[0]?.path).toBe("/v1/keys/abcdefghij12");
		const json = await cli([
			"keys",
			"revoke",
			"abcdefghij12",
			"--confirm",
			"--json",
		]);
		expect(JSON.parse(json.out)).toEqual(revokedKeyFixture());
	});
});

describe("exit codes", () => {
	it("exits 1 on an error answer, with its code and fixed message on standard error only", async () => {
		await serve({
			"POST /v1/sites": {
				status: 409,
				body: errorFixture("conflict", "The value is taken by another site.", [
					"slug",
				]),
			},
			"GET /v1/sites": {
				status: 403,
				body: errorFixture("forbidden", "Forbidden."),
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
		]);
		expect(result.code).toBe(EXIT.failure);
		expect(result.out).toBe("");
		expect(result.err).toContain("conflict");
		expect(result.err).toContain("The value is taken by another site.");
		expect(result.err).toContain("slug");
		expect(result.err).toContain("req-fixture");

		const json = await cli(["sites", "list", "--json"]);
		expect(json.code).toBe(EXIT.failure);
		expect(json.out).toBe("");
		expect(JSON.parse(json.err)).toEqual({
			error: { ...errorFixture("forbidden", "Forbidden.").error, status: 403 },
		});
	});

	it("exits 1 on an answer it cannot read, and on a redirect, which it does not follow", async () => {
		const elsewhere = await startFakeApi({
			"GET /v1/sites": { status: 200, body: { sites: [] } },
		});
		try {
			await serve({
				"GET /v1/sites": { status: 200, raw: "not json" },
				"GET /v1/keys": {
					status: 302,
					headers: { location: `${elsewhere.url}/v1/sites` },
				},
			});
			const garbled = await cli(["sites", "list"]);
			expect(garbled.code).toBe(EXIT.failure);
			const redirected = await cli(["keys", "list"]);
			expect(redirected.code).toBe(EXIT.failure);
			expect(redirected.err).toContain("302");
			expect(elsewhere.requests).toEqual([]);
		} finally {
			await elsewhere.close();
		}
	});

	it("exits 2 for an unknown command, an unknown flag, a flag with no value and the wrong number of arguments", async () => {
		const fake = await serve({});
		for (const argv of [
			[],
			["nope"],
			["sites"],
			["sites", "nope"],
			["sites", "list", "--nope"],
			["sites", "summary", "--sort", "net"],
			["sites", "summary", "--direction", "up"],
			["sites", "list", "extra"],
			["sites", "show"],
			["sites", "show", "a", "b"],
			["sites", "create", "--name"],
			["sites", "create", "--name", "--slug", "x"],
			["sites", "list", "--json=yes"],
			["version", "extra"],
		]) {
			const result = await cli(argv);
			expect(result.code, argv.join(" ")).toBe(EXIT.usage);
			expect(result.out, argv.join(" ")).toBe("");
			expect(result.err.length, argv.join(" ")).toBeGreaterThan(0);
		}
		expect(fake.requests).toEqual([]);
	});

	it("exits 2 when the credentials are missing or refused", async () => {
		const missing = await cli(["sites", "list"], { url: "", key: null });
		expect(missing.code).toBe(EXIT.usage);
		expect(missing.err).toContain("METRICS_URL");
		const badKey = await cli(["sites", "list"], {
			url: "http://127.0.0.1:1",
			key: "not-a-key",
		});
		expect(badKey.code).toBe(EXIT.usage);
		expect(badKey.err).not.toContain("not-a-key");
	});

	it("exits 3 when nothing listens at the address", async () => {
		const port = await closedPort();
		for (const argv of [["sites", "list"], ["version"], ["keys", "list"]]) {
			const result = await cli(argv, { url: `http://127.0.0.1:${port}` });
			expect(result.code, argv.join(" ")).toBe(EXIT.unreachable);
			expect(result.err).toContain(`127.0.0.1:${port}`);
		}
	});

	it("exits 3 when the server does not answer within the time limit", async () => {
		const silent = await silentServer();
		try {
			const result = await cli(["sites", "list"], {
				url: silent.url,
				timeoutMs: 300,
			});
			expect(result.code).toBe(EXIT.unreachable);
			expect(result.err).toContain("did not answer");
		} finally {
			await silent.close();
		}
	});
});

describe("help", () => {
	it("prints every command with --help and exits 0", async () => {
		const result = await cli(["--help"]);
		expect(result.out).toMatch(/^Usage: folkstats <command> /);
		expect(result.code).toBe(EXIT.ok);
		for (const name of [
			"version",
			"sites list",
			"sites show",
			"sites create",
			"sites update",
			"keys list",
			"keys create",
			"keys revoke",
		]) {
			expect(result.out).toContain(name);
		}
	});

	it("prints a command's options with --help, sends nothing and needs no credentials", async () => {
		const fake = await serve({});
		const result = await cli(["keys", "revoke", "--help"], {
			url: "",
			key: null,
		});
		expect(result.code).toBe(EXIT.ok);
		expect(result.out).toContain("--confirm");
		expect(result.out).toContain("--json");
		expect(result.out).toContain("DELETE /v1/keys/{id}");
		expect(result.out).toMatch(/^Usage: folkstats keys revoke /);
		expect(fake.requests).toEqual([]);
	});
});

describe("hostile text from the server", () => {
	const names = Object.values(HOSTILE_TERMINAL);
	const hostileSites = names.map((name, i) =>
		siteFixture({
			slug: `s${i}`,
			name,
			hostnames: [`${name}.example`],
			time_zone: name,
		}),
	);
	const hostileKeys = names.map((name, i) =>
		keyFixture({ id: `k${String(i).padStart(11, "0")}`, name }),
	);

	/** No character a terminal acts on, other than the line breaks between lines. */
	const safe = (output: string) =>
		!RAW_UNSAFE.test(output.replaceAll("\n", ""));

	it("is escaped in every human output and in error messages, and parses back the same from --json", async () => {
		await serve({
			"GET /v1/sites": { status: 200, body: { sites: hostileSites } },
			"GET /v1/sites/{id}": { status: 200, body: hostileSites[0] },
			"GET /v1/keys": { status: 200, body: { keys: hostileKeys } },
			"POST /v1/keys": {
				status: 201,
				body: createdKeyFixture({ name: HOSTILE_TERMINAL.clear_screen }),
			},
			"DELETE /v1/keys/{id}": {
				status: 200,
				body: revokedKeyFixture({ name: HOSTILE_TERMINAL.osc_hyperlink }),
			},
			"PATCH /v1/sites/{id}": {
				status: 400,
				body: errorFixture("validation_failed", HOSTILE_TERMINAL.colour, [
					HOSTILE_TERMINAL.rtl_override,
				]),
			},
		});
		const runs: Result[] = [];
		for (const argv of [
			["sites", "list"],
			["sites", "show", hostileSites[0]?.id ?? ""],
			["keys", "list"],
			["keys", "create", "--name", "x", "--scope", "read"],
			["keys", "revoke", "abcdefghij12", "--confirm"],
			["sites", "update", hostileSites[0]?.id ?? "", "--name", "x"],
		]) {
			const result = await cli(argv);
			runs.push(result);
			expect(safe(result.out), `${argv.join(" ")} out`).toBe(true);
			expect(safe(result.err), `${argv.join(" ")} err`).toBe(true);
		}
		// A line break in a name is escaped, so each table has one line a row.
		expect(runs[0]?.out.split("\n")).toHaveLength(hostileSites.length + 1);
		expect(runs[2]?.out.split("\n")).toHaveLength(hostileKeys.length + 1);
		const all = runs.map((r) => `${r.out}\n${r.err}`).join("\n");
		expect(all).toContain("shop\\u{1b}[2J\\u{1b}[Hhome");
		expect(all).toContain("invoice\\u{202e}gpj.exe");
		expect(all).toContain("a\\u{9b}2Jb");
		expect(all).toContain("\\u{1b}[31mred");

		const json = await cli(["sites", "list", "--json"]);
		expect(safe(json.out)).toBe(true);
		expect(JSON.parse(json.out)).toEqual({ sites: hostileSites });
		const jsonError = await cli([
			"sites",
			"update",
			hostileSites[0]?.id ?? "",
			"--name",
			"x",
			"--json",
		]);
		expect(RAW_UNSAFE.test(jsonError.err)).toBe(false);
		expect(JSON.parse(jsonError.err).error.message).toBe(
			HOSTILE_TERMINAL.colour,
		);
	});
});

describe("secrets", () => {
	it("never prints the key it was given, in any output of any command", async () => {
		const created = createdKeyFixture();
		await serve({
			"GET /health": {
				status: 200,
				body: {
					status: "ok",
					version: "1",
					commit: "c",
					startedAt: "2026-12-08T10:00:00.000Z",
					database: true,
					dashboard: true,
				},
			},
			"GET /v1/sites": { status: 200, body: { sites: [SITE] } },
			"GET /v1/sites/{id}": { status: 200, body: SITE },
			"POST /v1/sites": {
				status: 201,
				body: {
					...SITE,
					settings: { ...SITE.settings, analytics_mode: "privacy" },
				},
			},
			"PATCH /v1/sites/{id}": {
				status: 403,
				body: errorFixture("forbidden", "Forbidden."),
			},
			"GET /v1/keys": { status: 200, body: { keys: [keyFixture()] } },
			"POST /v1/keys": { status: 201, body: created },
			"DELETE /v1/keys/{id}": { status: 200, body: revokedKeyFixture() },
		});
		const outputs: string[] = [];
		for (const argv of [
			["version"],
			["sites", "list"],
			["sites", "show", SITE.id],
			["sites", "show", "shop"],
			["sites", "create", "--name", "S", "--slug", "s", "--hostname", "a.b"],
			["sites", "update", SITE.id, "--name", "S"],
			["keys", "list"],
			["keys", "create", "--name", "A", "--scope", "read"],
			["keys", "revoke", "abcdefghij12"],
			["keys", "revoke", "abcdefghij12", "--confirm"],
			["sites", "list", "--nope"],
			// A secret typed as a flag by mistake is not echoed back.
			["sites", "list", `--api-key=${key}`],
			["sites", "list", "--token", key],
		]) {
			for (const json of [false, true]) {
				const result = await cli(json ? [...argv, "--json"] : argv);
				outputs.push(result.out, result.err);
				expect(result.err).not.toContain(created.key);
			}
		}
		const text = outputs.join("\n");
		expect(text).not.toContain(key);
		expect(text).not.toContain(key.slice(17));
	});
});
