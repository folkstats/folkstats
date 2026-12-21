import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { components } from "@folkstats/api-client";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { EXIT, run } from "./run.js";
import {
	type Answer,
	type FakeApi,
	type Recorded,
	type Routes,
	startFakeApi,
} from "./testing/fake-api.js";
import {
	botsFixture,
	dropsFixture,
	errorFixture,
	jobFixture,
	jobsFixture,
	siteFixture,
	stripeConnectionFixture,
	stripeModeFixture,
	trafficRulesFixture,
} from "./testing/fixtures.js";
import { HOSTILE_TERMINAL } from "./testing/hostile.js";
import { fakeApiKey } from "./testing/secrets.js";

/**
 * `doctor` (#97) against a fake of the API on a loopback port. Each of the
 * checks is driven to `pass`, to `fail` and to `blind`, and the exit
 * code is held for each. A blind result is never worded or shaped like a
 * pass. The fake holds what the real routes answer, in the shapes of the
 * OpenAPI document.
 */

type Drops = components["schemas"]["Drops"];

let home = "";
let api: FakeApi | undefined;
const key = fakeApiKey();

beforeAll(() => {
	home = mkdtempSync(join(tmpdir(), "mm-cli-doctor-"));
});
afterAll(() => {
	rmSync(home, { recursive: true, force: true });
});
afterEach(async () => {
	await api?.close();
	api = undefined;
});

const WAIT = { waitMs: 400, pollMs: 25 };

async function cli(
	argv: string[],
	routes: Routes,
	options: {
		env?: Record<string, string>;
		stripe?: string;
		probe?: unknown;
	} = {},
) {
	api = await startFakeApi(routes);
	const out: string[] = [];
	const err: string[] = [];
	const code = await run(argv, {
		env: {
			HOME: home,
			METRICS_API_KEY: key,
			METRICS_URL: api.url,
			...options.env,
		},
		out: (text) => out.push(text),
		err: (text) => err.push(text),
		roundTrip: WAIT,
		...(options.probe === undefined ? {} : { consentProbe: options.probe }),
		...(options.stripe ? { stripeApiUrl: options.stripe } : {}),
	});
	return { code, out: out.join("\n"), err: err.join("\n"), fake: api };
}

const json = (out: string) =>
	JSON.parse(out) as {
		id: string;
		site: string | null;
		status: string;
		message: string;
		fix: string | null;
		data?: unknown;
	}[];

/** A site whose operator decided the consent choice, so `consent` passes (#93). */
function decided(overrides: Parameters<typeof siteFixture>[0] = {}) {
	const made = siteFixture(overrides);
	return { ...made, settings: { ...made.settings, require_consent: false } };
}

/** The rule the healthy site holds, so every check has something to look at. */
const MONITOR_RULE = {
	name: "uptime",
	action: "internal" as const,
	user_agent: "molted-pinger",
};

/** The marker rule the healthy site holds, so the marker rules check has one (#289). */
const MARKER_RULE = {
	name: "e2e",
	action: "internal" as const,
	marker: "e2e-run",
};

const site = decided({
	settings: {
		...siteFixture().settings,
		require_consent: false,
		traffic_rules: [MONITOR_RULE, MARKER_RULE],
	},
});
const NOW = "2026-12-09T12:00:00.000Z";

const health = (overrides: Record<string, unknown> = {}): Answer => ({
	status: 200,
	body: {
		status: "ok",
		version: "0.0.0",
		commit: "c",
		startedAt: "2026-12-08T10:00:00.000Z",
		database: true,
		dashboard: true,
		...overrides,
	},
});

const migrations = (overrides: Record<string, unknown> = {}): Answer => ({
	status: 200,
	body: {
		server_latest: 17,
		database_latest: 17,
		missing: [],
		unknown: [],
		...overrides,
	},
});

const hostnames = (
	rows: {
		hostname: string;
		state: "fresh" | "stale" | "never";
		last_event_at: string | null;
		age_seconds: number | null;
	}[],
): Answer => ({
	status: 200,
	body: {
		site_id: site.id,
		as_of: NOW,
		stale_after_minutes: 60,
		hostnames: rows,
	},
});

const FRESH_HOSTS = hostnames([
	{
		hostname: "shop.example",
		state: "fresh",
		last_event_at: "2026-12-09T11:50:00.000Z",
		age_seconds: 600,
	},
	{
		hostname: "www.shop.example",
		state: "fresh",
		last_event_at: "2026-12-09T11:59:00.000Z",
		age_seconds: 60,
	},
]);

/** When the site's server last reported a page request, in the live answer (#289). */
const LAST_REPORT = "2026-12-09T11:58:00.000Z";

function liveAnswer(
	testAt: string | null,
	lastReport: string | null = LAST_REPORT,
) {
	return {
		site_id: site.id,
		visitors: 0,
		window_seconds: 300,
		since: "2026-12-09T11:55:00.000Z",
		until: NOW,
		freshness: {
			state: "fresh",
			as_of: NOW,
			stale_after_minutes: 60,
			last_event_at: null,
			last_test_event_at: testAt,
			kinds: {
				browser: { state: "never", last_event_at: null },
				server: { state: "never", last_event_at: null },
				request: {
					state: lastReport === null ? "never" : "fresh",
					last_event_at: lastReport,
				},
			},
		},
	};
}

/**
 * A live read that shows a new test time once a test event was posted. The
 * answer to `POST /api/event` is 202 and says nothing, as the real one.
 */
function roundTrip(options: { arrives: boolean; before?: string | null }) {
	let posted = false;
	return {
		"POST /api/event": () => {
			posted = true;
			return { status: 202 } satisfies Answer;
		},
		"GET /v1/sites/{id}/query/live": (): Answer => ({
			status: 200,
			body: liveAnswer(
				posted && options.arrives
					? "2026-12-09T12:00:01.000Z"
					: (options.before ?? null),
			),
		}),
	} satisfies Routes;
}

/** The answer of the invariants route (#185), clean unless told otherwise. */
const invariants = (overrides: Record<string, unknown> = {}): Answer => ({
	status: 200,
	body: {
		site_id: site.id,
		as_of: NOW,
		sessions: 120,
		event_visitor_mismatch: 0,
		event_outside_session: 0,
		event_without_session: 0,
		session_without_events: 0,
		...overrides,
	},
});

/** The answer of the encryption key route (#186), every value opening unless told otherwise. */
const keyCheck = (overrides: Record<string, unknown> = {}): Answer => ({
	status: 200,
	body: {
		sealed: 3,
		sites: [
			{
				site_id: site.id,
				slug: "shop",
				current_opens: true,
				previous_opens: true,
			},
			{
				site_id: "00000000-0000-4000-8000-0000000000b2",
				slug: "blog",
				current_opens: true,
				previous_opens: null,
			},
		],
		...overrides,
	},
});

/**
 * The answer of the traffic rules route (#114, #273), for the current UTC day
 * and the one before. The rules are small beside the site's events and the
 * server trusts a proxy, unless told otherwise.
 */
const traffic = (
	overrides: Partial<ReturnType<typeof trafficRulesFixture>> = {},
): Answer => ({
	status: 200,
	body: trafficRulesFixture({
		site_id: site.id,
		from: "2026-12-08",
		to: "2026-12-09",
		total: 10,
		stored_events: 290,
		total_share: 0.0333,
		rules: [
			{ ...MONITOR_RULE, count: 6, share: 0.02 },
			{ ...MARKER_RULE, count: 4, share: 0.0133 },
		],
		retired: [],
		days: [
			{ day: "2026-12-09", rule: "uptime", count: 6 },
			{ day: "2026-12-09", rule: "e2e", count: 4 },
		],
		trusts_proxies: true,
		// Every stored event came from a browser unless told otherwise (#273).
		stored_browser_events: overrides.stored_events ?? 290,
		...overrides,
	}),
});

const botAnswer =
	(overrides: Partial<ReturnType<typeof botsFixture>> = {}) =>
	(r: Recorded) => ({
		status: 200,
		body: botsFixture({
			site_id: site.id,
			from: r.query.get("from") ?? "",
			to: r.query.get("to") ?? "",
			...overrides,
		}),
	});
/** Every route answers as a healthy install does. */
function healthy(overrides: Routes = {}): Routes {
	return {
		"GET /health": health(),
		"POST /v1/sites/{id}/privacy-notice": {
			status: 200,
			body: {
				version: 1,
				draft: true,
				review: {
					state: "current",
					reviewed_at: NOW,
					revision: "b".repeat(64),
					changes: [],
				},
			},
		},
		"GET /v1/migrations": migrations(),
		"GET /v1/doctor/one-address": { status: 200, body: { status: "clear" } },
		"GET /v1/sites": { status: 200, body: { sites: [site] } },
		"GET /v1/sites/{id}/hostnames": FRESH_HOSTS,
		"GET /v1/sites/{id}/invariants": invariants(),
		"GET /v1/identify-secrets/check": keyCheck(),
		"GET /v1/sites/{id}/silence": {
			status: 200,
			body: {
				state: "disabled",
				as_of: "2026-03-16T13:00:00.000Z",
				last_event_at: null,
				window_minutes: 120,
				threshold: 5,
			},
		},
		"GET /v1/email/status": {
			status: 200,
			body: {
				configured: false,
				state: "unconfigured",
				last_send_at: null,
				last_failure_at: null,
			},
		},
		"GET /v1/jobs": { status: 200, body: jobsFixture() },
		"GET /v1/sites/{id}/traffic-rules": traffic(),
		"GET /v1/sites/{id}/bots": botAnswer(),
		// No ids question refused, so the ids check passes (#268). A page seen
		// by the script and the server was paired, so the marker rules check
		// sees the pairing work (#289).
		"GET /v1/sites/{id}/drops": {
			status: 200,
			body: dropsFixture({
				days: [
					...dropsFixture().days,
					{ day: "2026-12-09", reason: "duplicate_page_view", count: 3 },
				],
			}),
		},
		// No site holds a Stripe secret, so the stripe check of #42 is skipped.
		"GET /v1/sites/{id}/stripe": {
			status: 200,
			body: stripeConnectionFixture({ site_id: site.id }),
		},
		...roundTrip({ arrives: true }),
		...overrides,
	};
}

const statusOf = (out: string, id: string) =>
	json(out).find((r) => r.id === id)?.status;

describe("doctor on a healthy install", () => {
	it("passes the fifteen checks, skips the sender and three Stripe checks with no site connected, exits 0, and says what the round trip does not prove", async () => {
		const result = await cli(["doctor"], healthy());
		expect(result.err).toBe("");
		expect(result.code).toBe(EXIT.ok);
		expect(result.out).toMatch(/pass\s+server/);
		expect(result.out).toMatch(/pass\s+migrations/);
		expect(result.out).toMatch(/pass\s+hostnames/);
		expect(result.out).toMatch(/pass\s+test_event/);
		expect(result.out).toMatch(/pass\s+consent/);
		expect(result.out).toMatch(/pass\s+invariants/);
		expect(result.out).toMatch(/pass\s+encryption_key/);
		expect(result.out).toMatch(/pass\s+jobs/);
		expect(result.out).toMatch(/pass\s+traffic_rules/);
		expect(result.out).toMatch(/pass\s+marker_rules/);
		expect(result.out).toContain(
			"15 passed, 0 warned, 0 failed, 1 blind, 5 skipped",
		);
		expect(result.out).toContain("proves ingest works");
		expect(result.out).toContain("does not prove the script is installed");
	});

	it("skips unavailable Stripe and checkout checks on a Privacy site #405", async () => {
		const checked = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/sites": {
					status: 200,
					body: {
						sites: [
							{
								...site,
								settings: { ...site.settings, analytics_mode: "privacy" },
							},
						],
					},
				},
			}),
		);
		expect(checked.fake.requests.some((r) => r.path.endsWith("/stripe"))).toBe(
			false,
		);
		for (const id of ["ids", "stripe", "stripe_shared", "reconcile"])
			expect(json(checked.out).find((r) => r.id === id)).toMatchObject({
				status: "skip",
				message: expect.stringMatching(/Privacy/),
			});
		expect(json(checked.out).find((r) => r.id === "consent")?.status).toBe(
			"pass",
		);
	});
	it("prints one JSON array with --json, and nothing else on standard output", async () => {
		const result = await cli(["doctor", "--json"], healthy());
		expect(result.code).toBe(EXIT.ok);
		const results = json(result.out);
		expect(results.map((r) => [r.id, r.site, r.status])).toEqual([
			["server", null, "pass"],
			["release", null, "blind"],
			["migrations", null, "pass"],
			["one_address", null, "pass"],
			["hostnames", "shop", "pass"],
			["test_event", "shop", "pass"],
			["consent", "shop", "pass"],
			["privacy_review", "shop", "pass"],
			["invariants", "shop", "pass"],
			["encryption_key", null, "pass"],
			["jobs", null, "pass"],
			["email_outbox", "shop", "pass"],
			["email_sender", null, "skip"],
			["silence", "shop", "skip"],
			["traffic_rules", "shop", "pass"],
			["declared_bots", "shop", "pass"],
			["ids", "shop", "pass"],
			["marker_rules", "shop", "pass"],
			["stripe", null, "skip"],
			["stripe_shared", null, "skip"],
			["reconcile", null, "skip"],
		]);
		expect(results.every((r) => typeof r.message === "string")).toBe(true);
	});

	it("sends the key to the routes that need it and none to /health and the event endpoint", async () => {
		const result = await cli(["doctor"], healthy());
		for (const request of result.fake.requests) {
			const open = ["GET /health", "POST /api/event"].includes(
				`${request.method} ${request.route}`,
			);
			expect(request.headers.authorization === undefined, request.route).toBe(
				open,
			);
		}
	});

	it("sends a test event that is marked as one, with the site's public key, and nothing else of the site", async () => {
		const result = await cli(["doctor"], healthy());
		const sent = result.fake.requests.filter((r) => r.route === "/api/event");
		expect(sent).toHaveLength(1);
		const body = JSON.parse((sent[0] as Recorded).body);
		expect(body).toMatchObject({ site: site.site_key, test: true });
		expect(body.url).toBeUndefined();
	});
});

describe("check 1, the server answers and its version matches", () => {
	it("fails when the server's version is not the CLI's, exits 1 and says what to do", async () => {
		const result = await cli(
			["doctor"],
			healthy({ "GET /health": health({ version: "9.9.9" }) }),
		);
		expect(result.code).toBe(EXIT.failure);
		expect(result.out).toMatch(/FAIL\s+server/);
		expect(result.out).toContain("9.9.9");
		expect(result.out).toMatch(/Fix /);
		// The other checks still ran.
		expect(result.out).toMatch(/pass\s+migrations/);
	});

	it("fails when the server answers 503 degraded, and names the part that is down", async () => {
		const bad = health({ status: "degraded", database: false });
		const result = await cli(
			["doctor", "--json"],
			healthy({ "GET /health": { ...bad, status: 503 } }),
		);
		expect(result.code).toBe(EXIT.failure);
		const first = json(result.out)[0];
		expect(first?.status).toBe("fail");
		expect(first?.message).toContain("database");
	});

	it("is blind when the server cannot be reached, never a pass, exits 0 and skips what needs the server", async () => {
		const routes = healthy();
		api = await startFakeApi(routes);
		const dead = api.url;
		await api.close();
		api = undefined;
		const out: string[] = [];
		const err: string[] = [];
		const code = await run(["doctor"], {
			env: { HOME: home, METRICS_API_KEY: key, METRICS_URL: dead },
			out: (t) => out.push(t),
			err: (t) => err.push(t),
			roundTrip: WAIT,
			timeoutMs: 1_000,
		});
		const text = out.join("\n");
		expect(code).toBe(EXIT.ok);
		expect(text).toMatch(/BLIND\s+server/);
		expect(text).not.toMatch(/\bpass\b\s+server/);
		for (const id of [
			"release",
			"migrations",
			"one_address",
			"hostnames",
			"test_event",
			"consent",
			"privacy_review",
			"invariants",
			"encryption_key",
			"jobs",
			"email_outbox",
			"email_sender",
			"silence",
			"traffic_rules",
			"declared_bots",
			"ids",
			"marker_rules",
			"search_sync",
			"search_console",
			"polar",
			"stripe",
			"stripe_shared",
			"reconcile",
		]) {
			expect(text, id).toMatch(new RegExp(`skip\\s+${id}`));
		}
		expect(text).toContain("0 passed, 0 warned, 0 failed, 1 blind, 23 skipped");
		expect(text).toContain("could not see");
	});

	it("is blind when the answer cannot be read", async () => {
		const result = await cli(
			["doctor", "--json"],
			healthy({ "GET /health": { status: 200, raw: "<html>proxy</html>" } }),
		);
		expect(result.code).toBe(EXIT.ok);
		expect(statusOf(result.out, "server")).toBe("blind");
		expect(statusOf(result.out, "migrations")).toBe("skip");
	});
});

describe("release comparison (#98)", () => {
	it.each([
		["0.0.0", "0.0.0", "pass"],
		["1.2.9", "1.2.10", "fail"],
		["1.9.9", "1.10.0", "fail"],
		["1.99.0", "2.0.0", "fail"],
		["2.0.1", "2.0.0", "warn"],
		["0.0.0", "", "blind"],
		["unknown", "1.0.0", "blind"],
		["1.0.0-rc.1", "1.0.0", "blind"],
		["0.0.0", "01.2.3", "blind"],
		["0.0.0", "1.0.0\nprivate", "blind"],
	])(
		"compares the server %s with the supplied release %s",
		async (version, reference, status) => {
			const result = await cli(
				["doctor", "--json"],
				healthy({ "GET /health": health({ version }) }),
				{
					env: { METRICS_LATEST_RELEASE: reference },
				},
			);
			expect(statusOf(result.out, "release")).toBe(status);
			expect(
				result.fake.requests.filter((r) => r.route === "/health"),
			).toHaveLength(1);
			expect(result.out).not.toContain("private");
		},
	);
	it("fails even if the CLI matches a server behind the latest release", async () => {
		const result = await cli(["doctor"], healthy(), {
			env: { METRICS_LATEST_RELEASE: "1.0.0" },
		});
		expect(result.code).toBe(EXIT.failure);
		expect(result.out).toMatch(/FAIL\s+release/);
	});
});

describe("check 2, the database and its migrations are current", () => {
	it("fails when the server carries a migration the database has not applied", async () => {
		const result = await cli(
			["doctor"],
			healthy({
				"GET /v1/migrations": migrations({
					database_latest: 15,
					missing: [16, 17],
				}),
			}),
		);
		expect(result.code).toBe(EXIT.failure);
		expect(result.out).toMatch(/FAIL\s+migrations/);
		expect(result.out).toContain("16");
		expect(result.out).toContain("17");
		expect(result.out).toContain("migrate service");
		expect(result.out).not.toContain("Restart the server");
	});

	it("fails when the database has a migration the server does not carry", async () => {
		const result = await cli(
			["doctor"],
			healthy({
				"GET /v1/migrations": migrations({
					database_latest: 18,
					unknown: [18],
				}),
			}),
		);
		expect(result.code).toBe(EXIT.failure);
		expect(result.out).toMatch(/FAIL\s+migrations/);
		expect(result.out).toContain("18");
	});

	it("says none for a database with no migration applied, not zero", async () => {
		const result = await cli(
			["doctor"],
			healthy({
				"GET /v1/migrations": migrations({
					database_latest: null,
					missing: [1, 17],
				}),
			}),
		);
		expect(result.code).toBe(EXIT.failure);
		expect(result.out).toMatch(/applied none/i);
	});

	it("is blind when the database does not answer, and exits 0", async () => {
		const result = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/migrations": {
					status: 500,
					body: errorFixture("internal_error", "Something went wrong."),
				},
			}),
		);
		expect(result.code).toBe(EXIT.ok);
		expect(statusOf(result.out, "migrations")).toBe("blind");
	});

	it("is blind, and says which key it needs, when the key may not read it", async () => {
		const result = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/migrations": {
					status: 403,
					body: errorFixture("forbidden", "The request was refused."),
				},
			}),
		);
		expect(result.code).toBe(EXIT.ok);
		const row = json(result.out).find((r) => r.id === "migrations");
		expect(row?.status).toBe("blind");
		expect(row?.fix).toContain("read");
	});
});

describe("check 3, the last browser event of each host name", () => {
	it("fails for a host name whose latest event is older than the site's threshold, and says how old", async () => {
		const result = await cli(
			["doctor"],
			healthy({
				"GET /v1/sites/{id}/hostnames": hostnames([
					{
						hostname: "shop.example",
						state: "fresh",
						last_event_at: "2026-12-09T11:50:00.000Z",
						age_seconds: 600,
					},
					{
						hostname: "www.shop.example",
						state: "stale",
						last_event_at: "2026-12-06T12:00:00.000Z",
						age_seconds: 3 * 86_400,
					},
				]),
			}),
		);
		expect(result.code).toBe(EXIT.failure);
		expect(result.out).toMatch(/FAIL\s+hostnames\s+\(shop\)/);
		expect(result.out).toContain("www.shop.example");
		expect(result.out).toContain("3 days");
		expect(result.out).toContain("60 minutes");
	});

	it("fails for a host name with no event, and says its age is unknown and never zero", async () => {
		const result = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/sites/{id}/hostnames": hostnames([
					{
						hostname: "shop.example",
						state: "never",
						last_event_at: null,
						age_seconds: null,
					},
				]),
			}),
		);
		expect(result.code).toBe(EXIT.failure);
		const row = json(result.out).find((r) => r.id === "hostnames");
		expect(row?.status).toBe("fail");
		expect(row?.message).toContain("unknown");
		expect(row?.message).not.toMatch(/\b0 (seconds|minutes)/);
		expect(JSON.stringify(row?.data)).toContain('"age_seconds":null');
	});

	it("is blind when the time limit runs out, and exits 0", async () => {
		const result = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/sites/{id}/hostnames": {
					status: 504,
					body: errorFixture("query_timeout", "The query took too long."),
				},
			}),
		);
		expect(result.code).toBe(EXIT.ok);
		const row = json(result.out).find((r) => r.id === "hostnames");
		expect(row?.status).toBe("blind");
		expect(row?.message).toContain("time limit");
	});

	it("is blind when the site list cannot be read, and the round trip is blind with it", async () => {
		const result = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/sites": {
					status: 500,
					body: errorFixture("internal_error", "Something went wrong."),
				},
			}),
		);
		expect(result.code).toBe(EXIT.ok);
		expect(statusOf(result.out, "hostnames")).toBe("blind");
		expect(statusOf(result.out, "test_event")).toBe("blind");
	});

	it("escapes a host name the server sends, so a terminal never acts on it", async () => {
		const result = await cli(
			["doctor"],
			healthy({
				"GET /v1/sites/{id}/hostnames": hostnames([
					{
						hostname: "evil\u001b[2J.example",
						state: "never",
						last_event_at: null,
						age_seconds: null,
					},
				]),
			}),
		);
		expect(result.out).not.toContain("\u001b");
		expect(result.out).toContain("\\u{1b}");
	});

	it("checks every site of the list, and only the one named by --site", async () => {
		const other = siteFixture({
			slug: "blog",
			hostnames: ["blog.example"],
		});
		const routes = healthy({
			"GET /v1/sites": { status: 200, body: { sites: [site, other] } },
		});
		const all = await cli(["doctor", "--json"], routes);
		expect(
			json(all.out)
				.filter((r) => r.id === "hostnames")
				.map((r) => r.site),
		).toEqual(["shop", "blog"]);
		const one = await cli(["doctor", "--json", "--site", "blog"], routes);
		expect(
			json(one.out)
				.filter((r) => r.id === "hostnames")
				.map((r) => r.site),
		).toEqual(["blog"]);
		const hostRequests = one.fake.requests.filter(
			(r) => r.route === "/v1/sites/{id}/hostnames",
		);
		expect(hostRequests.map((r) => r.path)).toEqual([
			`/v1/sites/${other.id}/hostnames`,
		]);
	});

	it("fails with exit 1 for a site that no id or slug names", async () => {
		const result = await cli(["doctor", "--site", "nosuch"], healthy());
		expect(result.code).toBe(EXIT.failure);
		expect(result.out).toBe("");
	});
});

describe("check 4, the test event round trip", () => {
	it("fails when the event is sent and no test time ever moves, and exits 1", async () => {
		const result = await cli(
			["doctor"],
			healthy(roundTrip({ arrives: false })),
		);
		expect(result.code).toBe(EXIT.failure);
		expect(result.out).toMatch(/FAIL\s+test_event\s+\(shop\)/);
		expect(result.out).toContain("did not arrive");
	});

	it("does not take a test time that was already there before the event for its own", async () => {
		const result = await cli(
			["doctor"],
			healthy(
				roundTrip({ arrives: false, before: "2026-12-09T11:00:00.000Z" }),
			),
		);
		expect(result.code).toBe(EXIT.failure);
		expect(result.out).toMatch(/FAIL\s+test_event/);
	});

	it("passes when the test time moves later than the one it read before it sent", async () => {
		const result = await cli(
			["doctor"],
			healthy(roundTrip({ arrives: true, before: "2026-12-09T11:00:00.000Z" })),
		);
		expect(result.code).toBe(EXIT.ok);
		expect(result.out).toMatch(/pass\s+test_event/);
	});

	it("is blind when the time of the last test event cannot be read, and exits 0", async () => {
		const result = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/sites/{id}/query/live": {
					status: 504,
					body: errorFixture("query_timeout", "The query took too long."),
				},
			}),
		);
		expect(result.code).toBe(EXIT.ok);
		expect(statusOf(result.out, "test_event")).toBe("blind");
		// Nothing was sent when the first read failed.
		expect(result.fake.requests.some((r) => r.route === "/api/event")).toBe(
			false,
		);
	});

	it("is blind when the event cannot be sent", async () => {
		const result = await cli(
			["doctor", "--json"],
			healthy({ "POST /api/event": { status: 502, raw: "bad gateway" } }),
		);
		// The endpoint answers 202 for everything, so any other status is not
		// the endpoint and says nothing about ingest.
		expect(result.code).toBe(EXIT.ok);
		expect(statusOf(result.out, "test_event")).toBe("blind");
	});

	it("is skipped for an archived site, which accepts no events", async () => {
		const archived = siteFixture({
			id: site.id,
			archived_at: "2026-12-01T00:00:00.000Z",
		});
		const result = await cli(
			["doctor", "--json", "--site", "shop"],
			healthy({
				"GET /v1/sites": { status: 200, body: { sites: [archived] } },
			}),
		);
		expect(statusOf(result.out, "test_event")).toBe("skip");
		expect(result.fake.requests.some((r) => r.route === "/api/event")).toBe(
			false,
		);
	});
});

describe("check 5, the consent choice (#93)", () => {
	const undecided = siteFixture({ slug: "blog", hostnames: ["blog.example"] });

	it("fails for a site whose require_consent is not decided, exits 1, and names the two ways to decide it", async () => {
		expect(undecided.settings.require_consent).toBeNull();
		const result = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/sites": { status: 200, body: { sites: [site, undecided] } },
			}),
		);
		expect(result.code).toBe(EXIT.failure);
		const rows = json(result.out).filter((r) => r.id === "consent");
		expect(rows.map((r) => [r.site, r.status])).toEqual([
			["shop", "pass"],
			["blog", "fail"],
		]);
		const failed = rows[1];
		expect(failed?.message).toContain("require_consent");
		expect(failed?.fix).toContain("sites update blog --require-consent");
		expect(failed?.fix).toContain("privacy.require_consent");
		expect(failed?.fix).toContain("metrics.config.json");
		expect(failed?.fix).toContain("data-require-consent");
	});

	it("passes for true and for false, and says it cannot see the snippet on the site's pages", async () => {
		for (const choice of [true, false]) {
			const chosen = siteFixture();
			chosen.settings.require_consent = choice;
			const result = await cli(
				["doctor", "--json"],
				healthy({
					"GET /v1/sites": { status: 200, body: { sites: [chosen] } },
					"GET /v1/sites/{id}/drops": {
						status: 200,
						body: dropsFixture({ site_id: chosen.id }),
					},
				}),
			);
			const row = json(result.out).find((r) => r.id === "consent");
			expect(row?.status, String(choice)).toBe("pass");
			expect(row?.message).toContain("cannot see the snippet");
			expect(row?.data).toMatchObject({
				require_consent: choice,
				respect_gpc: true,
			});
		}
	});

	it("is blind when the site list cannot be read", async () => {
		const result = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/sites": {
					status: 500,
					body: errorFixture("internal_error", "Something went wrong."),
				},
			}),
		);
		expect(result.code).toBe(EXIT.ok);
		expect(statusOf(result.out, "consent")).toBe("blind");
	});
});

describe("check 5 reads the consent drops of a site that requires consent (#200)", () => {
	const requiring = siteFixture({ slug: "shop" });
	requiring.settings.require_consent = true;
	const sitesRoute: Routes = {
		"GET /v1/sites": { status: 200, body: { sites: [requiring] } },
	};
	const drops = (rows: Drops["days"]) =>
		({
			status: 200,
			body: dropsFixture({
				site_id: requiring.id,
				total: rows.reduce((n, r) => n + r.count, 0),
				reasons: [],
				days: rows,
			}),
		}) satisfies Answer;
	const consentRow = (out: string) => json(out).find((r) => r.id === "consent");

	afterEach(() => {
		vi.useRealTimers();
	});

	it("fails when consent_missing was counted, with the count, the days and a hint that names the attribute without calling it the only cause", async () => {
		const result = await cli(
			["doctor", "--json"],
			healthy({
				...sitesRoute,
				"GET /v1/sites/{id}/drops": drops([
					{ day: "2026-12-08", reason: "consent_missing", count: 4 },
					{ day: "2026-12-09", reason: "consent_missing", count: 3 },
					{ day: "2026-12-09", reason: "gpc", count: 50 },
				]),
			}),
		);
		expect(result.code).toBe(EXIT.failure);
		const row = consentRow(result.out);
		expect(row?.status).toBe("fail");
		expect(row?.message).toContain("7");
		// The count holds the page requests a site's server reported too (#89),
		// so the words do not call every one a browser event.
		expect(row?.message).not.toContain("7 browser events");
		expect(row?.message).toContain("reported by the site's server");
		expect(row?.message).toContain("2026-12-08");
		expect(row?.message).toContain("2026-12-09");
		expect(row?.fix).toContain("data-require-consent");
		expect(row?.fix).toContain("consent");
		expect(row?.fix).toContain("older script");
		expect(row?.fix).toContain("directly");
	});

	it("reads the current UTC day and the one before, at a fixed time near midnight UTC", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-12-10T00:00:30.000Z"));
		const result = await cli(
			["doctor", "--json"],
			healthy({
				...sitesRoute,
				"GET /v1/sites/{id}/drops": drops([]),
			}),
		);
		const read = result.fake.requests.find((r) => r.route.endsWith("/drops"));
		expect(read?.query.get("from")).toBe("2026-12-09");
		expect(read?.query.get("to")).toBe("2026-12-10");
	});

	it("passes when only other reasons were counted, and says what it read and what it cannot see", async () => {
		const result = await cli(
			["doctor", "--json"],
			healthy({
				...sitesRoute,
				"GET /v1/sites/{id}/drops": drops([
					{ day: "2026-12-09", reason: "gpc", count: 5 },
				]),
			}),
		);
		expect(result.code).toBe(EXIT.ok);
		const row = consentRow(result.out);
		expect(row?.status).toBe("pass");
		expect(row?.message).toContain("consent_missing");
		expect(row?.message).toContain("sends nothing");
	});

	it("says what it sees of the site's own traffic when the site has traffic rules (#114, review)", async () => {
		const ruled = siteFixture({ slug: "ruled" });
		ruled.settings.require_consent = true;
		ruled.settings.traffic_rules = [
			{ name: "e2e", action: "internal", marker: "e2e-run" },
		];
		const passed = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/sites": { status: 200, body: { sites: [ruled] } },
				"GET /v1/sites/{id}/drops": drops([]),
			}),
		);
		expect(consentRow(passed.out)?.message).toContain("traffic rule");
		const failed = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/sites": { status: 200, body: { sites: [ruled] } },
				"GET /v1/sites/{id}/drops": drops([
					{ day: "2026-12-09", reason: "consent_missing", count: 2 },
				]),
			}),
		);
		const row = consentRow(failed.out);
		expect(row?.status).toBe("fail");
		expect(row?.message).toContain("traffic rule");
		// A site with no rules says nothing about them.
		const plain = await cli(
			["doctor", "--json"],
			healthy({
				...sitesRoute,
				"GET /v1/sites/{id}/drops": drops([]),
			}),
		);
		expect(consentRow(plain.out)?.message).not.toContain("traffic rule");
	});

	it("is blind, and not shaped like a pass, when the drops cannot be read", async () => {
		const cases: [string, Answer][] = [
			["403", { status: 403, body: errorFixture("forbidden", "No.") }],
			[
				"500",
				{ status: 500, body: errorFixture("internal_error", "Something.") },
			],
			["wrong shape", { status: 200, body: { total: "many", days: 3 } }],
			["no days", { status: 200, body: { total: 0 } }],
			[
				"bad row",
				{ status: 200, body: { days: [{ day: 1, reason: null, count: "x" }] } },
			],
		];
		for (const [label, drop] of cases) {
			const result = await cli(
				["doctor", "--json"],
				healthy({ ...sitesRoute, "GET /v1/sites/{id}/drops": drop }),
			);
			const row = consentRow(result.out);
			expect(row?.status, label).toBe("blind");
			expect(row?.message, label).toMatch(/^Could not see\./);
			expect(row?.message, label).not.toContain("passed");
			expect(result.code, label).toBe(EXIT.ok);
		}
	});

	const counterCases: [string, Drops["counter"] | undefined][] = [
		["null", null],
		[
			"incomplete",
			{
				since: "2026-12-09T08:00:00.000Z",
				complete: false,
				failing: true,
				failed_writes: 2,
				last_failed_at: "2026-12-09T09:00:00.000Z",
				lost: 1,
			},
		],
	];

	it("is blind, not a pass, when nothing was found but the drop counter is missing or short", async () => {
		for (const [label, counter] of counterCases) {
			const result = await cli(
				["doctor", "--json"],
				healthy({
					...sitesRoute,
					"GET /v1/sites/{id}/drops": {
						status: 200,
						body: dropsFixture({ site_id: requiring.id, days: [], counter }),
					},
				}),
			);
			const row = consentRow(result.out);
			expect(row?.status, label).toBe("blind");
			expect(row?.message, label).toMatch(/^Could not see\./);
			expect(row?.message, label).toContain("drop counter is missing or short");
		}
	});

	it("still fails on consent_missing when the counter is short, and says the count may be short", async () => {
		for (const [label, counter] of counterCases) {
			const result = await cli(
				["doctor", "--json"],
				healthy({
					...sitesRoute,
					"GET /v1/sites/{id}/drops": {
						status: 200,
						body: dropsFixture({
							site_id: requiring.id,
							counter,
							days: [
								{ day: "2026-12-09", reason: "consent_missing", count: 2 },
							],
						}),
					},
				}),
			);
			const row = consentRow(result.out);
			expect(row?.status, label).toBe("fail");
			expect(row?.message, label).toContain("drop counter is missing or short");
		}
	});

	it("is blind when the answer has no counter or one of the wrong type", async () => {
		for (const counter of [undefined, "yes", { complete: "yes" }]) {
			const { counter: _drop, ...rest } = dropsFixture({
				site_id: requiring.id,
				days: [],
			});
			const body = counter === undefined ? rest : { ...rest, counter };
			const result = await cli(
				["doctor", "--json"],
				healthy({
					...sitesRoute,
					"GET /v1/sites/{id}/drops": { status: 200, body },
				}),
			);
			expect(consentRow(result.out)?.status, String(counter)).toBe("blind");
		}
	});

	it("is blind when the drops request gets no answer", async () => {
		api = await startFakeApi(
			healthy({
				...sitesRoute,
				"GET /v1/sites/{id}/drops": { status: 200, body: {} },
			}),
		);
		const base = api.url;
		const real = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url.includes("/drops")) throw new TypeError("network down");
			return await real(input, init);
		});
		const out: string[] = [];
		await run(["doctor", "--json"], {
			env: { HOME: home, METRICS_API_KEY: key, METRICS_URL: base },
			out: (t) => out.push(t),
			err: () => {},
			roundTrip: WAIT,
		});
		vi.restoreAllMocks();
		const row = consentRow(out.join("\n"));
		expect(row?.status).toBe("blind");
		expect(row?.message).toMatch(/^Could not see\./);
	});

	it("does not read the drops of a site that is undecided or false", async () => {
		const undecided = siteFixture({
			slug: "blog",
			hostnames: ["blog.example"],
		});
		const result = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/sites": { status: 200, body: { sites: [site, undecided] } },
			}),
		);
		// Only the ids check of #268 reads them, once for each site, and the
		// marker rules check of #289 once for the site with a marker rule.
		expect(
			result.fake.requests.filter((r) => r.route.endsWith("/drops")),
		).toHaveLength(3);
	});
});

describe("check 6, the session invariants (#185)", () => {
	const row = (out: string) => json(out).find((r) => r.id === "invariants");
	const REPAIR = "db/migrations/0011_report_indexes.sql";

	it("passes when all four counts are 0 and the site has sessions, and says what it read and what it leaves out", async () => {
		const result = await cli(["doctor", "--json"], healthy());
		expect(result.code).toBe(EXIT.ok);
		const found = row(result.out);
		expect(found?.status).toBe("pass");
		expect(found?.site).toBe("shop");
		expect(found?.message).toContain("120 sessions");
		expect(found?.message).toContain("server events");
		expect(found?.fix).toBeNull();
		expect(found?.data).toMatchObject({
			sessions: 120,
			event_visitor_mismatch: 0,
			event_outside_session: 0,
			event_without_session: 0,
			session_without_events: 0,
		});
	});

	const broken: [string, string, RegExp][] = [
		["event_visitor_mismatch", "visitor id", /2 events carry a visitor id/],
		[
			"event_outside_session",
			"outside",
			/2 events lie outside the time of their session/,
		],
		[
			"event_without_session",
			"no row",
			/2 events name a session that the site has no row for/,
		],
		["session_without_events", "no event", /2 sessions have no event/],
	];

	for (const [field, words, sentence] of broken) {
		it(`fails on ${field} alone, exits 1, and names the invariant and its count`, async () => {
			const result = await cli(
				["doctor", "--json"],
				healthy({
					"GET /v1/sites/{id}/invariants": invariants({ [field]: 2 }),
				}),
			);
			expect(result.code).toBe(EXIT.failure);
			const found = row(result.out);
			expect(found?.status).toBe("fail");
			expect(found?.message).toContain(field);
			expect(found?.message).toContain(words);
			expect(found?.message).toMatch(sentence);
			// The other three are not named.
			for (const [other] of broken) {
				if (other !== field) expect(found?.message).not.toContain(other);
			}
			expect(found?.fix).toContain(REPAIR);
		});
	}

	it("names every broken invariant with its own count, and says one of each in the singular", async () => {
		const result = await cli(
			["doctor"],
			healthy({
				"GET /v1/sites/{id}/invariants": invariants({
					event_visitor_mismatch: 1,
					event_outside_session: 7,
					event_without_session: 1,
					session_without_events: 3,
				}),
			}),
		);
		expect(result.code).toBe(EXIT.failure);
		expect(result.out).toMatch(/FAIL\s+invariants\s+\(shop\)/);
		expect(result.out).toContain("1 event carries a visitor id");
		expect(result.out).toContain("7 events lie outside the time");
		expect(result.out).toContain(
			"1 event names a session that the site has no row for",
		);
		expect(result.out).toContain("3 sessions have no event");
	});

	it("says the repair statement mends the second invariant only, and that the others need the rows looked at", async () => {
		const outside = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/sites/{id}/invariants": invariants({
					event_outside_session: 1,
				}),
			}),
		);
		expect(row(outside.out)?.fix).toMatch(/widens each session row/);
		expect(row(outside.out)?.fix).not.toMatch(/Look at the rows/);
		const other = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/sites/{id}/invariants": invariants({
					event_visitor_mismatch: 1,
				}),
			}),
		);
		expect(row(other.out)?.fix).toMatch(/nothing else/);
		expect(row(other.out)?.fix).toMatch(/Look at the rows/);
	});

	it("is skipped, not passed, for a site with no sessions, and says there is nothing to see", async () => {
		const result = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/sites/{id}/invariants": invariants({ sessions: 0 }),
			}),
		);
		expect(result.code).toBe(EXIT.ok);
		const found = row(result.out);
		expect(found?.status).toBe("skip");
		expect(found?.message).toMatch(/no session/);
		expect(found?.message).toMatch(/nothing to see/);
		expect(found?.message).not.toMatch(/\bpass/);
	});

	it("still fails a site with no sessions whose events name a session", async () => {
		const result = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/sites/{id}/invariants": invariants({
					sessions: 0,
					event_without_session: 5,
				}),
			}),
		);
		expect(result.code).toBe(EXIT.failure);
		expect(row(result.out)?.status).toBe("fail");
		expect(row(result.out)?.message).toContain("event_without_session");
	});

	it("is blind, and not shaped like a pass, when the time limit runs out", async () => {
		const result = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/sites/{id}/invariants": {
					status: 504,
					body: errorFixture("query_timeout", "The query took too long."),
				},
			}),
		);
		expect(result.code).toBe(EXIT.ok);
		const found = row(result.out);
		expect(found?.status).toBe("blind");
		expect(found?.message).toMatch(/^Could not see\./);
		expect(found?.message).toContain("time limit");
		expect(found?.data).toBeUndefined();
	});

	it("is blind for every other read that gives no usable answer", async () => {
		const cases: [string, Answer][] = [
			["403", { status: 403, body: errorFixture("forbidden", "No.") }],
			["404", { status: 404, body: errorFixture("not_found", "No.") }],
			[
				"500",
				{ status: 500, body: errorFixture("internal_error", "Something.") },
			],
			["503", { status: 503, body: errorFixture("busy", "Busy.") }],
			["not json", { status: 200, raw: "<html>proxy</html>" }],
			["no counts", { status: 200, body: { site_id: site.id } }],
			["a count that is text", invariants({ event_outside_session: "0" })],
			["a negative count", invariants({ sessions: -1 })],
			[
				"a count that is not whole",
				invariants({ session_without_events: 0.5 }),
			],
		];
		for (const [label, answer] of cases) {
			const result = await cli(
				["doctor", "--json"],
				healthy({ "GET /v1/sites/{id}/invariants": answer }),
			);
			const found = row(result.out);
			expect(found?.status, label).toBe("blind");
			expect(found?.message, label).toMatch(/^Could not see\./);
			expect(result.code, label).toBe(EXIT.ok);
		}
	});

	it("reads every site of the list, and only the one named by --site", async () => {
		const other = decided({ slug: "blog", hostnames: ["blog.example"] });
		const routes = healthy({
			"GET /v1/sites": { status: 200, body: { sites: [site, other] } },
		});
		const all = await cli(["doctor", "--json"], routes);
		expect(
			json(all.out)
				.filter((r) => r.id === "invariants")
				.map((r) => r.site),
		).toEqual(["shop", "blog"]);
		const one = await cli(["doctor", "--json", "--site", "blog"], routes);
		const asked = one.fake.requests.filter(
			(r) => r.route === "/v1/sites/{id}/invariants",
		);
		expect(asked.map((r) => r.path)).toEqual([
			`/v1/sites/${other.id}/invariants`,
		]);
	});

	it("is skipped when the server check could not see", async () => {
		const result = await cli(
			["doctor", "--json"],
			healthy({ "GET /health": { status: 200, raw: "<html>proxy</html>" } }),
		);
		expect(statusOf(result.out, "invariants")).toBe("skip");
		expect(
			result.fake.requests.filter(
				(r) => r.route === "/v1/sites/{id}/invariants",
			),
		).toEqual([]);
	});
});

describe("check 7, the encryption key opens the identify secrets (#186)", () => {
	const row = (out: string) => json(out).find((r) => r.id === "encryption_key");
	const PATH = "/v1/identify-secrets/check";

	it("passes when every sealed value opens, says how many it tried, and reads the install once", async () => {
		const result = await cli(["doctor", "--json"], healthy());
		expect(result.code).toBe(EXIT.ok);
		const found = row(result.out);
		expect(found?.status).toBe("pass");
		expect(found?.site).toBeNull();
		expect(found?.message).toContain("3 sealed identify secrets");
		expect(found?.message).toContain("2 sites");
		expect(found?.message).toContain("METRICS_ENCRYPTION_KEY");
		expect(found?.data).toEqual({ sealed: 3, sites: expect.any(Array) });
		expect(result.fake.requests.filter((r) => r.route === PATH)).toHaveLength(
			1,
		);
	});

	it("says previous only when a previous secret was tried", async () => {
		const tried = await cli(["doctor", "--json"], healthy());
		expect(row(tried.out)?.message).toContain("current and previous");
		const current = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/identify-secrets/check": keyCheck({
					sealed: 1,
					sites: [
						{
							site_id: site.id,
							slug: "shop",
							current_opens: true,
							previous_opens: null,
						},
					],
				}),
			}),
		);
		const found = row(current.out);
		expect(found?.status).toBe("pass");
		expect(found?.message).not.toContain("previous");
	});

	it("names previous=drop in the fix, because a kept previous secret that does not open fails the check for 24 hours", async () => {
		const result = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/identify-secrets/check": keyCheck({
					sealed: 1,
					sites: [
						{
							site_id: site.id,
							slug: "shop",
							current_opens: false,
							previous_opens: null,
						},
					],
				}),
			}),
		);
		const fix = row(result.out)?.fix ?? "";
		expect(fix).toContain("POST /v1/sites/{id}/identify-secret?previous=drop");
		expect(fix).toContain(
			"folkstats sites identify-secret <site> --previous drop --confirm",
		);
		expect(fix).toMatch(/checks? no proof/);
	});

	it("fails when a current secret does not open, exits 1, names the site by slug and says the two ways out", async () => {
		const result = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/identify-secrets/check": keyCheck({
					sealed: 2,
					sites: [
						{
							site_id: site.id,
							slug: "shop",
							current_opens: false,
							previous_opens: null,
						},
						{
							site_id: "00000000-0000-4000-8000-0000000000b2",
							slug: "blog",
							current_opens: true,
							previous_opens: null,
						},
					],
				}),
			}),
		);
		expect(result.code).toBe(EXIT.failure);
		const found = row(result.out);
		expect(found?.status).toBe("fail");
		expect(found?.message).toContain("shop");
		expect(found?.message).not.toContain("blog");
		expect(found?.message).toContain("METRICS_ENCRYPTION_KEY");
		expect(found?.fix).toMatch(/restore/i);
		expect(found?.fix).toContain("METRICS_ENCRYPTION_KEY");
		expect(found?.fix).toContain("/v1/sites/{id}/identify-secret");
		expect(found?.fix).toMatch(/backend/);
	});

	it("fails when only a previous secret does not open, and says it is the previous one", async () => {
		const result = await cli(
			["doctor"],
			healthy({
				"GET /v1/identify-secrets/check": keyCheck({
					sealed: 2,
					sites: [
						{
							site_id: site.id,
							slug: "shop",
							current_opens: true,
							previous_opens: false,
						},
					],
				}),
			}),
		);
		expect(result.code).toBe(EXIT.failure);
		expect(result.out).toMatch(/FAIL\s+encryption_key/);
		expect(result.out).toContain("shop");
		expect(result.out).toMatch(/previous/);
	});

	it("names every site whose secret does not open", async () => {
		const result = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/identify-secrets/check": keyCheck({
					sealed: 3,
					sites: [
						{
							site_id: "00000000-0000-4000-8000-0000000000b2",
							slug: "blog",
							current_opens: false,
							previous_opens: null,
						},
						{
							site_id: site.id,
							slug: "shop",
							current_opens: false,
							previous_opens: false,
						},
					],
				}),
			}),
		);
		const found = row(result.out);
		expect(found?.status).toBe("fail");
		expect(found?.message).toContain("blog");
		expect(found?.message).toContain("shop");
		expect(found?.message).toMatch(/\b2 sites\b/);
	});

	it("is skipped, not passed, when no secret is sealed, and says there is nothing to see", async () => {
		const result = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/identify-secrets/check": keyCheck({ sealed: 0, sites: [] }),
			}),
		);
		expect(result.code).toBe(EXIT.ok);
		const found = row(result.out);
		expect(found?.status).toBe("skip");
		expect(found?.message).toMatch(/nothing to see/);
		expect(found?.message).not.toMatch(/\bpass/);
	});

	it("is blind, and names the manage scope, for a key that may not read it", async () => {
		const result = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/identify-secrets/check": {
					status: 403,
					body: errorFixture("forbidden", "The request was refused."),
				},
			}),
		);
		expect(result.code).toBe(EXIT.ok);
		const found = row(result.out);
		expect(found?.status).toBe("blind");
		expect(found?.message).toMatch(/^Could not see\./);
		expect(found?.fix).toContain("manage");
		expect(found?.fix).toMatch(/every site/);
		expect(found?.data).toBeUndefined();
	});

	it("is blind, and not shaped like a pass, when the database does not answer", async () => {
		const result = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/identify-secrets/check": {
					status: 500,
					body: errorFixture("internal_error", "Something went wrong."),
				},
			}),
		);
		expect(result.code).toBe(EXIT.ok);
		const found = row(result.out);
		expect(found?.status).toBe("blind");
		expect(found?.message).toMatch(/^Could not see\./);
		expect(found?.data).toBeUndefined();
	});

	it("is blind for every answer of the wrong shape", async () => {
		const sound = {
			site_id: site.id,
			slug: "shop",
			current_opens: true,
			previous_opens: null,
		};
		const cases: [string, Answer][] = [
			["not json", { status: 200, raw: "<html>proxy</html>" }],
			["no sites", { status: 200, body: { sealed: 1 } }],
			["no count", { status: 200, body: { sites: [sound] } }],
			["a count that is text", keyCheck({ sealed: "1", sites: [sound] })],
			["a negative count", keyCheck({ sealed: -1, sites: [] })],
			["a count that is not whole", keyCheck({ sealed: 0.5, sites: [] })],
			[
				"an answer that is text",
				keyCheck({ sealed: 1, sites: [{ ...sound, current_opens: "true" }] }),
			],
			[
				"a previous answer that is missing",
				keyCheck({
					sealed: 1,
					sites: [{ site_id: site.id, slug: "shop", current_opens: true }],
				}),
			],
			[
				"a row with no slug",
				keyCheck({ sealed: 1, sites: [{ ...sound, slug: undefined }] }),
			],
			[
				"a count that does not match the rows",
				keyCheck({ sealed: 2, sites: [sound] }),
			],
			["a count with no rows", keyCheck({ sealed: 1, sites: [] })],
			["rows with a count of 0", keyCheck({ sealed: 0, sites: [sound] })],
		];
		for (const [label, answer] of cases) {
			const result = await cli(
				["doctor", "--json"],
				healthy({ "GET /v1/identify-secrets/check": answer }),
			);
			const found = row(result.out);
			expect(found?.status, label).toBe("blind");
			expect(found?.message, label).toMatch(/^Could not see\./);
			expect(result.code, label).toBe(EXIT.ok);
		}
	});

	it("escapes a slug the server sends, so a terminal never acts on it", async () => {
		const result = await cli(
			["doctor"],
			healthy({
				"GET /v1/identify-secrets/check": keyCheck({
					sealed: 1,
					sites: [
						{
							site_id: site.id,
							slug: "shop\u001b[2J",
							current_opens: false,
							previous_opens: null,
						},
					],
				}),
			}),
		);
		expect(result.out).not.toContain("\u001b");
	});

	it("is skipped when the server check could not see, and reads nothing", async () => {
		const result = await cli(
			["doctor", "--json"],
			healthy({ "GET /health": { status: 200, raw: "<html>proxy</html>" } }),
		);
		expect(statusOf(result.out, "encryption_key")).toBe("skip");
		expect(result.fake.requests.filter((r) => r.route === PATH)).toEqual([]);
	});
});

describe("check 8, the background jobs (#63)", () => {
	const jobsAnswer = (
		jobs: Parameters<typeof jobFixture>[0][],
		runs = true,
	): Answer => ({
		status: 200,
		body: jobsFixture({
			this_server_runs_jobs: runs,
			jobs: jobs.map((job) => jobFixture(job)),
		}),
	});

	it("passes when every job is ok, as one outcome for the install, and names each job and its last success", async () => {
		const result = await cli(["doctor", "--json"], healthy());
		const rows = json(result.out).filter((r) => r.id === "jobs");
		expect(rows).toHaveLength(1);
		expect(rows[0]?.site).toBeNull();
		expect(rows[0]?.status).toBe("pass");
		expect(rows[0]?.message).toContain("partitions_ahead");
		expect(rows[0]?.message).toContain("old_salts");
	});

	it("fails a job that never ran, and never passes it", async () => {
		const result = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/jobs": jobsAnswer([
					{ name: "partitions_ahead" },
					{ name: "purge", state: "never_ran", last_success_at: null },
				]),
			}),
		);
		expect(result.code).toBe(EXIT.failure);
		const row = json(result.out).find((r) => r.id === "jobs");
		expect(row?.status).toBe("fail");
		expect(row?.message).toContain("purge has never run");
		expect(row?.fix).toContain("METRICS_JOBS");
	});

	it("fails a failing job and names its error class, and fails an overdue one", async () => {
		const result = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/jobs": jobsAnswer([
					{
						name: "partitions_ahead",
						state: "failing",
						attempts: 3,
						last_error_class: "PartitionStrayRowsError",
						last_error_code: null,
					},
					{ name: "purge", state: "overdue", overdue: true },
				]),
			}),
		);
		expect(result.code).toBe(EXIT.failure);
		const row = json(result.out).find((r) => r.id === "jobs");
		expect(row?.status).toBe("fail");
		expect(row?.message).toContain(
			"partitions_ahead is failing, 3 attempts in a row, with PartitionStrayRowsError",
		);
		expect(row?.message).toContain("purge is overdue");
	});

	it("passes a server that runs no jobs beside a runner that ticked, and says when it was seen, never that another server runs them", async () => {
		const result = await cli(
			["doctor", "--json"],
			healthy({ "GET /v1/jobs": jobsAnswer([{}], false) }),
		);
		const row = json(result.out).find((r) => r.id === "jobs");
		expect(row?.status).toBe("pass");
		expect(row?.message).toContain("runs no jobs itself");
		expect(row?.message).toContain("2026-12-09T11:59:00.000Z");
		expect(row?.message).not.toContain("another server");
	});

	it("fails when no runner has ticked within the limit, though every job row still says ok, and never says another server runs them", async () => {
		for (const runs of [true, false]) {
			const result = await cli(
				["doctor", "--json"],
				healthy({
					"GET /v1/jobs": {
						status: 200,
						body: jobsFixture({
							this_server_runs_jobs: runs,
							runner: {
								state: "not_seen",
								last_seen_at: "2026-12-09T10:00:00.000Z",
								stale_after_seconds: 180,
							},
						}),
					},
				}),
			);
			expect(result.code).toBe(EXIT.failure);
			const row = json(result.out).find((r) => r.id === "jobs");
			expect(row?.status).toBe("fail");
			expect(row?.message).toContain(
				"No server has run jobs since 2026-12-09T10:00:00.000Z",
			);
			expect(row?.message).not.toContain("another server");
			expect(row?.fix).toContain("METRICS_JOBS");
		}
	});

	it("fails a fresh install before the first tick, and does not call it ok", async () => {
		const result = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/jobs": {
					status: 200,
					body: jobsFixture({
						runner: {
							state: "never_seen",
							last_seen_at: null,
							stale_after_seconds: 180,
						},
						jobs: [
							jobFixture({
								state: "never_ran",
								last_success_at: null,
								next_run_at: null,
							}),
						],
					}),
				},
			}),
		);
		const row = json(result.out).find((r) => r.id === "jobs");
		expect(row?.status).toBe("fail");
		expect(row?.message).toContain(
			"No server has run jobs on this database yet",
		);
	});

	it("is blind for a server that does not say whether a runner is alive", async () => {
		const { runner: _, ...old } = jobsFixture();
		const result = await cli(
			["doctor", "--json"],
			healthy({ "GET /v1/jobs": { status: 200, body: old } }),
		);
		const row = json(result.out).find((r) => r.id === "jobs");
		expect(row?.status).toBe("blind");
	});

	it("skips a server that declares no job", async () => {
		const result = await cli(
			["doctor", "--json"],
			healthy({ "GET /v1/jobs": jobsAnswer([]) }),
		);
		expect(statusOf(result.out, "jobs")).toBe("skip");
	});

	it("is blind, never a pass, when the route fails, and says which key to use when it is refused", async () => {
		const failed = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/jobs": {
					status: 500,
					body: errorFixture("internal_error", "Something went wrong."),
				},
			}),
		);
		expect(failed.code).toBe(EXIT.ok);
		expect(statusOf(failed.out, "jobs")).toBe("blind");
		const refused = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/jobs": {
					status: 403,
					body: errorFixture("forbidden", "Not allowed."),
				},
			}),
		);
		const row = json(refused.out).find((r) => r.id === "jobs");
		expect(row?.status).toBe("blind");
		expect(row?.fix).toContain("reaches every site");
	});
});

describe("check 9, a traffic rule that hides a site (#273)", () => {
	type Rule = ReturnType<typeof trafficRulesFixture>["rules"][number];
	type Body = ReturnType<typeof trafficRulesFixture>;
	const rule = (
		name: string,
		matcher: { address: string } | { marker: string } | { user_agent: string },
		count = 0,
	): Rule => ({ name, action: "internal", ...matcher, count, share: null });
	const row = (out: string) => json(out).find((r) => r.id === "traffic_rules");
	/** The body of one window, the two days unless `from` says otherwise. */
	const body = (overrides: Partial<Body> = {}): Body =>
		traffic(overrides).body as Body;
	/**
	 * The route by its window. The current UTC day alone (`from` is `to`)
	 * gets `today`, which is the two days' answer for that day when not given,
	 * and the two days get `two`.
	 */
	const windows = (two: Partial<Body>, today?: Partial<Body>) => {
		const both = body(two);
		const one = body({ ...two, ...today, from: both.to, to: both.to });
		return (request: Recorded): Answer => ({
			status: 200,
			body: request.query.get("from") === request.query.get("to") ? one : both,
		});
	};
	const run = (two: Partial<Body>, today?: Partial<Body>) =>
		cli(
			["doctor", "--json"],
			healthy({ "GET /v1/sites/{id}/traffic-rules": windows(two, today) }),
		);
	/** The same answer for both windows. */
	const answering = (answer: Answer | ((request: Recorded) => Answer)) =>
		cli(
			["doctor", "--json"],
			healthy({ "GET /v1/sites/{id}/traffic-rules": answer }),
		);

	afterEach(() => {
		vi.useRealTimers();
	});

	it("passes when no rule takes more than half and none is on a private range, and says what it read and what it cannot see", async () => {
		const result = await run({
			rules: [
				rule("office", { address: "203.0.113.0/24" }, 40),
				rule("e2e", { marker: "e2e-run" }, 20),
			],
			total: 60,
			stored_events: 240,
			trusts_proxies: false,
		});
		expect(result.code).toBe(EXIT.ok);
		const found = row(result.out);
		expect(found?.status).toBe("pass");
		expect(found?.site).toBe("shop");
		expect(found?.message).toContain("2 traffic rules");
		expect(found?.message).toContain("300 events");
		expect(found?.message).toContain("2026-12-08");
		expect(found?.message).toContain("2026-12-09");
		expect(found?.message).toContain("office");
		expect(found?.message).toContain("13.3%");
		expect(found?.message).toContain("20.0%");
		expect(found?.message).toContain("trusts no proxy");
		expect(found?.message).toContain("cannot see");
		expect(found?.fix).toBeNull();
	});

	it("reads the current UTC day alone and the two days, at a fixed time near midnight UTC", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-12-10T00:00:30.000Z"));
		const result = await run({});
		const reads = result.fake.requests.filter((r) =>
			r.route.endsWith("/traffic-rules"),
		);
		// Two reads of this check, and one of the two days by the marker
		// rules check of #289, because the site holds a marker rule.
		expect(reads.map((r) => r.path)).toEqual([
			`/v1/sites/${site.id}/traffic-rules`,
			`/v1/sites/${site.id}/traffic-rules`,
			`/v1/sites/${site.id}/traffic-rules`,
		]);
		expect(
			reads.map((r) => [r.query.get("from"), r.query.get("to")]).sort(),
		).toEqual([
			["2026-12-09", "2026-12-10"],
			["2026-12-09", "2026-12-10"],
			["2026-12-10", "2026-12-10"],
		]);
	});

	it("fails a rule on a private range while the server trusts no proxy, exits 1, says why and names the two ways out, with no traffic at all", async () => {
		for (const address of [
			"172.16.0.0/12",
			"10.0.0.0/8",
			"192.168.1.0/24",
			"127.0.0.1",
			"100.64.0.0/10",
			"fd00::/8",
			// Wider than Docker's bridges and holding them.
			"172.0.0.0/8",
		]) {
			const result = await run({
				rules: [
					rule("uptime", { user_agent: "molted-pinger" }),
					rule("office", { address }),
				],
				total: 0,
				stored_events: 0,
				total_share: null,
				days: [],
				trusts_proxies: false,
			});
			expect(result.code, address).toBe(EXIT.failure);
			const found = row(result.out);
			expect(found?.status, address).toBe("fail");
			expect(found?.message).toContain("office");
			expect(found?.message).not.toContain("uptime");
			expect(found?.message).toContain("trusts no proxy");
			expect(found?.message).toContain("every visit");
			expect(found?.fix).toContain("METRICS_TRUSTED_PROXIES");
			expect(found?.fix).toContain("narrow");
			// The range is the operator's own, and still never printed.
			expect(result.out, address).not.toContain(address);
		}
	});

	it("says in the fail that each server process answers for itself, so it can change between runs", async () => {
		const result = await run({
			rules: [rule("office", { address: "10.0.0.0/8" })],
			total: 0,
			stored_events: 0,
			trusts_proxies: false,
		});
		expect(row(result.out)?.message).toContain(
			"each server process answers for itself",
		);
	});

	it("names every rule on a private range, in the plural", async () => {
		const result = await run({
			rules: [
				rule("office", { address: "10.0.0.0/8" }),
				rule("vpn", { address: "fd12:3456::/32" }),
			],
			total: 0,
			stored_events: 0,
			trusts_proxies: false,
		});
		const found = row(result.out);
		expect(found?.status).toBe("fail");
		expect(found?.message).toContain("The rules office and vpn");
	});

	it("passes the same private range once the server trusts a proxy, and says so", async () => {
		const result = await run({
			rules: [rule("office", { address: "10.0.0.0/8" }, 6)],
			trusts_proxies: true,
		});
		expect(result.code).toBe(EXIT.ok);
		const found = row(result.out);
		expect(found?.status).toBe("pass");
		expect(found?.message).toContain("trusts a proxy");
	});

	describe("a private range that the traffic shows is not taking the site", () => {
		// 30 of 300 over the two days and 10 of 100 today: other addresses
		// reach the site, so the rule does not hold every request's address.
		const lan = {
			rules: [rule("office", { address: "10.1.0.0/16" }, 30)],
			total: 30,
			stored_events: 270,
			trusts_proxies: false,
		};
		const today = {
			rules: [rule("office", { address: "10.1.0.0/16" }, 10)],
			total: 10,
			stored_events: 90,
		};

		it("passes with enough events in both windows and the rule under half in each, and says why", async () => {
			const result = await run(lan, today);
			expect(result.code).toBe(EXIT.ok);
			const found = row(result.out);
			expect(found?.status).toBe("pass");
			expect(found?.message).toContain("office");
			expect(found?.message).toContain("trusts no proxy");
			expect(found?.message).toContain("other addresses");
			expect(result.out).not.toContain("10.1.0.0");
		});

		it("still fails with fewer than 50 events over the two days", async () => {
			const result = await run(
				{
					...lan,
					rules: [rule("office", { address: "10.1.0.0/16" }, 4)],
					total: 4,
					stored_events: 45,
				},
				{
					rules: [rule("office", { address: "10.1.0.0/16" }, 2)],
					total: 2,
					stored_events: 20,
				},
			);
			expect(row(result.out)?.status).toBe("fail");
		});

		it("still fails with fewer than 20 events today, which is no evidence of now", async () => {
			const result = await run(lan, {
				rules: [rule("office", { address: "10.1.0.0/16" }, 1)],
				total: 1,
				stored_events: 18,
			});
			expect(row(result.out)?.status).toBe("fail");
		});

		it("still fails when the rule took half or more in either window", async () => {
			const halfTwoDays = await run(
				{
					...lan,
					rules: [rule("office", { address: "10.1.0.0/16" }, 150)],
					total: 150,
					stored_events: 150,
				},
				today,
			);
			expect(row(halfTwoDays.out)?.status).toBe("fail");
			const halfToday = await run(lan, {
				rules: [rule("office", { address: "10.1.0.0/16" }, 50)],
				total: 50,
				stored_events: 50,
			});
			expect(row(halfToday.out)?.status).toBe("fail");
		});

		it("still fails when the stored events are reported requests and the rule took every browser event (review)", async () => {
			const result = await run(
				{
					rules: [rule("office", { address: "10.0.0.0/8" }, 600)],
					total: 600,
					stored_events: 900,
					stored_browser_events: 0,
					trusts_proxies: false,
				},
				{
					rules: [rule("office", { address: "10.0.0.0/8" }, 60)],
					total: 60,
					stored_events: 90,
					stored_browser_events: 0,
				},
			);
			expect(result.code).toBe(EXIT.failure);
			expect(row(result.out)?.status).toBe("fail");
		});

		it("still fails when an earlier rule took the rest and nothing was stored (review)", async () => {
			const result = await run({
				rules: [
					rule("uptime", { user_agent: "acme-browser" }, 60),
					rule("office", { address: "10.0.0.0/8" }, 40),
				],
				total: 100,
				stored_events: 0,
				trusts_proxies: false,
			});
			expect(result.code).toBe(EXIT.failure);
			expect(row(result.out)?.status).toBe("fail");
		});

		it("still fails a rule that took everything with nothing stored (control)", async () => {
			const result = await run({
				rules: [rule("office", { address: "10.0.0.0/8" }, 100)],
				total: 100,
				stored_events: 0,
				trusts_proxies: false,
			});
			expect(row(result.out)?.status).toBe("fail");
		});

		it("clears only while the rules in force together take less than half", async () => {
			const rules = (other: number) => [
				rule("uptime", { user_agent: "acme-browser" }, other),
				rule("office", { address: "10.0.0.0/8" }, 10),
			];
			const at = await run({
				rules: rules(40),
				total: 50,
				stored_events: 50,
				trusts_proxies: false,
			});
			expect(row(at.out)?.status).toBe("fail");
			const under = await run({
				rules: rules(39),
				total: 49,
				stored_events: 51,
				trusts_proxies: false,
			});
			expect(row(under.out)?.status).toBe("pass");
		});

		it("clears only while the rule took less than half of what came from a browser", async () => {
			const two = (browser: number) => ({
				rules: [rule("office", { address: "10.0.0.0/8" }, 30)],
				total: 30,
				stored_events: 270,
				stored_browser_events: browser,
				trusts_proxies: false,
			});
			expect(row((await run(two(30))).out)?.status).toBe("fail");
			expect(row((await run(two(31))).out)?.status).toBe("pass");
		});

		it("clears only with enough events from a browser in each window", async () => {
			const today = {
				rules: [rule("office", { address: "10.0.0.0/8" }, 1)],
				total: 1,
				stored_events: 99,
			};
			const two = (browser: number) => ({
				rules: [rule("office", { address: "10.0.0.0/8" }, 4)],
				total: 4,
				stored_events: 296,
				stored_browser_events: browser,
				trusts_proxies: false,
			});
			expect(
				row((await run(two(45), { ...today, stored_browser_events: 19 })).out)
					?.status,
			).toBe("fail");
			expect(
				row((await run(two(46), { ...today, stored_browser_events: 19 })).out)
					?.status,
			).toBe("pass");
			expect(
				row((await run(two(46), { ...today, stored_browser_events: 18 })).out)
					?.status,
			).toBe("fail");
		});

		it("still fails when other rules' counts are all that stands beside the rule, and the rule took every browser event (recheck)", async () => {
			const window = (n: number) => ({
				rules: [
					rule("uptime", { user_agent: "acme-pinger" }, 2_880 / n),
					rule("office", { address: "10.0.0.0/8" }, 600 / n),
				],
				total: 3_480 / n,
				stored_events: 4_000 / n,
				stored_browser_events: 0,
			});
			const result = await run(
				{ ...window(1), trusts_proxies: false },
				window(2),
			);
			expect(result.code).toBe(EXIT.failure);
			expect(row(result.out)?.status).toBe("fail");
		});

		it("still clears a site reached on a private network, the rule at 100 beside 900 stored browser events", async () => {
			const result = await run({
				rules: [rule("office", { address: "10.0.0.0/8" }, 100)],
				total: 100,
				stored_events: 900,
				stored_browser_events: 900,
				trusts_proxies: false,
			});
			expect(result.code).toBe(EXIT.ok);
			expect(row(result.out)?.status).toBe("pass");
		});

		it("clears only while the rule's count is under the stored browser events, whatever the other rules counted", async () => {
			const two = (count: number) => ({
				rules: [
					rule("uptime", { user_agent: "acme-pinger" }, 100),
					rule("office", { address: "10.0.0.0/8" }, count),
				],
				total: 100 + count,
				stored_events: 2_000,
				stored_browser_events: 450,
				trusts_proxies: false,
			});
			expect(row((await run(two(450))).out)?.status).toBe("fail");
			expect(row((await run(two(449))).out)?.status).toBe("pass");
		});

		it("reaches the minimum on the rule's own count and the stored browser events only, never on other rules' counts", async () => {
			const two = (browser: number) => ({
				rules: [
					rule("uptime", { user_agent: "acme-pinger" }, 100),
					rule("office", { address: "10.0.0.0/8" }, 4),
				],
				total: 104,
				stored_events: 2_000,
				stored_browser_events: browser,
				trusts_proxies: false,
			});
			expect(row((await run(two(45))).out)?.status).toBe("fail");
			expect(row((await run(two(46))).out)?.status).toBe("pass");
		});

		it("still fails when the traffic counter is short, because a short count reads low", async () => {
			const short = trafficRulesFixture().counter;
			const result = await run(
				{
					...lan,
					counter: short === null ? null : { ...short, complete: false },
				},
				today,
			);
			expect(row(result.out)?.status).toBe("fail");
		});
	});

	it("warns, never fails, for a rule that took more than half of the site's events, with its count, its share and the days, and exits 0", async () => {
		const result = await run({
			rules: [
				rule("uptime", { user_agent: "molted-pinger" }, 2),
				rule("everyone", { user_agent: "acme-browser" }, 82),
			],
			total: 84,
			stored_events: 79,
		});
		expect(result.code).toBe(EXIT.ok);
		const found = row(result.out);
		expect(found?.status).toBe("warn");
		expect(found?.message).toContain("everyone");
		expect(found?.message).not.toContain("uptime");
		expect(found?.message).toContain("50.3%");
		expect(found?.message).toContain("82 of 163");
		expect(found?.message).toContain("2026-12-08");
		expect(found?.message).toContain("gone for good");
		expect(found?.fix).toContain("folkstats traffic rules shop");
		expect(found?.data).toMatchObject({
			two_days: { judged: 163 },
			rules: [{ name: "uptime" }, { name: "everyone", share_two_days: 0.5031 }],
		});
		// The token is the operator's, and still never printed.
		expect(result.out).not.toContain("acme-browser");
	});

	it("warns for a rule added today that took most of today, though it is a small share of the two days, and says it was today", async () => {
		const result = await run(
			{
				rules: [rule("everyone", { user_agent: "acme-browser" }, 30)],
				total: 30,
				stored_events: 970,
			},
			{
				rules: [rule("everyone", { user_agent: "acme-browser" }, 30)],
				total: 30,
				stored_events: 2,
			},
		);
		expect(result.code).toBe(EXIT.ok);
		const found = row(result.out);
		expect(found?.status).toBe("warn");
		expect(found?.message).toContain("today (2026-12-09");
		expect(found?.message).toContain("30 of 32");
		expect(found?.message).not.toContain("from 2026-12-08 to 2026-12-09");
	});

	it("judges today from 20 events and not below", async () => {
		const two = {
			rules: [rule("everyone", { user_agent: "acme-browser" }, 11)],
			total: 11,
			stored_events: 989,
		};
		const at = await run(two, {
			rules: [rule("everyone", { user_agent: "acme-browser" }, 11)],
			total: 11,
			stored_events: 9,
		});
		expect(row(at.out)?.status).toBe("warn");
		const under = await run(two, {
			rules: [rule("everyone", { user_agent: "acme-browser" }, 11)],
			total: 11,
			stored_events: 8,
		});
		expect(row(under.out)?.status).toBe("pass");
	});

	it("compares counts, not a rounded share, so one event over half is over half", async () => {
		for (const [count, judged] of [
			[10_001, 20_001],
			[100_001, 200_000],
		] as const) {
			const result = await run({
				rules: [rule("everyone", { user_agent: "acme-browser" }, count)],
				total: count,
				stored_events: judged - count,
			});
			expect(row(result.out)?.status, `${count} of ${judged}`).toBe("warn");
		}
		const half = await run({
			rules: [rule("everyone", { user_agent: "acme-browser" }, 10_000)],
			total: 10_000,
			stored_events: 10_000,
		});
		expect(row(half.out)?.status).toBe("pass");
	});

	it("passes a rule at exactly half, because the threshold is more than half", async () => {
		const result = await run({
			rules: [rule("office", { address: "203.0.113.0/24" }, 50)],
			total: 50,
			stored_events: 50,
		});
		expect(row(result.out)?.status).toBe("pass");
	});

	it("warns for the rules in force together over half when no one rule is, and leaves the counts of retired names out of the judgement", async () => {
		const together = await run({
			rules: [
				rule("office", { address: "203.0.113.0/24" }, 30),
				rule("home", { address: "198.51.100.0/24" }, 30),
			],
			total: 60,
			stored_events: 40,
		});
		const found = row(together.out);
		expect(found?.status).toBe("warn");
		expect(found?.message).toContain("together");
		expect(found?.message).toContain("60.0%");
		expect(found?.message).toContain("60 of 100");
		const retired = await run({
			rules: [rule("office", { address: "203.0.113.0/24" }, 5)],
			retired: [{ rule: "everything", count: 90, share: 0.9 }],
			total: 95,
			stored_events: 5,
			total_share: 0.95,
		});
		expect(row(retired.out)?.status).toBe("pass");
	});

	it("fails, not warns, when a rule is on a private range and also took most of the site", async () => {
		const result = await run({
			rules: [rule("office", { address: "172.16.0.0/12" }, 90)],
			total: 90,
			stored_events: 10,
			trusts_proxies: false,
		});
		expect(result.code).toBe(EXIT.failure);
		const found = row(result.out);
		expect(found?.status).toBe("fail");
		expect(found?.message).toContain("90 of 100");
	});

	it("is skipped, not passed, with too few events in both windows to judge a share by, and says so", async () => {
		const result = await run({
			rules: [rule("everyone", { user_agent: "acme-browser" }, 15)],
			total: 15,
			stored_events: 4,
		});
		expect(result.code).toBe(EXIT.ok);
		const found = row(result.out);
		expect(found?.status).toBe("skip");
		expect(found?.message).toContain("19 events");
		expect(found?.message).toContain("fewer than the 50");
		expect(found?.message).toContain("fewer than the 20");
	});

	it("still fails a private range with too few events", async () => {
		const result = await run({
			rules: [rule("office", { address: "192.168.0.0/16" }, 3)],
			total: 3,
			stored_events: 0,
			trusts_proxies: false,
		});
		expect(row(result.out)?.status).toBe("fail");
	});

	it("is blind, not a pass, when nothing was found but the traffic counter is missing or short", async () => {
		const short = trafficRulesFixture().counter;
		for (const counter of [
			null,
			short === null ? null : { ...short, complete: false, lost: 4 },
		]) {
			const result = await run({ counter });
			expect(result.code).toBe(EXIT.ok);
			const found = row(result.out);
			expect(found?.status).toBe("blind");
			expect(found?.message).toMatch(/^Could not see\./);
			expect(found?.message).toContain("counter");
		}
	});

	it("still warns for a rule over half when the counter is short, and says the counts are short", async () => {
		const short = trafficRulesFixture().counter;
		const result = await run({
			rules: [rule("everyone", { user_agent: "acme-browser" }, 90)],
			total: 90,
			stored_events: 10,
			counter: short === null ? null : { ...short, complete: false },
		});
		const found = row(result.out);
		expect(found?.status).toBe("warn");
		expect(found?.message).toContain("short");
	});

	it("is skipped for a site with no traffic rules, and reads nothing for it", async () => {
		const plain = decided({ slug: "plain" });
		const result = await cli(
			["doctor", "--json"],
			healthy({ "GET /v1/sites": { status: 200, body: { sites: [plain] } } }),
		);
		const found = row(result.out);
		expect(found?.status).toBe("skip");
		expect(found?.message).toContain("no traffic rules");
		expect(
			result.fake.requests.filter((r) => r.route.endsWith("/traffic-rules")),
		).toHaveLength(0);
	});

	it("is skipped when the route answers no rules in force", async () => {
		const result = await run({ rules: [] });
		expect(row(result.out)?.status).toBe("skip");
	});

	it("is blind, and not shaped like a pass, when the rules or the counts cannot be read", async () => {
		const shaped = (overrides: Record<string, unknown>) => ({
			...(traffic().body as Record<string, unknown>),
			...overrides,
		});
		const cases: [string, Answer][] = [
			["403", { status: 403, body: errorFixture("forbidden", "No.") }],
			["404", { status: 404, body: errorFixture("not_found", "No.") }],
			[
				"500",
				{ status: 500, body: errorFixture("internal_error", "Something.") },
			],
			["not json", { status: 200, raw: "<html>proxy</html>" }],
			[
				"no trusts_proxies",
				{ status: 200, body: shaped({ trusts_proxies: undefined }) },
			],
			[
				"trusts_proxies a string",
				{ status: 200, body: shaped({ trusts_proxies: "yes" }) },
			],
			["no rules", { status: 200, body: shaped({ rules: undefined }) }],
			["no from", { status: 200, body: shaped({ from: undefined }) }],
			[
				"a count that is not a number",
				{
					status: 200,
					body: shaped({ rules: [{ ...MONITOR_RULE, count: "6", share: 0 }] }),
				},
			],
			[
				"a negative count",
				{
					status: 200,
					body: shaped({ rules: [{ ...MONITOR_RULE, count: -1, share: 0 }] }),
				},
			],
			[
				"no stored_events",
				{ status: 200, body: shaped({ stored_events: undefined }) },
			],
			["no counter", { status: 200, body: shaped({ counter: undefined }) }],
			[
				"a counter with no complete",
				{ status: 200, body: shaped({ counter: {} }) },
			],
			[
				"no stored_browser_events",
				{ status: 200, body: shaped({ stored_browser_events: undefined }) },
			],
		];
		for (const [name, answer] of cases) {
			const result = await answering(answer);
			expect(result.code, name).toBe(EXIT.ok);
			const found = row(result.out);
			expect(found?.status, name).toBe("blind");
			expect(found?.message, name).toMatch(/^Could not see\./);
		}
	});

	it("gives one site that throws a blind line of its own, and another site's fail still exits 1", async () => {
		const broken = {
			...decided({
				slug: "broken",
				id: "00000000-0000-4000-8000-0000000000c3",
			}),
			settings: null,
		};
		const result = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/sites": { status: 200, body: { sites: [broken, site] } },
				"GET /v1/sites/{id}/traffic-rules": windows({
					rules: [rule("office", { address: "10.0.0.0/8" })],
					total: 0,
					stored_events: 0,
					trusts_proxies: false,
				}),
			}),
		);
		expect(result.code).toBe(EXIT.failure);
		const rows = json(result.out).filter((r) => r.id === "traffic_rules");
		expect(rows.map((r) => [r.site, r.status])).toEqual([
			["broken", "blind"],
			["shop", "fail"],
		]);
		// The consent check runs each site the same way.
		const consent = json(result.out).filter((r) => r.id === "consent");
		expect(consent.map((r) => [r.site, r.status])).toEqual([
			["broken", "blind"],
			["shop", "pass"],
		]);
	});

	it("is blind when only the read of today fails", async () => {
		const both = body({});
		const result = await answering(
			(request: Recorded): Answer =>
				request.query.get("from") === request.query.get("to")
					? { status: 500, body: errorFixture("internal_error", "Something.") }
					: { status: 200, body: both },
		);
		expect(row(result.out)?.status).toBe("blind");
	});

	it("is blind when the site list cannot be read", async () => {
		const result = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/sites": {
					status: 500,
					body: errorFixture("internal_error", "Something went wrong."),
				},
			}),
		);
		expect(statusOf(result.out, "traffic_rules")).toBe("blind");
	});

	it("gives the counts of both windows in --json and never a rule's address, token or marker", async () => {
		const result = await run(
			{
				rules: [
					rule("office", { address: "10.0.0.0/8" }, 1),
					rule("e2e", { marker: "e2e-secret-run" }, 2),
				],
				total: 3,
				stored_events: 97,
				trusts_proxies: false,
			},
			{
				rules: [
					rule("office", { address: "10.0.0.0/8" }, 1),
					rule("e2e", { marker: "e2e-secret-run" }, 0),
				],
				total: 1,
				stored_events: 9,
			},
		);
		const found = row(result.out);
		expect(found?.data).toEqual({
			trusts_proxies: false,
			counter_complete: true,
			today: {
				from: "2026-12-09",
				to: "2026-12-09",
				total: 1,
				stored_events: 9,
				stored_browser_events: 9,
				judged: 10,
				share_in_force: 0.1,
			},
			two_days: {
				from: "2026-12-08",
				to: "2026-12-09",
				total: 3,
				stored_events: 97,
				stored_browser_events: 97,
				judged: 100,
				share_in_force: 0.03,
			},
			rules: [
				{
					name: "office",
					matches_on: "address",
					count_today: 1,
					count_two_days: 1,
					share_today: 0.1,
					share_two_days: 0.01,
					private_range: true,
				},
				{
					name: "e2e",
					matches_on: "marker",
					count_today: 0,
					count_two_days: 2,
					share_today: 0,
					share_two_days: 0.02,
				},
			],
		});
		expect(result.out).not.toContain("10.0.0.0");
		expect(result.out).not.toContain("e2e-secret-run");
	});

	it("escapes a rule name the server sends, so a terminal never acts on it", async () => {
		const result = await cli(
			["doctor"],
			healthy({
				"GET /v1/sites/{id}/traffic-rules": windows({
					rules: [
						rule(HOSTILE_TERMINAL.clear_screen, { address: "10.0.0.0/8" }),
					],
					total: 0,
					stored_events: 0,
					trusts_proxies: false,
				}),
			}),
		);
		expect(result.out).toMatch(/FAIL\s+traffic_rules/);
		expect(result.out).not.toContain("\u001b");
	});

	it("reads every site of the list, and only the one named by --site", async () => {
		const other = decided({
			slug: "blog",
			id: "00000000-0000-4000-8000-0000000000b2",
		});
		other.settings.traffic_rules = [MONITOR_RULE];
		const routes = healthy({
			"GET /v1/sites": { status: 200, body: { sites: [site, other] } },
		});
		const all = await cli(["doctor", "--json"], routes);
		expect(
			json(all.out)
				.filter((r) => r.id === "traffic_rules")
				.map((r) => r.site),
		).toEqual(["shop", "blog"]);
		const one = await cli(["doctor", "--json", "--site", "blog"], routes);
		expect(
			json(one.out)
				.filter((r) => r.id === "traffic_rules")
				.map((r) => r.site),
		).toEqual(["blog"]);
	});
});

describe("check 10, ids questions refused by the operator's own setup (#268)", () => {
	const row = (out: string) => json(out).find((r) => r.id === "ids");
	const drops = (
		rows: Drops["days"],
		counter: Drops["counter"] = dropsFixture().counter,
	): Answer => ({
		status: 200,
		body: dropsFixture({
			site_id: site.id,
			from: "2026-12-08",
			to: "2026-12-09",
			total: rows.reduce((n, r) => n + r.count, 0),
			reasons: [],
			days: rows,
			counter,
		}),
	});
	const run = (answer: Answer) =>
		cli(["doctor", "--json"], healthy({ "GET /v1/sites/{id}/drops": answer }));

	afterEach(() => {
		vi.useRealTimers();
	});

	it("warns at 5 refusals in two days, exits 0, and says what a refused question costs and what the check cannot see", async () => {
		const result = await run(
			drops([
				{ day: "2026-12-08", reason: "ids_setup_refused", count: 2 },
				{ day: "2026-12-09", reason: "ids_setup_refused", count: 3 },
			]),
		);
		expect(result.code).toBe(EXIT.ok);
		const found = row(result.out);
		expect(found?.status).toBe("warn");
		expect(found?.site).toBe("shop");
		expect(found?.message).toContain("5 ids questions");
		expect(found?.message).toContain("2026-12-08");
		expect(found?.message).toContain("2026-12-09");
		expect(found?.message).toContain("ids_setup_refused");
		expect(found?.message).not.toContain("other origins");
		expect(found?.message).toContain(
			"cannot be attributed through the session",
		);
		expect(found?.message).toContain("cannot say what share");
		// The proxy settings first, then the name, and only what the server
		// itself does. The settings of nginx and Caddy, which are outside
		// facts with a date, stay in the README (review).
		const fix = found?.fix ?? "";
		expect(fix).toContain("METRICS_TRUSTED_PROXIES");
		expect(fix).toContain("X-Forwarded-Host");
		expect(fix.indexOf("METRICS_TRUSTED_PROXIES")).toBeLessThan(
			fix.indexOf("403"),
		);
		expect(fix).toContain("a name it takes");
		expect(fix).toContain('"What ids() needs of the proxy"');
		expect(fix).toContain("packages/web/README.md");
		expect(fix).not.toContain("$proxy_host");
		expect(fix).not.toContain("METRICS_PUBLIC_URL");
		expect(found?.fix).toContain("folkstats sites drops shop");
		expect(found?.data).toEqual({
			from: "2026-12-08",
			to: "2026-12-09",
			ids_setup_refused: 5,
			ids_origin_refused: 0,
			counter_complete: true,
		});
	});

	it("passes at 4 refusals and says the count and what it cannot see", async () => {
		const result = await run(
			drops([{ day: "2026-12-09", reason: "ids_setup_refused", count: 4 }]),
		);
		const found = row(result.out);
		expect(found?.status).toBe("pass");
		expect(found?.message).toContain("4 ids questions");
		expect(found?.message).toContain("fewer than the 5");
	});

	it("passes with no refusal and says it cannot tell a site whose ids work from one that asks none, nor see the uncounted nulls", async () => {
		const result = await run(drops([]));
		const found = row(result.out);
		expect(found?.status).toBe("pass");
		expect(found?.message).toContain("no ids question");
		expect(found?.message).toContain("asks none");
		expect(found?.message).toContain("consent");
		expect(found?.message).toContain("Global Privacy Control");
		expect(found?.message).toContain("traffic rule");
		expect(found?.fix).toBeNull();
	});

	it("never warns for questions from other origins, five or fifty, and says how many there were without judging them", async () => {
		for (const count of [5, 50]) {
			const result = await run(
				drops([{ day: "2026-12-09", reason: "ids_origin_refused", count }]),
			);
			expect(result.code).toBe(EXIT.ok);
			const found = row(result.out);
			expect(found?.status, String(count)).toBe("pass");
			expect(found?.message).toContain(`${count} ids questions`);
			// True for good, also of rows written before the split (review):
			// what the reason counted, never where each question came from.
			expect(found?.message).toContain(
				`${count} ids questions were counted as other origins`,
			);
			expect(found?.message).not.toContain("came from other origins");
			expect(found?.data).toMatchObject({
				ids_setup_refused: 0,
				ids_origin_refused: count,
			});
		}
	});

	it("counts ids_setup_refused only toward the warning, never another reason", async () => {
		const result = await run(
			drops([
				{ day: "2026-12-09", reason: "ids_address_rate", count: 40 },
				{ day: "2026-12-09", reason: "ids_site_rate", count: 40 },
				{ day: "2026-12-09", reason: "hostname_not_allowed", count: 40 },
				{ day: "2026-12-09", reason: "ids_origin_refused", count: 40 },
				{ day: "2026-12-09", reason: "ids_setup_refused", count: 1 },
			]),
		);
		expect(row(result.out)?.status).toBe("pass");
	});

	it("reads the current UTC day and the one before, at a fixed time near midnight UTC", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-12-10T00:00:30.000Z"));
		const result = await run(drops([]));
		const reads = result.fake.requests.filter((r) =>
			r.route.endsWith("/drops"),
		);
		expect(reads.length).toBeGreaterThan(0);
		for (const read of reads) {
			expect(read.query.get("from")).toBe("2026-12-09");
			expect(read.query.get("to")).toBe("2026-12-10");
		}
	});

	it("is blind, not a pass, when nothing is over the threshold but the drop counter is missing or short", async () => {
		const short = dropsFixture().counter;
		for (const counter of [
			null,
			short === null ? null : { ...short, complete: false, lost: 3 },
		]) {
			const result = await run(
				drops(
					[{ day: "2026-12-09", reason: "ids_setup_refused", count: 1 }],
					counter,
				),
			);
			expect(result.code).toBe(EXIT.ok);
			const found = row(result.out);
			expect(found?.status).toBe("blind");
			expect(found?.message).toMatch(/^Could not see\./);
		}
	});

	it("still warns over the threshold when the counter is short, and says the count is short", async () => {
		const short = dropsFixture().counter;
		const result = await run(
			drops(
				[{ day: "2026-12-09", reason: "ids_setup_refused", count: 7 }],
				short === null ? null : { ...short, complete: false },
			),
		);
		const found = row(result.out);
		expect(found?.status).toBe("warn");
		expect(found?.message).toContain("short");
	});

	it("is blind, and not shaped like a pass, when the drops cannot be read", async () => {
		const shaped = (overrides: Record<string, unknown>) => ({
			...(drops([]).body as Record<string, unknown>),
			...overrides,
		});
		const cases: [string, Answer][] = [
			["403", { status: 403, body: errorFixture("forbidden", "No.") }],
			["404", { status: 404, body: errorFixture("not_found", "No.") }],
			[
				"500",
				{ status: 500, body: errorFixture("internal_error", "Something.") },
			],
			["not json", { status: 200, raw: "<html>proxy</html>" }],
			["no days", { status: 200, body: shaped({ days: undefined }) }],
			["no counter", { status: 200, body: shaped({ counter: undefined }) }],
			["no from", { status: 200, body: shaped({ from: undefined }) }],
			[
				"a count that is not a number",
				{
					status: 200,
					body: shaped({
						days: [
							{ day: "2026-12-09", reason: "ids_setup_refused", count: "9" },
						],
					}),
				},
			],
		];
		for (const [name, answer] of cases) {
			const result = await run(answer);
			expect(result.code, name).toBe(EXIT.ok);
			const found = row(result.out);
			expect(found?.status, name).toBe("blind");
			expect(found?.message, name).toMatch(/^Could not see\./);
		}
	});

	it("gives one site whose read fails a blind line of its own, and still warns for another", async () => {
		const broken = {
			...decided({
				slug: "broken",
				id: "00000000-0000-4000-8000-0000000000c3",
			}),
			settings: null,
		};
		const result = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/sites": { status: 200, body: { sites: [broken, site] } },
				"GET /v1/sites/{id}/drops": (request: Recorded): Answer =>
					request.path.includes(broken.id)
						? { status: 200, raw: "<html>proxy</html>" }
						: drops([
								{ day: "2026-12-09", reason: "ids_setup_refused", count: 9 },
							]),
			}),
		);
		const rows = json(result.out).filter((r) => r.id === "ids");
		expect(rows.map((r) => [r.site, r.status])).toEqual([
			["broken", "blind"],
			["shop", "warn"],
		]);
	});
});

describe("check 11, a marked page view lost to a page request reported without the marker (#289)", () => {
	const row = (out: string) => json(out).find((r) => r.id === "marker_rules");
	const drops = (
		rows: Drops["days"],
		counter: Drops["counter"] = dropsFixture().counter,
	): Answer => ({
		status: 200,
		body: dropsFixture({
			site_id: site.id,
			from: "2026-12-08",
			to: "2026-12-09",
			total: rows.reduce((n, r) => n + r.count, 0),
			reasons: [],
			days: rows,
			counter,
		}),
	});
	const lostRow = (count: number, day = "2026-12-09") => ({
		day,
		reason: "duplicate_marked_page_view" as const,
		count,
	});
	/**
	 * The live route and the event endpoint, as the round trip of `roundTrip`
	 * has them, with the live answer made by `shape` from the test time.
	 */
	const liveRoutes = (shape: (testAt: string | null) => unknown): Routes => {
		let posted = false;
		return {
			"POST /api/event": () => {
				posted = true;
				return { status: 202 } satisfies Answer;
			},
			"GET /v1/sites/{id}/query/live": (): Answer => ({
				status: 200,
				body: shape(posted ? "2026-12-09T12:00:01.000Z" : null),
			}),
		};
	};
	/** The live answer with this time of the server's last report. */
	const live = (lastReport: string | null): Routes =>
		liveRoutes((testAt) => liveAnswer(testAt, lastReport));
	const run = (routes: Routes) => cli(["doctor", "--json"], healthy(routes));

	afterEach(() => {
		vi.useRealTimers();
	});

	it("warns at one marked page view lost in two days, exits 0, and says what it means and who else can make it", async () => {
		const result = await run({
			"GET /v1/sites/{id}/drops": drops([lostRow(1, "2026-12-08")]),
		});
		expect(result.code).toBe(EXIT.ok);
		const found = row(result.out);
		expect(found?.status).toBe("warn");
		expect(found?.site).toBe("shop");
		expect(found?.message).toContain("1 page view that carried the marker");
		expect(found?.message).toContain("2026-12-08");
		expect(found?.message).toContain("duplicate_marked_page_view");
		expect(found?.message).toContain("stored as a visit");
		expect(found?.message).toContain("marker rule e2e");
		expect(found?.message).toContain("sent by hand");
		// The rule's own count beside the loss, so the operator can weigh a
		// count a stranger could have made (review of #289).
		expect(found?.message).toContain(
			"In the same days the marker rule e2e counted 4 events, beside the 1 lost.",
		);
		expect(found?.message).not.toContain("e2e-run");
		expect(found?.message).not.toContain("short");
		// Only what the server itself takes, never a framework or a proxy.
		const fix = found?.fix ?? "";
		expect(fix).toContain("marker field of POST /v1/page-requests");
		expect(fix).toContain("pageRequest");
		expect(fix).toContain("--marker of folkstats page-requests send");
		expect(fix).toContain("data-marker");
		expect(fix).toContain("folkstats sites drops shop");
		expect(found?.data).toEqual({
			from: "2026-12-08",
			to: "2026-12-09",
			marker_rules: [{ name: "e2e", count: 4 }],
			duplicate_marked_page_view: 1,
			duplicate_drops: 1,
			last_page_request_at: LAST_REPORT,
			drop_counter_complete: true,
			traffic_counter_complete: true,
		});
	});

	it("warns with many over both days and names both days", async () => {
		const result = await run({
			"GET /v1/sites/{id}/drops": drops([
				lostRow(3, "2026-12-08"),
				lostRow(9, "2026-12-09"),
			]),
		});
		const found = row(result.out);
		expect(found?.status).toBe("warn");
		expect(found?.message).toContain("12 page views that carried the marker");
		expect(found?.message).toContain("2026-12-08 and 2026-12-09");
	});

	it("still warns when the site's own traffic counted nothing and no report is recent, because the count is the evidence", async () => {
		const result = await run({
			"GET /v1/sites/{id}/drops": drops([lostRow(2)]),
			...live(null),
			"GET /v1/sites/{id}/traffic-rules": traffic({
				rules: [
					{ ...MONITOR_RULE, count: 6, share: 0.02 },
					{ ...MARKER_RULE, count: 0, share: 0 },
				],
			}),
		});
		expect(row(result.out)?.status).toBe("warn");
	});

	it("passes with none lost, the marker rules counting and reports arriving, and says what it cannot see", async () => {
		const result = await run({});
		const found = row(result.out);
		expect(found?.status).toBe("pass");
		expect(found?.message).toContain("marker rule e2e counted 4 events");
		expect(found?.message).toContain("2026-12-08");
		expect(found?.message).toContain("two processes");
		expect(found?.fix).toBeNull();
	});

	it("counts duplicate_marked_page_view only, never another duplicate", async () => {
		const result = await run({
			"GET /v1/sites/{id}/drops": drops([
				{ day: "2026-12-09", reason: "duplicate_page_view", count: 400 },
				{ day: "2026-12-09", reason: "consent_missing", count: 40 },
			]),
		});
		expect(row(result.out)?.status).toBe("pass");
	});

	it("is skip, never a pass, when the marker rules counted nothing, because no marked traffic arrived to be lost", async () => {
		const result = await run({
			"GET /v1/sites/{id}/traffic-rules": traffic({
				rules: [
					{ ...MONITOR_RULE, count: 6, share: 0.02 },
					{ ...MARKER_RULE, count: 0, share: 0 },
				],
			}),
		});
		expect(result.code).toBe(EXIT.ok);
		const found = row(result.out);
		expect(found?.status).toBe("skip");
		expect(found?.message).toContain("nothing to judge");
		expect(found?.message).toContain("Load a marked page");
	});

	it("is skip when the site's server reported no page request in the two days, never noted or before them", async () => {
		for (const last of [null, "2026-12-07T23:59:59.000Z"]) {
			const result = await run({
				...live(last),
			});
			const found = row(result.out);
			expect(found?.status, String(last)).toBe("skip");
			// What raises the time, and what does not, said as it is (review).
			expect(found?.message).toContain(
				"that was stored, or dropped as the duplicate of a page the script stored",
			);
			expect(found?.message).toContain(
				"A report that a traffic rule matched is not noted",
			);
			expect(found?.message).not.toContain("reported no page request");
		}
		// A report at the first moment of the window counts.
		const result = await run({
			...live("2026-12-08T00:00:00.000Z"),
		});
		expect(row(result.out)?.status).toBe("pass");
	});

	it("is skip with no read when the site has no marker rule", async () => {
		const plain = {
			...site,
			settings: { ...site.settings, traffic_rules: [MONITOR_RULE] },
		};
		const result = await run({
			"GET /v1/sites": { status: 200, body: { sites: [plain] } },
		});
		const found = row(result.out);
		expect(found?.status).toBe("skip");
		expect(found?.message).toContain("no marker rule");
	});

	it("is skip when the rules in force hold no marker rule, though the site list held one", async () => {
		const result = await run({
			"GET /v1/sites/{id}/traffic-rules": traffic({
				rules: [{ ...MONITOR_RULE, count: 6, share: 0.02 }],
			}),
		});
		const found = row(result.out);
		expect(found?.status).toBe("skip");
		expect(found?.message).toContain("no marker rule");
	});

	it("reads the current UTC day and the one before, at a fixed time near midnight UTC", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-12-10T00:00:30.000Z"));
		const result = await run({});
		const reads = result.fake.requests.filter(
			(r) => r.route.endsWith("/drops") || r.route.endsWith("/traffic-rules"),
		);
		const twoDays = reads.filter(
			(r) => r.query.get("from") !== r.query.get("to"),
		);
		expect(twoDays.length).toBeGreaterThan(0);
		for (const read of twoDays) {
			expect(read.query.get("from")).toBe("2026-12-09");
			expect(read.query.get("to")).toBe("2026-12-10");
		}
	});

	it("is skip, not blind, when no page request was reported, whatever the drop counter says (review)", async () => {
		const short = dropsFixture().counter;
		const result = await run({
			...live(null),
			"GET /v1/sites/{id}/drops": drops(
				[],
				short === null ? null : { ...short, complete: false },
			),
		});
		expect(row(result.out)?.status).toBe("skip");
	});

	it("is blind, not a pass, when replacements could have paired without any duplicate drops", async () => {
		const result = await run({
			"GET /v1/sites/{id}/drops": drops([
				{ day: "2026-12-09", reason: "hostname_not_allowed", count: 9 },
			]),
		});
		expect(result.code).toBe(EXIT.ok);
		const found = row(result.out);
		expect(found?.status).toBe("blind");
		expect(found?.message).toMatch(/^Could not see\./);
		expect(found?.message).toContain(
			"The server counted no duplicate page views",
		);
		expect(found?.message).toContain("2026-12-08");
		expect(found?.message).toContain("replaces a stored report without a drop");
		expect(found?.fix).toContain(
			"the address and the user agent of the browser's own request",
		);
	});

	it("passes on one ordinary duplicate drop as evidence that pairing ran", async () => {
		const result = await run({
			"GET /v1/sites/{id}/drops": drops([
				{ day: "2026-12-08", reason: "duplicate_page_view", count: 1 },
			]),
		});
		expect(row(result.out)?.status).toBe("pass");
		expect(row(result.out)?.message).toContain("1 duplicate page view");
	});

	it("is blind, not a pass, when none is lost but the drop counter is missing or short", async () => {
		const short = dropsFixture().counter;
		for (const counter of [
			null,
			short === null ? null : { ...short, complete: false, lost: 3 },
		]) {
			const result = await run({
				"GET /v1/sites/{id}/drops": drops([], counter),
			});
			expect(result.code).toBe(EXIT.ok);
			const found = row(result.out);
			expect(found?.status).toBe("blind");
			expect(found?.message).toMatch(/^Could not see\./);
		}
	});

	it("still warns when the drop counter is short, and says the count is short", async () => {
		const short = dropsFixture().counter;
		const result = await run({
			"GET /v1/sites/{id}/drops": drops(
				[lostRow(2)],
				short === null ? null : { ...short, complete: false },
			),
		});
		const found = row(result.out);
		expect(found?.status).toBe("warn");
		expect(found?.message).toContain("short");
		expect(found?.message).toContain("there may have been more");
	});

	it("is blind, not skip, when the marker rules counted nothing and the traffic counter is short", async () => {
		const result = await run({
			"GET /v1/sites/{id}/traffic-rules": traffic({
				rules: [
					{ ...MONITOR_RULE, count: 6, share: 0.02 },
					{ ...MARKER_RULE, count: 0, share: 0 },
				],
				counter: null,
			}),
		});
		const found = row(result.out);
		expect(found?.status).toBe("blind");
		expect(found?.message).toMatch(/^Could not see\./);
	});

	it("is blind, and not shaped like a pass, when a read fails or has the wrong shape", async () => {
		const noRequest = (testAt: string | null) => {
			const body = liveAnswer(testAt);
			return {
				...body,
				freshness: {
					...body.freshness,
					kinds: { browser: { state: "never", last_event_at: null } },
				},
			};
		};
		const cases: [string, Routes][] = [
			[
				"drops 403",
				{
					"GET /v1/sites/{id}/drops": {
						status: 403,
						body: errorFixture("forbidden", "No."),
					},
				},
			],
			[
				"traffic rules 500",
				{
					"GET /v1/sites/{id}/traffic-rules": {
						status: 500,
						body: errorFixture("internal_error", "Something."),
					},
				},
			],
			[
				"live 404",
				{
					"GET /v1/sites/{id}/query/live": {
						status: 404,
						body: errorFixture("not_found", "No."),
					},
				},
			],
			[
				"drops not json",
				{ "GET /v1/sites/{id}/drops": { status: 200, raw: "<html>x</html>" } },
			],
			[
				"drops with no counter",
				{
					"GET /v1/sites/{id}/drops": {
						status: 200,
						body: { ...(drops([]).body as object), counter: undefined },
					},
				},
			],
			[
				"traffic rules with no from",
				{
					"GET /v1/sites/{id}/traffic-rules": {
						status: 200,
						body: { ...(traffic().body as object), from: undefined },
					},
				},
			],
			["live with no request kind", liveRoutes(noRequest)],
			[
				"live with a time that is not one",
				liveRoutes((testAt) => liveAnswer(testAt, "yesterday")),
			],
		];
		for (const [name, routes] of cases) {
			const result = await run(routes);
			expect(result.code, name).toBe(EXIT.ok);
			const found = row(result.out);
			expect(found?.status, name).toBe("blind");
			expect(found?.message, name).toMatch(/^Could not see\./);
		}
	});

	it("gives one site whose work throws a blind line of its own, and still warns for another", async () => {
		// Its settings cannot be read, so the work for it throws before any
		// read, and only that site is blind.
		const broken = {
			...site,
			slug: "broken",
			id: "00000000-0000-4000-8000-0000000000c4",
			settings: null,
		};
		const result = await run({
			"GET /v1/sites": { status: 200, body: { sites: [broken, site] } },
			"GET /v1/sites/{id}/drops": (request: Recorded): Answer =>
				request.path.includes(broken.id)
					? { status: 200, raw: "<html>proxy</html>" }
					: drops([lostRow(3)]),
		});
		const rows = json(result.out).filter((r) => r.id === "marker_rules");
		expect(rows.map((r) => [r.site, r.status])).toEqual([
			["broken", "blind"],
			["shop", "warn"],
		]);
	});
});

describe("blind is never a pass", () => {
	it("reads differently from pass in words and in JSON, and the summary says what blind means", async () => {
		const result = await cli(
			["doctor"],
			healthy({
				"GET /v1/migrations": {
					status: 500,
					body: errorFixture("internal_error", "Something went wrong."),
				},
			}),
		);
		const line = (id: string) =>
			result.out.split("\n").find((l) => new RegExp(`\\s${id}\\s`).test(l));
		expect(line("migrations")).toMatch(/^BLIND/);
		expect(line("server")).toMatch(/^pass/);
		expect(line("migrations")).not.toMatch(/pass/);
		expect(line("migrations")).toMatch(/could not see/i);
		expect(result.out).toContain("2 blind");
		expect(result.out).toMatch(/blind check says nothing/i);
		const asJson = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/migrations": {
					status: 500,
					body: errorFixture("internal_error", "Something went wrong."),
				},
			}),
		);
		expect(statusOf(asJson.out, "migrations")).toBe("blind");
		expect(statusOf(asJson.out, "server")).toBe("pass");
	});

	it("turns a check that throws into blind and never into a pass", async () => {
		const result = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/migrations": { status: 200, raw: "not json at all" },
			}),
		);
		expect(result.code).toBe(EXIT.ok);
		expect(statusOf(result.out, "migrations")).toBe("blind");
	});
});

describe("doctor's usage", () => {
	it("exits 2 with no key, as every command that needs one does", async () => {
		const result = await cli(["doctor"], healthy(), {
			env: { METRICS_API_KEY: "" },
		});
		expect(result.code).toBe(EXIT.usage);
	});

	it("takes no argument", async () => {
		const result = await cli(["doctor", "extra"], healthy());
		expect(result.code).toBe(EXIT.usage);
	});
});

describe("shared Stripe accounts (#272)", () => {
	function connected(
		slug: string,
		filter: "tag" | string[] = [],
		mode: "test" | "live" = "test",
	) {
		const row = decided({ slug });
		row.settings.stripe.require_site_tag = filter === "tag";
		row.settings.stripe.products = filter === "tag" ? [] : filter;
		const connection = stripeConnectionFixture({ site_id: row.id });
		const endpoint = {
			id: `we_${slug}`,
			metadata: { molted_metrics_site: row.id },
			url: connection.webhook_url,
			livemode: mode === "live",
			status: "enabled",
			enabled_events: connection.event_types,
			api_version: connection.api_version,
		};
		connection.modes[mode] = stripeModeFixture({
			secret_held: true,
			secret_opens: true,
			events_current: true,
			endpoint_id: endpoint.id,
			last_verified_at: NOW,
			event_types: connection.event_types,
		});
		return { row, connection, endpoint };
	}
	type Linked = ReturnType<typeof connected>;
	async function check(
		links: Linked[],
		options: {
			listed?: Linked[];
			noKey?: boolean;
			refused?: boolean;
			unread?: string;
			one?: string;
			more?: boolean;
		} = {},
	) {
		const listed = options.listed ?? links;
		const testKey = [
			"rk",
			"test",
			fakeApiKey().replace(/[^a-z0-9]/gi, ""),
		].join("_");
		const liveKey = [
			"rk",
			"live",
			fakeApiKey().replace(/[^a-z0-9]/gi, ""),
		].join("_");
		const stripe = await startFakeApi({
			"GET /v1/webhook_endpoints": (req) =>
				options.refused
					? { status: 403, body: {} }
					: {
							status: 200,
							body: {
								data: listed
									.map((l) => l.endpoint)
									.filter(
										(e) =>
											e.livemode ===
											(req.headers.authorization === `Bearer ${liveKey}`),
									),
								has_more: options.more ?? false,
							},
						},
			"GET /v1/webhook_endpoints/{id}": (req) => ({
				status: 200,
				body:
					listed.find((l) => req.path.endsWith(l.endpoint.id))?.endpoint ?? {},
			}),
		});
		try {
			const result = await cli(
				["doctor", "--json", ...(options.one ? ["--site", options.one] : [])],
				healthy({
					"GET /v1/sites": {
						status: 200,
						body: { sites: links.map((l) => l.row) },
					},
					"GET /v1/sites/{id}/stripe": (req) => {
						const l = links.find((l) => req.path.includes(l.row.id));
						return !l || l.row.slug === options.unread
							? { status: 403, body: {} }
							: { status: 200, body: l.connection };
					},
				}),
				{
					stripe: stripe.url,
					env: options.noKey
						? {}
						: {
								METRICS_STRIPE_TEST_KEY: testKey,
								METRICS_STRIPE_LIVE_KEY: liveKey,
							},
				},
			);
			const lines = json(result.out).filter((r) => r.id === "stripe_shared");
			return {
				lines,
				code: result.code,
				out: result.out,
				output: result.out + result.err,
				statuses: lines.map((l) => l.status),
				reads: result.fake.requests.filter((r) => r.path.endsWith("/stripe"))
					.length,
			};
		} finally {
			await stripe.close();
			await api?.close();
			api = undefined;
		}
	}
	it("fails for two default sites on the same account", async () => {
		const found = await check([connected("orchard"), connected("market")]);
		expect(found.statuses).toEqual(["fail"]);
		expect(found.code).toBe(EXIT.failure);
		expect(found.lines[0]?.message).toMatch(/orchard/);
		expect(found.lines[0]?.message).toMatch(/market/);
		expect(found.lines[0]?.message).toMatch(/require_site_tag/);
		expect(found.reads).toBe(2);
	});
	it("passes one site or one tag and checks the current settings on every run", async () => {
		const a = connected("orchard");
		const b = connected("market", "tag");
		expect((await check([a])).statuses).toEqual(["pass"]);
		expect((await check([a, b])).statuses).toEqual(["pass"]);
		b.row.settings.stripe.require_site_tag = false;
		expect((await check([a, b])).statuses).toEqual(["fail"]);
	});
	it("fails the endpoint check when metadata assigns the held endpoint elsewhere", async () => {
		const a = connected("orchard");
		a.endpoint.metadata.molted_metrics_site = "private_other";
		const r = await check([a]);
		const stripe = json(r.out).filter((l) => l.id === "stripe");
		expect(stripe.map((l) => l.status)).toEqual(["fail"]);
		expect(stripe[0]?.message).toContain("metadata");
		expect(r.output).not.toContain("private_other");
	});
	it("keeps test and live accounts apart", async () => {
		const a = connected("orchard");
		const b = connected("market", [], "live");
		const r = await check([a, b]);
		expect(r.statuses).toEqual(["pass", "pass"]);
		expect(r.lines.map((l) => l.data)).toMatchObject([
			{ mode: "test" },
			{ mode: "live" },
		]);
	});
	it("finds untagged invoice overlap with a default or an equal filter", async () => {
		const a = connected("orchard", ["prod_a", "price_ab"]);
		for (const filter of [[], ["prod_a"], ["price_ab"]]) {
			const r = await check([a, connected("market", filter)]);
			expect(r.statuses).toEqual(["fail"]);
			expect(r.lines[0]?.message).toContain("invoice");
			expect(r.output).not.toContain("price_ab");
		}
		const r = await check([a, connected("market", ["prod_b"])]);
		expect(r.statuses).toEqual(["pass"]);
		expect(r.lines[0]?.message).toContain("multiple");
		expect((await check([a, connected("market", "tag")])).statuses).toEqual([
			"pass",
		]);
	});
	it("does not claim a complete view without a usable key and a full list", async () => {
		const a = connected("orchard");
		for (const options of [
			{ noKey: true },
			{ refused: true },
			{ listed: [] },
			{ more: true },
			{ unread: "orchard" },
		]) {
			expect((await check([a], options)).statuses).toEqual(["blind"]);
		}
	});
	it.each([
		"wrong id",
		"wrong site",
		"no site",
		"wrong URL",
		"missing held id",
		"wrong connection",
	])("requires ownership (%s)", async (why) => {
		const a = connected("orchard");
		if (why === "wrong id") a.endpoint.id = "we_other";
		if (why === "wrong site")
			a.endpoint.metadata.molted_metrics_site = "private_other";
		if (why === "no site") a.endpoint.metadata.molted_metrics_site = "";
		if (why === "wrong URL") a.endpoint.url = "https://other.example.com";
		if (why === "missing held id") a.connection.modes.test.endpoint_id = null;
		if (why === "wrong connection") a.connection.site_id = "private_other";
		const r = await check([a]);
		expect(r.statuses).toEqual(["blind"]);
		expect(r.output).not.toContain("private_other");
	});
	it("never names a site outside the selected view", async () => {
		const a = connected("orchard");
		const hidden = connected("privateother");
		for (const links of [[a], [a, hidden]]) {
			const r = await check(links, {
				listed: [a, hidden],
				...(links.length > 1 ? { one: "orchard" } : {}),
			});
			expect(r.statuses).toEqual(["blind"]);
			expect(r.output).not.toContain(hidden.row.id);
			expect(r.output).not.toContain(hidden.row.slug);
			expect(r.reads).toBe(1);
		}
	});
	it("keeps a known collision when the rest cannot be read", async () => {
		const a = connected("orchard");
		const b = connected("market");
		const c = connected("other");
		for (const options of [
			{ listed: [a, b] },
			{ unread: "other" },
			{ more: true },
		]) {
			const r = await check([a, b, c], options);
			expect(r.statuses).toContain("fail");
			expect(r.statuses).toContain("blind");
		}
	});
});

describe("one_address (#85)", () => {
	it.each(["insufficient", "unavailable", "unexpected", null])(
		"is blind on %s and never reflects the response",
		async (status) => {
			const result = await cli(
				["doctor", "--site", "shop", "--json"],
				healthy({
					"GET /v1/doctor/one-address": {
						status: 200,
						body: { status, extra: "203.0.113.1" },
					},
				}),
			);
			expect(statusOf(result.out, "one_address")).toBe("blind");
			expect(result.out).not.toContain("203.0.113");
		},
	);
	it.each([403, 404, 500])(
		"is blind if the route refuses or cannot answer (%i)",
		async (status) => {
			const result = await cli(
				["doctor", "--json"],
				healthy({ "GET /v1/doctor/one-address": { status, body: {} } }),
			);
			expect(statusOf(result.out, "one_address")).toBe("blind");
		},
	);
	it("warns once for the install, even with a site selector, and does not fail", async () => {
		const result = await cli(
			["doctor", "--site", "shop", "--json"],
			healthy({
				"GET /v1/doctor/one-address": {
					status: 200,
					body: { status: "raised" },
				},
			}),
		);
		expect(result.code).toBe(EXIT.ok);
		expect(json(result.out).filter((r) => r.id === "one_address")).toEqual([
			{
				id: "one_address",
				site: null,
				status: "warn",
				message: expect.stringContaining("95%"),
				fix: expect.stringContaining("METRICS_TRUSTED_PROXIES"),
			},
		]);
	});
});

describe("synthetic consent verification (#410)", () => {
	const gated = siteFixture();
	gated.settings.require_consent = true;
	const invoke = async (
		receipt?: unknown,
		choice: boolean | null = true,
		human = false,
		identity: "cookieless" | "persistent" = "cookieless",
		allSites = false,
	) => {
		const checked = {
			...gated,
			settings: {
				...gated.settings,
				require_consent: choice,
				identity_mode: identity,
			},
		};
		const result = await cli(
			[
				"doctor",
				...(allSites ? [] : ["--site", gated.id]),
				...(human ? [] : ["--json"]),
			],
			healthy({
				"GET /v1/sites": { status: 200, body: { sites: [checked] } },
				"GET /v1/sites/{id}/drops": {
					status: 200,
					body: dropsFixture({ site_id: checked.id }),
				},
			}),
			{ probe: receipt },
		);
		const data = human
			? null
			: JSON.parse(result.out).find((r: { id: string }) => r.id === "consent");
		return { result, data };
	};
	it.each([true, false, null])(
		"labels the decision without treating a counter as an observed flow (%s)",
		async (choice) => {
			const { data } = await invoke(undefined, choice);
			expect(data.data.verification).toMatchObject({
				decision:
					choice === true
						? "gated"
						: choice === false
							? "ungated"
							: "undecided",
				browser: "blind",
				backend: "blind",
				persistent: "skip",
			});
			expect(data.message).toMatch(/unverified/);
		},
	);
	const cases = {
		fresh: true,
		refusal: true,
		grant: true,
		navigation: true,
		reload: true,
		withdrawal: true,
		after_withdrawal: true,
		gpc: true,
		accepted: true,
		backend_page: true,
		backend_event: true,
		backend_identify: true,
		backend_payment: true,
	};
	function receipt() {
		return {
			site: gated.id,
			updated: gated.updated_at,
			mode: "extended",
			identity: "cookieless",
			started: Date.now(),
			cases,
		};
	}

	it("will not apply a single receipt to a multi-site doctor run", async () => {
		const { data } = await invoke(receipt(), true, false, "cookieless", true);
		expect(data.data.verification.browser).toBe("blind");
	});
	it("requires every cookie check on an enabled site and never credits the SPA", async () => {
		const evidence = {
			...receipt(),
			identity: "persistent",
			cases: {
				cookie_initial: true,
				cookie_grant: true,
				cookie_reload: true,
				cookie_withdrawal: true,
				cookie_accepted: true,
			},
		};
		for (const [proof, expected] of [
			[undefined, "blind"],
			[receipt(), "blind"],
			[
				{ ...evidence, cases: { ...evidence.cases, cookie_accepted: "yes" } },
				"blind",
			],
			[
				{ ...evidence, cases: { ...evidence.cases, cookie_withdrawal: false } },
				"fail",
			],
			[evidence, "pass"],
		]) {
			const { data } = await invoke(proof, true, false, "persistent");
			expect(data.data.verification).toMatchObject({
				persistent: expected,
				browser: "blind",
				backend: "blind",
			});
		}
	});
	it("recognises fresh evidence without reflecting untrusted keys", async () => {
		const { data, result } = await invoke({
			...receipt(),
			cases: { ...cases, "never-reflect": "secret" },
		});
		expect(data.data.verification).toMatchObject({
			browser: "pass",
			backend: "pass",
			persistent: "skip",
		});
		expect(result.out).not.toContain("never-reflect");
	});
	it.each([
		"site",
		"updated",
		"mode",
		"identity",
		"stale",
		"future",
		"truncated",
	])("does not pass %s evidence", async (field) => {
		const x = {
			...receipt(),
			...(["site", "updated", "mode", "identity"].includes(field)
				? { [field]: "different" }
				: field === "truncated"
					? { cases: { ...cases, grant: undefined } }
					: { started: Date.now() + (field === "stale" ? -1 : 1) * 3600000 }),
		};
		const { data } = await invoke(x);
		expect(data.data.verification.browser).toBe("blind");
		expect(data.status).not.toBe("pass");
	});
	it.each(["grant", "backend_payment"])(
		"names a failed %s, its fix and the independent working control",
		async (field) => {
			const { data, result } = await invoke({
				...receipt(),
				cases: { ...cases, [field]: false },
			});
			expect(result.code).toBe(1);
			expect(data.status).toBe("fail");
			expect(data.data.verification.cases[field]).toMatchObject({
				status: "fail",
				fix: expect.any(String),
			});
			expect(
				data.data.verification[field === "grant" ? "backend" : "browser"],
			).toBe("pass");
			expect(data.message).toContain(field);
		},
	);
	it("shows failed cases and a repair in human output", async () => {
		const { result } = await invoke(
			{ ...receipt(), cases: { ...cases, withdrawal: false } },
			true,
			true,
		);
		expect(result.out).toContain("withdrawal");
		expect(result.out).toContain("consent(false)");
	});
});

it.each([
	["connected", "pass"],
	["expired_or_revoked", "fail"],
	["quota", "blind"],
	["denied", "fail"],
	["stale", "blind"],
	["unreachable", "blind"],
	["disconnected", "blind"],
	["wrong", "blind"],
])(
	"reports optional Search Console state %s (#445)",
	async (state, expected) => {
		const site = siteFixture();
		const property = "https://shop.example/";
		const secret = crypto.randomUUID();
		const result = await cli(
			["doctor", "--site", site.id, "--json"],
			healthy({
				"GET /v1/sites": {
					status: 200,
					body: {
						sites: [
							{
								...site,
								settings: {
									...site.settings,
									search_console: { property, coverage: "url_prefix" },
								},
							},
						],
					},
				},
				"GET /v1/sites/{id}/search-console": {
					status: 200,
					body: {
						site_id: state === "wrong" ? crypto.randomUUID() : site.id,
						property,
						hosts: site.hostnames,
						revision: crypto.randomUUID(),
						checked_at: new Date(
							state === "stale" ? 0 : Date.now(),
						).toISOString(),
						state: ["wrong", "stale"].includes(state) ? "connected" : state,
						extra: secret,
					},
				},
			}),
		);
		expect(result.out.includes(secret)).toBe(false);
		expect(statusOf(result.out, "search_console")).toBe(expected);
	},
);
it.each([
	["done", "pass"],
	["quota", "blind"],
	["denied", "fail"],
	["blocked", "fail"],
	["missing", "blind"],
	["stale", "blind"],
	["partial", "blind"],
	["unknown", "blind"],
])(
	"diagnoses Search import %s without disclosing rows (#446)",
	async (state, expected) => {
		const site = siteFixture(),
			property = "https://shop.example/",
			secret = crypto.randomUUID();
		const date = new Date().toLocaleDateString("sv-SE", {
			timeZone: "America/Los_Angeles",
		});
		const day = new Date(Date.parse(date) - 86400000)
			.toISOString()
			.slice(0, 10);
		const result = await cli(
			["doctor", "--site", site.id, "--json"],
			healthy({
				"GET /v1/sites": {
					status: 200,
					body: {
						sites: [
							{
								...site,
								settings: {
									...site.settings,
									search_console: { property, coverage: "url_prefix" },
								},
							},
						],
					},
				},
				"GET /v1/sites/{id}/search-console/sync": {
					status: 200,
					body: {
						schedule: "manual",
						refresh_days: 5,
						retry_at: null,
						next_day: null,
						pending_days: [],
						retained: [],
						site_id: site.id,
						property,
						connection_id: crypto.randomUUID(),
						revision: crypto.randomUUID(),
						state:
							state === "quota"
								? "waiting"
								: state === "denied"
									? "failed"
									: state === "blocked"
										? "blocked"
										: "done",
						failure: ["quota", "denied"].includes(state ?? "")
							? state
							: state === "unknown"
								? secret
								: null,
						from: day,
						to: day,
						today: date,
						last_success: new Date(
							state === "stale" ? 0 : Date.now(),
						).toISOString(),
						data_through: day,
						delay_days: 1,
						slices:
							state === "missing"
								? []
								: ["overall", "generativeAi"].map((scope) => ({
										day,
										scope,
										coverage: "reported",
										redacted: 0,
										capped: state === "partial",
									})),
						extra: secret,
					},
				},
			}),
		);
		expect(result.out.includes(secret)).toBe(false);
		expect(statusOf(result.out, "search_sync")).toBe(expected);
	},
);

describe("email outbox (#16)", () => {
	it("fails on held mail and shows the cap without printing another site's rows", async () => {
		const row = {
			site_id: site.id,
			kind: "sale",
			state: "cap",
			daily_cap: 1,
			count: 1,
		};
		const result = await cli(
			["doctor", "--site", site.slug, "--json"],
			healthy({
				"GET /v1/jobs": {
					status: 200,
					body: {
						...jobsFixture(),
						email_outbox: [
							row,
							{
								...row,
								site_id: "00000000-0000-4000-8000-000000000033",
								count: 111,
							},
						],
					},
				},
			}),
		);
		expect(statusOf(result.out, "email_outbox")).toBe("fail");
		expect(result.code).toBe(EXIT.failure);
		expect(json(result.out).find((r) => r.id === "email_outbox")).toMatchObject(
			{
				site: site.slug,
				message: expect.stringMatching(/sale.*cap.*1/),
				data: [row],
			},
		);
	});
	it("is blind when the server has no outbox evidence", async () => {
		const result = await cli(
			["doctor", "--json"],
			healthy({
				"GET /v1/jobs": {
					status: 200,
					body: { ...jobsFixture(), email_outbox: undefined },
				},
			}),
		);
		expect(statusOf(result.out, "email_outbox")).toBe("blind");
	});
});
it("cannot pass malformed outbox evidence", async () => {
	const result = await cli(
		["doctor", "--json"],
		healthy({
			"GET /v1/jobs": {
				status: 200,
				body: { ...jobsFixture(), email_outbox: [{ state: "cap", count: 0 }] },
			},
		}),
	);
	expect(statusOf(result.out, "email_outbox")).toBe("blind");
});

it.each([
	["never", "warn"],
	["changed", "warn"],
	["unavailable", "blind"],
	["current", "pass"],
])(
	"reports %s disclosure reviews without blocking or printing drafts (#411)",
	async (state, status) => {
		const changed = state === "changed";
		const reviewed_at = changed || state === "current" ? NOW : null;
		const changes = changed ? ["How long analytics records are kept"] : [];
		const result = await cli(
			["doctor", "--json"],
			healthy({
				"POST /v1/sites/{id}/privacy-notice": {
					status: 200,
					body: {
						version: 1,
						draft: true,
						live: { short: "never-print" },
						review: {
							state,
							reviewed_at,
							changes,
							revision: state === "unavailable" ? null : "c".repeat(64),
						},
					},
				},
			}),
		);
		expect(result.code).toBe(0);
		const check = json(result.out).find((c) => c.id === "privacy_review");
		expect(check).toMatchObject({ site: "shop", status });
		if (changed)
			expect(check).toMatchObject({
				message: expect.stringMatching(/changed since review.*how long/i),
				fix: expect.stringContaining("privacy notice"),
				data: { state, reviewed_at, changes },
			});
		expect(result.out).not.toContain("never-print");
	},
);

it("reports an unreadable review without echoing unexpected change text (#411)", async () => {
	const result = await cli(
		["doctor", "--json"],
		healthy({
			"POST /v1/sites/{id}/privacy-notice": {
				status: 200,
				body: {
					version: 1,
					draft: true,
					review: {
						state: "changed",
						reviewed_at: NOW,
						changes: ["unexpected-data"],
						revision: "d".repeat(64),
					},
				},
			},
		}),
	);
	expect(statusOf(result.out, "privacy_review")).toBe("blind");
	expect(result.out).not.toContain("unexpected-data");
});

describe("email sender (#22)", () => {
	for (const [state, status] of [
		["ready", "pass"],
		["blocked", "fail"],
		["unavailable", "blind"],
		["unconfigured", "skip"],
	]) {
		it(`reports the sender as ${status} when ${state}`, async () => {
			const result = await cli(
				["doctor", "--json"],
				healthy({
					"GET /v1/email/status": {
						status: 200,
						body: {
							configured: state !== "unconfigured",
							state,
							last_send_at: "2026-12-13T00:00:00.000Z",
							last_failure_at: null,
						},
					},
				}),
			);
			expect(statusOf(result.out, "email_sender")).toBe(status);
		});
	}
});
describe("silence monitor (#35)", () => {
	for (const [state, status] of [
		["silent", "fail"],
		["active", "pass"],
		["not_enough_history", "blind"],
		["quiet", "skip"],
		["disabled", "skip"],
	]) {
		it(`reports ${state} as ${status}`, async () => {
			const result = await cli(
				["doctor", "--json"],
				healthy({
					"GET /v1/sites/{id}/silence": {
						status: 200,
						body: {
							state,
							as_of: "2026-03-16T13:00:00.000Z",
							last_event_at:
								state === "not_enough_history"
									? null
									: state === "active"
										? "2026-03-16T12:00:00.000Z"
										: "2026-03-16T09:00:00.000Z",
							window_minutes: 120,
							threshold: 5,
						},
					},
				}),
			);
			expect(statusOf(result.out, "silence")).toBe(status);
			if (state === "not_enough_history")
				expect(
					json(result.out).find((r) => r.id === "silence")?.message,
				).toContain("not enough history");
		});
	}
});
it("lists silent sites only with a read-only window preview", async () => {
	const result = await cli(
		["email", "silence", "--window-minutes", "30", "--json"],
		healthy({
			"GET /v1/sites/{id}/silence": {
				status: 200,
				body: {
					state: "silent",
					as_of: "2026-03-16T13:00:00.000Z",
					last_event_at: "2026-03-16T09:00:00.000Z",
					window_minutes: 30,
					threshold: 5,
				},
			},
		}),
	);
	expect(result.code).toBe(0);
	expect(JSON.parse(result.out)).toMatchObject([
		{ site: "shop", state: "silent", window_minutes: 30 },
	]);
	expect(result.fake.requests.every((r) => r.method === "GET")).toBe(true);
});
it("keeps an impossible healthy observation blind", async () => {
	const result = await cli(
		["doctor", "--json"],
		healthy({
			"GET /v1/sites/{id}/silence": {
				status: 200,
				body: {
					state: "active",
					as_of: "2026-03-16T13:00:00.000Z",
					last_event_at: null,
					window_minutes: 120,
					threshold: 5,
				},
			},
		}),
	);
	expect(statusOf(result.out, "silence")).toBe("blind");
});

describe("declared bot counts (#219)", () => {
	function incompleteCounter() {
		const { counter } = botsFixture();
		if (!counter) throw Error("Missing test counter");
		return { ...counter, complete: false };
	}
	const runBots = async (
		overrides: Partial<ReturnType<typeof botsFixture>>,
		stored = 0,
		mismatch = false,
		overlap: number | null = 0,
	) => {
		const result = await cli(
			["doctor", "--site", "shop", "--json"],
			healthy({
				"GET /v1/sites/{id}/bots": botAnswer(overrides),
				"GET /v1/sites/{id}/traffic-rules": (r) =>
					traffic({
						total: 0,
						stored_events: stored,
						stored_browser_events: stored,
						stored_declared_bots: overlap ?? undefined,
						from: mismatch ? "2001-01-01" : (r.query.get("from") ?? ""),
						to: r.query.get("to") ?? "",
						rules: [],
						days: [],
					}),
			}),
		);
		const row = json(result.out).find((r) => r.id === "declared_bots");
		expect(result.code).toBe(EXIT.ok);
		expect(row).toBeDefined();
		return row;
	};
	const empty = (n: number) => ({
		total: n,
		bots: [{ bot: "(empty user agent)", group: "empty" as const, count: n }],
	});
	it("uses the last two UTC dates and only one path row", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(new Date("2026-12-10T00:00:30.000Z"));
			const result = await cli(["doctor", "--json"], healthy());
			const bots = result.fake.requests.find((item) =>
				item.route.endsWith("/bots"),
			);
			expect(Object.fromEntries(bots?.query ?? [])).toEqual({
				from: "2026-12-09",
				to: "2026-12-10",
				limit: "1",
			});
		} finally {
			vi.useRealTimers();
		}
	});
	it("shows a recent count without paths or names", async () => {
		const row = await runBots({});
		expect(row).toMatchObject({
			status: "pass",
			site: "shop",
			data: { setting: "count", counted: 9, empty: 0 },
		});
		expect(row?.message).toContain("9");
		expect(JSON.stringify(row)).not.toContain("/pricing");
		expect(JSON.stringify(row)).not.toContain("GPTBot");
	});
	it("shows a dropped setting even with zero counted", async () => {
		const row = await runBots({ declared_bots: "drop", total: 0, bots: [] });
		expect(row).toMatchObject({
			status: "pass",
			data: { setting: "drop", counted: 0 },
		});
		expect(row?.message).toContain("drop");
	});
	it.each([null, incompleteCounter()])(
		"warns when the bot counter is missing or incomplete",
		async (counter) => {
			const row = await runBots({ counter });
			expect(row?.status).toBe("warn");
			expect(row?.message).toMatch(/counter is (missing|incomplete)/);
		},
	);
	it.each([
		[5, 5, "warn"],
		[5, 6, "pass"],
		[4, 0, "pass"],
		[8, 0, "warn"],
	] as const)(
		"checks %s missing among %s stored browser events",
		async (n, stored, status) => {
			const row = await runBots(empty(n), stored);
			expect(row?.status).toBe(status);
			if (status === "warn") {
				expect(row?.fix).toContain("User-Agent unchanged");
				expect(row?.message).toContain("proxy");
			}
		},
	);
	it.each(["count", "keep"] as const)(
		"subtracts retained events under %s, including earlier settings (#213)",
		async (declared_bots) => {
			const sample = { ...empty(5), declared_bots };
			const exact = await runBots(sample, 10, false, 5);
			expect(exact).toMatchObject({
				status: "warn",
				data: { observed: 10, retained: 5 },
			});
			expect(exact?.message).toContain("proxy");
			expect((await runBots(sample, 11, false, 5))?.status).toBe("pass");
		},
	);
	it.each([
		[5, null],
		[5, -1],
		[5, 1.5],
		[1, 2],
		[9, 6],
	] as const)(
		"warns without blaming a proxy on %s stored and %s retained (#213)",
		async (stored, overlap) => {
			const row = await runBots(empty(5), stored, false, overlap);
			expect(row?.status).toBe("warn");
			expect(row?.message).toContain("overlap");
			expect(row?.message).not.toContain("proxy");
		},
	);
	it("keeps ordinary declared bot counts in the denominator", async () => {
		const sample = empty(5);
		expect(
			(
				await runBots({
					...sample,
					total: 11,
					bots: [
						...sample.bots,
						{ bot: "Googlebot", group: "search", count: 6 },
					],
				})
			)?.status,
		).toBe("pass");
	});
	it("does not compare different sites or dates or accept contradictory counts", async () => {
		expect((await runBots({ site_id: "wrong" }))?.status).toBe("blind");
		expect((await runBots({ total: 11 }))?.status).toBe("blind");
		const missing = await runBots(empty(10), 0, true);
		expect(missing?.status).toBe("warn");
		expect(missing?.message).not.toContain("proxy");
	});
});
