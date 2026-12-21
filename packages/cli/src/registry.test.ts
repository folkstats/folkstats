import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CommandSpec } from "./command.js";
import * as rightsCommands from "./commands/actor-rights.js";
import * as actorsCommands from "./commands/actors.js";
import * as botsCommands from "./commands/bots.js";
import * as configCommands from "./commands/config.js";
import * as salesCommands from "./commands/daily-sales.js";
import * as doctorCommands from "./commands/doctor.js";
import * as dropsCommands from "./commands/drops.js";
import * as emailCommands from "./commands/email.js";
import * as eventsCommands from "./commands/events.js";
import * as funnelsCommands from "./commands/funnels.js";
import * as historyCommands from "./commands/history.js";
import * as identifyCommands from "./commands/identify.js";
import * as jobsCommands from "./commands/jobs.js";
import * as keysCommands from "./commands/keys.js";
import * as markersCommands from "./commands/markers.js";
import * as pageRequestsCommands from "./commands/page-requests.js";
import * as plausibleCommands from "./commands/plausible.js";
import * as polarCommands from "./commands/polar.js";
import * as privacyCommands from "./commands/privacy-notice.js";
import * as pullCommands from "./commands/pull.js";
import * as queryCommands from "./commands/query.js";
import * as reconcileCommands from "./commands/reconcile.js";
import * as reportsCommands from "./commands/reports.js";
import * as revenueCommands from "./commands/revenue.js";
import * as searchCommands from "./commands/search-console.js";
import * as searchReportCommands from "./commands/search-report.js";
import * as setupCommands from "./commands/setup.js";
import * as sitesCommands from "./commands/sites.js";
import * as stripeCommands from "./commands/stripe.js";
import * as trackingPlanCommands from "./commands/tracking-plan.js";
import * as trafficCommands from "./commands/traffic.js";
import * as versionCommands from "./commands/version.js";
import { CONFIRM_OPTION, GLOBAL_OPTIONS, REGISTRY } from "./registry.js";
import { EXIT, run } from "./run.js";
import { type Answer, type FakeApi, startFakeApi } from "./testing/fake-api.js";
import {
	actorsFixture,
	botsFixture,
	createdKeyFixture,
	dropsFixture,
	jobsFixture,
	journeyFixture,
	keyFixture,
	noticeFixture,
	revokedKeyFixture,
	STRIPE_EVENT_TYPES_FIXTURE,
	siteFixture,
	stripeConnectionFixture,
	stripeModeFixture,
	trackingPlanFixture,
	trafficRulesFixture,
} from "./testing/fixtures.js";
import { plausibleRoutes } from "./testing/plausible.js";
import { reportFixture } from "./testing/search-report.js";
import { fakeApiKey } from "./testing/secrets.js";
import { bindings, checkSurface } from "./testing/surface.js";
import { exceptions } from "./testing/surface-exceptions.js";
import {
	independentSlices,
	nativeEvidence,
	weekOptions,
	weekQuery,
} from "./testing/verification.js";

/**
 * The registry (#77) has an entry for every command, and each entry tells
 * the truth about the operations its command calls. #71 builds on this to
 * check that every operation of the OpenAPI document has a command.
 */

/** The commands this issue ships. A new command adds itself here and to the registry. */
const SHIPPED = [
	"markers compare",
	"markers list",
	"markers create",
	"markers update",
	"markers delete",
	"markers deliver",
	"setup",
	"email digest",
	"email setup",
	"email preview-sale",
	"email silence",
	"migrate plausible inspect",
	"migrate plausible verify",
	"migrate plausible compare",
	"migrate plausible plan",
	"migrate plausible apply",
	"migrate plausible activate",
	"migrate plausible status",
	"migrate plausible rollback",
	"migrate plausible remove",
	"version",
	"sites list",
	"sites summary",
	"sites show",
	"sites create",
	"sites update",
	"sites archive",
	"sites restore",
	"sites pin",
	"sites unpin",
	"sites drops",
	"sites bots",
	"sites prune-traits",
	"sites tracking-plan",
	"funnels list",
	"funnels show",
	"funnels create",
	"funnels update",
	"funnels delete",
	"sites identify-secret",
	"reconcile",
	"polar preview",
	"polar show",
	"polar connect",
	"polar disconnect",
	"search-console sync",
	"search-console preview",
	"search-console backfill",
	"search-console refresh",
	"search-console terms",
	"search-console remove",
	"search-console status",
	"search-console authorize",
	"search-console probe",
	"search-console disconnect",
	"stripe connect",
	"stripe show",
	"traffic rules",
	"traffic override",
	"drops",
	"keys list",
	"keys create",
	"keys revoke",
	"events send",
	"identify",
	"page-requests send",
	"delete",
	"exclude",
	"sales send",
	"sales show",
	"revenue send",
	"revenue states",
	"revenue recompute",
	"query search-console",
	"query overview",
	"query live",
	"query pages",
	"query sources",
	"query events",
	"query funnel",
	"query visitors",
	"query journey",
	"query kinds",
	"query traffic",
	"query buyer-paths",
	"query purchase-time",
	"query conversions",
	"query revenue",
	"revenue list",
	"privacy review",
	"privacy notice",
	"doctor",
	"pull",
	"validate",
	"plan",
	"apply",
	"schema",
	"actors list",
	"actors journey",
	"jobs",
];

/**
 * The commands that are not destructive and still take `--confirm`, because
 * without it they ask the server for a run that writes nothing and print what
 * it would change, and with it the same run writes, or because they do their
 * usual work without it and stop before a step that loses something, saying
 * why (#42). A destructive command never reaches the server without
 * `--confirm`, so it cannot print a count first. Each entry says why it is one.
 */
const DRY_RUN_CONFIRM = new Map([
	["email digest", "Preview sends nothing. Only --confirm can queue a report."],
	["pull", "Only --confirm can replace an existing config file."],
	[
		"apply",
		"Ordinary apply keeps omitted funnels. Only --prune --confirm removes them.",
	],
	[
		"migrate plausible rollback",
		"Previews which revision will supply history.",
	],
	["migrate plausible remove", "Previews how many rows the removal deletes."],
	[
		"traffic override",
		"Reads or sets a decision, and requires --confirm to clear one.",
	],
	[
		"stripe connect",
		"It creates or updates the site's endpoint at Stripe without it, and deletes an endpoint or replaces a stored secret only with --confirm, after saying why.",
	],
	[
		"revenue recompute",
		"It prints how many revenue rows it would change, as #24 asks, and writes them only with --confirm.",
	],
]);

/** Answers of the revenue reports (#65), for the operations test. */
const NO_MONEY = {
	currency: "NOK",
	gross_revenue: 0,
	refunds: 0,
	refunds_reversed: 0,
	disputes: 0,
	disputes_won: 0,
	net_revenue: 0,
};
const RANGE_BODY = {
	from: "2026-10-01T00:00:00.000Z",
	to: "2026-10-31T00:00:00.000Z",
	from_date: "2026-10-01",
	to_date: "2026-10-30",
	time_zone: "Europe/Oslo",
};
const FRESHNESS_BODY = {
	state: "never",
	as_of: "2026-12-01T00:00:00.000Z",
	stale_after_minutes: 2880,
	last_event_at: null,
	last_test_event_at: null,
	kinds: {
		browser: { state: "never", last_event_at: null },
		server: { state: "never", last_event_at: null },
		request: { state: "never", last_event_at: null },
	},
};

/** Exports of the command modules that are helpers and not commands. */
const HELPERS = new Set([
	"findSite",
	"siteBySlug",
	"siteMode",
	"cliVersion",
	"SCOPES",
	"everyText",
	"runnerProblem",
]);

const openapi = JSON.parse(
	readFileSync(
		resolve(import.meta.dirname, "../../../apps/server/openapi.json"),
		"utf8",
	),
) as { paths: Record<string, Record<string, unknown>> };

/** Config files for validate and apply (#82), in a folder of their own. */
const configDir = mkdtempSync(join(tmpdir(), "mm-cli-registry-"));
function configFile(
	name: string,
	slug: string,
	extra: Record<string, unknown> = {},
): string {
	const path = join(configDir, name);
	writeFileSync(
		path,
		JSON.stringify({
			version: 1,
			site: { slug, name: "Renamed", hostnames: ["renamed.example"] },
			privacy: { require_consent: false },
			...extra,
		}),
	);
	return path;
}
const funnel = {
	slug: "join",
	name: "Join",
	steps: [{ path: "/shop" }, { event: "signup" }],
};
const storedFunnel = {
	...funnel,
	name: "Old",
	window_days: 7,
	managed_by: "config",
};
const configFiles = {
	prune: configFile("prune.json", "shop", { funnels: [] }),
	valid: configFile("valid.json", "shop"),
	change: configFile("change.json", "shop"),
	create: configFile("create.json", "no-such-site"),
	// A plan the fake's stored one is not (#192).
	plan: configFile("plan.json", "shop", {
		funnels: [funnel, { ...funnel, slug: "new" }],
		tracking_plan: {
			strict: false,
			events: { other: { description: "Another event." } },
		},
	}),
};
afterAll(() => {
	rmSync(configDir, { recursive: true, force: true });
});

/** Option and argument names that would mean a secret on a command line. */
const SECRET_NAME =
	/key|token|secret|pass(?:word|wd|phrase)?|credential|auth|cookie|session|bearer|csrf/i;

/**
 * The names the pattern matches that are not secrets, each matched whole and
 * each an option that takes a whole number, which `sites update` refuses
 * unless it is digits. `--max-property-keys` is the cap on distinct property
 * keys of #180, named as the API names the setting.
 */
const NOT_SECRETS: ReadonlySet<string> = new Set(["max-property-keys"]);

describe("the registry", () => {
	it("holds exactly the commands this issue ships, each once", () => {
		const names = REGISTRY.map((spec) => spec.name);
		expect(new Set(names).size).toBe(names.length);
		expect([...names].sort()).toEqual([...SHIPPED].sort());
	});

	it("names every command function of the command modules", () => {
		const runs = new Set<unknown>(REGISTRY.map((spec) => spec.run));
		const modules = {
			actorsCommands,
			botsCommands,
			configCommands,
			privacyCommands,
			pullCommands,
			setupCommands,
			emailCommands,
			doctorCommands,
			dropsCommands,
			eventsCommands,
			historyCommands,
			identifyCommands,
			jobsCommands,
			keysCommands,
			markersCommands,
			pageRequestsCommands,
			plausibleCommands,
			polarCommands,
			queryCommands,
			reportsCommands,
			searchReportCommands,
			rightsCommands,
			salesCommands,
			revenueCommands,
			sitesCommands,
			reconcileCommands,
			searchCommands,
			stripeCommands,
			trackingPlanCommands,
			funnelsCommands,
			trafficCommands,
			versionCommands,
		};
		const unregistered: string[] = [];
		let seen = 0;
		for (const [file, module] of Object.entries(modules)) {
			for (const [name, value] of Object.entries(module)) {
				if (HELPERS.has(name) || typeof value !== "function") continue;
				seen += 1;
				if (!runs.has(value)) unregistered.push(`${file}.${name}`);
			}
		}
		expect(seen).toBe(SHIPPED.length);
		expect(unregistered).toEqual([]);
	});

	it("is the only list the parser knows: each entry answers --help, and other words are a usage error", async () => {
		for (const spec of REGISTRY) {
			const out: string[] = [];
			const code = await run([...spec.name.split(" "), "--help"], {
				env: {},
				out: (text) => out.push(text),
				err: () => {},
			});
			expect(code, spec.name).toBe(EXIT.ok);
			expect(out.join("\n"), spec.name).toContain(spec.name);
		}
		for (const argv of [["site", "list"], ["keys", "delete"], ["help"]]) {
			const code = await run(argv, { env: {}, out: () => {}, err: () => {} });
			expect(code, argv.join(" ")).toBe(EXIT.usage);
		}
	});

	it("covers every documented operation and every declarable config resource (#71)", () => {
		const schema = JSON.parse(
			readFileSync(
				resolve(import.meta.dirname, "../../core/metrics.config.schema.json"),
				"utf8",
			),
		) as { properties: Record<string, unknown> };
		const { counts: c, issues } = checkSurface({
			paths: openapi.paths,
			commands: REGISTRY,
			properties: schema.properties,
			bindings,
			exceptions,
		});
		process.stdout.write(
			`Surface parity (#71) · ${c.operations} documented operations, ${c.registered} mapped across ${c.commands} commands, ${c.cliExceptions} CLI exceptions. ${c.resources} API resource types, ${c.declared} configured through ${c.sections} sections, ${c.configExceptions} config exceptions.\n`,
		);
		expect(issues).toEqual([]);
	});
	it("lists only operations that the OpenAPI document holds", () => {
		for (const spec of REGISTRY) {
			for (const operation of spec.operations) {
				const [method, path] = operation.split(" ") as [string, string];
				expect(
					openapi.paths[path]?.[method.toLowerCase()],
					`${spec.name}: ${operation}`,
				).toBeDefined();
			}
		}
	});

	it("has no option or argument named like a secret, so no secret can be passed on a command line", () => {
		const names = [
			...Object.keys(GLOBAL_OPTIONS),
			...REGISTRY.flatMap((spec) => [
				...Object.keys(spec.options),
				...spec.positionals.map((p) => p.name),
			]),
		];
		expect(names.length).toBeGreaterThan(10);
		expect(
			names.filter((name) => SECRET_NAME.test(name) && !NOT_SECRETS.has(name)),
		).toEqual([]);
		// An exception takes a number and nothing else.
		for (const spec of REGISTRY) {
			for (const [name, option] of Object.entries(spec.options)) {
				if (!NOT_SECRETS.has(name)) continue;
				expect(option, `${spec.name} --${name}`).toMatchObject({
					type: "string",
					value: "N",
				});
				expect(option.multiple, `${spec.name} --${name}`).not.toBe(true);
			}
		}
		expect(NOT_SECRETS.has("max-property-keys-token")).toBe(false);
		// The pattern itself catches what it is for.
		for (const name of ["api-key", "token", "secret", "password", "auth"]) {
			expect(SECRET_NAME.test(name), name).toBe(true);
		}
	});

	it("gives --confirm to every destructive command and to no other, but the named dry runs, and shadows no global option", () => {
		for (const spec of REGISTRY) {
			expect(spec.options.confirm === CONFIRM_OPTION, spec.name).toBe(
				spec.destructive,
			);
			// A command that is not destructive takes --confirm only when it is
			// a named dry run, and a named dry run takes it as a boolean of its
			// own and is not destructive.
			const dryRun = DRY_RUN_CONFIRM.has(spec.name);
			if (!spec.destructive) {
				expect(spec.options.confirm !== undefined, spec.name).toBe(dryRun);
			}
			if (dryRun) {
				expect(spec.destructive, spec.name).toBe(false);
				expect(spec.options.confirm?.type, spec.name).toBe("boolean");
			}
			for (const name of Object.keys(spec.options)) {
				expect(Object.keys(GLOBAL_OPTIONS), spec.name).not.toContain(name);
			}
			expect(spec.summary, spec.name).toMatch(/^[A-Z].*\.$/);
			expect(spec.summary, spec.name).not.toMatch(/\u{2014}/u);
		}
	});
});

describe("each entry's operations against what its command sends", () => {
	const site = siteFixture();
	const searchProperty = "https://shop.example/";
	const searchRevision = randomUUID();
	const searchConnection = randomUUID(),
		pacific = "2026-09-10",
		base = {
			site_id: site.id,
			property: searchProperty,
			from: pacific,
			to: pacific,
		};
	const syncInfo = {
		...base,
		connection_id: searchConnection,
		pending_days: [],
		retained: [],
		revision: searchRevision,
		state: "queued",
		schedule: "manual",
		refresh_days: 5,
		slices: [],
		today: "2026-10-01",
		last_success: null,
		next_day: pacific,
		data_through: null,
		delay_days: null,
		failure: null,
		retry_at: null,
	};

	site.settings.search_console = {
		property: searchProperty,
		coverage: "url_prefix",
	};
	const marker = {
		id: randomUUID(),
		occurred_at: "2026-03-29T01:15:00Z",
		day: "2026-03-29",
		category: "note",
		source: "manual",
		automatic: false,
		revision: 1,
		label: "Public",
	};
	const period = {
		from_date: marker.day,
		to_date: marker.day,
		visitors: null,
		converted: null,
		conversion_rate: null,
		empty_days: [],
		missing_days: [],
		imported_days: [],
		funnel: null,
		revenue: null,
	};
	const manual = [
		"--time",
		marker.occurred_at,
		"--label",
		marker.label,
		"--category",
		marker.category,
	];
	// A site that requires consent, so doctor's consent check reads its drops (#200).
	site.settings.require_consent = true;
	// A site with a traffic rule, so doctor's traffic_rules check reads its counts (#273).
	site.settings.traffic_rules = [
		{ name: "uptime", action: "internal", user_agent: "molted-pinger" },
	];
	let api: FakeApi;
	/** Stripe's API for `stripe connect` and doctor's `stripe` check (#42), canned. */
	let stripe: FakeApi;
	let plausible: FakeApi;
	const readyId = randomUUID(),
		activeId = randomUUID();
	let plan: string, manifestHash: string;
	function historyStatus(active: boolean) {
		return {
			status: 200,
			body: {
				id: active ? activeId : readyId,
				site_id: site.id,
				active_id: activeId,
				state: active ? "active" : "ready",
				generation: "3".repeat(64),
				manifest_hash: manifestHash,
				target: site.slug,
				source: "shop.test",
				zone: site.time_zone,
				api: "v2",
				from: "2026-10-10",
				to: "2026-10-10",
				cutoff: "2026-10-11",
				plan,
				stored: 12,
				expected: 12,
				matches: true,
			},
		};
	}
	async function preview(verb: string, args: string[]) {
		let response = "";
		const code = await run(["migrate", "plausible", verb, ...args, "--json"], {
			env: {
				METRICS_URL: api.url,
				METRICS_API_KEY: fakeApiKey(),
				PLAUSIBLE_API_KEY: fakeApiKey(),
			},
			out: (s) => {
				response += s;
			},
			err: () => {},
		});
		expect(code).toBe(0);
		return JSON.parse(response);
	}
	const settings = {
		organization_id: randomUUID(),
		product_ids: [],
		require_site_tag: false,
		trust_external_customer_id: false,
	};
	site.settings.polar = settings;
	const polarMode = (name: string, held: boolean) => ({
		webhook_url: `https://stats.example.com/v1/integrations/polar/${site.id}/${name}`,
		secret_held: held,
		secret_opens: held,
		revision: held ? randomUUID() : null,
		last_problem: null,
		last_problem_at: null,
		last_result: null,
		last_verified_at: null,
	});
	const polar = {
		site_id: site.id,
		settings,
		api_version: "2026-10",
		event_types: [
			"order.paid",
			"order.refunded",
			"refund.created",
			"refund.updated",
		],
		test: polarMode("test", true),
		live: polarMode("live", false),
	};
	const stripeKey = [
		"rk",
		"test",
		fakeApiKey().replace(/[^A-Za-z0-9]/g, ""),
	].join("_");
	let liveReads = 0;
	const endpoint = {
		id: "we_fixture1",
		object: "webhook_endpoint",
		api_version: "2026-11-18.endive",
		application: null,
		created: 1,
		description: null,
		enabled_events: STRIPE_EVENT_TYPES_FIXTURE,
		livemode: false,
		metadata: { molted_metrics_site: site.id },
		status: "enabled",
		url: `https://stats.example.com/v1/integrations/stripe/${site.id}`,
	};
	// Held for the endpoint. Stripe lists it with an older set, so the command
	// updates it and stores the set, and reads it whole, so doctor passes.
	const connection = stripeConnectionFixture({
		site_id: site.id,
		modes: {
			test: stripeModeFixture({
				secret_held: true,
				secret_opens: true,
				endpoint_id: endpoint.id,
				event_types: STRIPE_EVENT_TYPES_FIXTURE,
				events_current: true,
				connected_at: "2001-01-01T00:00:00.000Z",
				last_verified_at: "2026-12-10T01:00:00.000Z",
			}),
			live: stripeModeFixture(),
		},
	});

	beforeAll(async () => {
		const setupSite = {
			...site,
			slug: "setup",
			name: "setup",
			hostnames: ["setup.example"],
			site_key: `mm_${randomUUID().replaceAll("-", "")}`,
			settings: { ...site.settings, analytics_mode: "privacy" as const },
		};
		const setupKey = fakeApiKey();
		api = await startFakeApi({
			"GET /v1/claim": { status: 204 },
			"POST /v1/claim": { status: 204 },
			"POST /v1/auth/sign-in": {
				status: 200,
				headers: { "set-cookie": `mm_session=${randomUUID()}; HttpOnly` },
				body: { csrf_token: randomUUID() },
			},
			"POST /v1/auth/sign-out": { status: 204 },
			"GET /health": {
				status: 200,
				body: {
					status: "ok",
					version: "0.0.0",
					commit: "c",
					startedAt: "2026-12-08T10:00:00.000Z",
					database: true,
					dashboard: true,
				},
			},
			"POST /v1/sites/{id}/query/search-console": {
				status: 200,
				body: reportFixture(site.id),
			},
			"GET /v1/sites/{id}/search-console/sync": { status: 200, body: syncInfo },
			"POST /v1/sites/{id}/search-console/preview": {
				status: 200,
				body: {
					...base,
					overall: [],
					generativeAi: [],
					ai_available_from: "2026-05-18",
					today: "2026-10-01",
				},
			},
			"POST /v1/sites/{id}/search-console/backfill": {
				status: 200,
				body: syncInfo,
			},
			"POST /v1/sites/{id}/search-console/refresh": {
				status: 200,
				body: syncInfo,
			},
			"POST /v1/sites/{id}/search-console/terms": {
				status: 200,
				body: {
					...base,
					terms: [],
					scope: "overall",
					aggregation: "byProperty",
					redacted: 0,
					capped: false,
					withheld: "unknown",
				},
			},
			"DELETE /v1/sites/{id}/search-console/sync": {
				status: 200,
				body: { ...syncInfo, state: "paused" },
			},
			"GET /v1/sites/{id}/search-console": {
				status: 200,
				body: {
					site_id: site.id,
					hosts: site.hostnames,
					property: searchProperty,
					revision: searchRevision,
					state: "connected",
					checked_at: new Date().toISOString(),
				},
			},
			"PUT /v1/sites/{id}/search-console": {
				status: 200,
				body: {
					site_id: site.id,
					hosts: site.hostnames,
					property: searchProperty,
					revision: searchRevision,
					state: "connected",
					checked_at: new Date().toISOString(),
				},
			},
			"POST /v1/sites/{id}/search-console": {
				status: 200,
				body: {
					site_id: site.id,
					hosts: site.hostnames,
					property: searchProperty,
					revision: searchRevision,
					state: "connected",
					checked_at: new Date().toISOString(),
				},
			},
			"DELETE /v1/sites/{id}/search-console": {
				status: 200,
				body: {
					site_id: site.id,
					hosts: site.hostnames,
					property: searchProperty,
					revision: null,
					state: "disconnected",
					checked_at: new Date().toISOString(),
				},
			},
			"GET /v1/sites": { status: 200, body: { sites: [site] } },
			"GET /v1/sites/summary": { status: 200, body: { sites: [] } },
			"GET /v1/sites/{id}": { status: 200, body: site },
			"POST /v1/sites/{id}/history": (r) => {
				manifestHash = createHash("sha256").update(r.body).digest("hex");
				return { status: 200, body: { id: readyId } };
			},
			"GET /v1/sites/{id}/history/{import_id}/verify": () => ({
				status: 200,
				body: {
					status: historyStatus(false).body,
					mapping_valid: true,
					slices: independentSlices(),
				},
			}),
			"GET /v1/sites/{id}/history/{import_id}": (r) =>
				historyStatus(r.path.endsWith(activeId)),
			"GET /v1/sites/{id}/history": () => historyStatus(false),
			"POST /v1/sites/{id}/history/{import_id}/chunks": {
				status: 200,
				body: { outcome: "stored" },
			},
			"POST /v1/sites/{id}/history/{import_id}/activate": {
				status: 200,
				body: { id: readyId },
			},
			"POST /v1/sites/{id}/history/{import_id}/rollback": {
				status: 200,
				body: { id: null },
			},
			"DELETE /v1/sites/{id}/history/{import_id}": {
				status: 200,
				body: { id: readyId },
			},
			"POST /v1/sites": (r) =>
				JSON.parse(r.body).slug === "setup"
					? {
							status: 201,
							body: { ...setupSite, name: JSON.parse(r.body).name },
						}
					: {
							status: 201,
							body: {
								...site,
								settings: { ...site.settings, analytics_mode: "privacy" },
							},
						},
			"PATCH /v1/sites/{id}": (r) => ({
				status: 200,
				body: r.headers.cookie ? setupSite : site,
			}),
			"PUT /v1/sites/{id}/pin": {
				status: 200,
				body: { id: site.id, pinned: true },
			},
			"DELETE /v1/sites/{id}/pin": {
				status: 200,
				body: { id: site.id, pinned: false },
			},
			"GET /v1/sites/{id}/drops": { status: 200, body: dropsFixture() },
			"GET /v1/sites/{id}/bots": { status: 200, body: botsFixture() },
			"POST /v1/sites/{id}/traffic-override": {
				status: 200,
				body: { override: null },
			},
			"PUT /v1/sites/{id}/traffic-override": {
				status: 200,
				body: {
					override: {
						kind: "person",
						at: "2026-12-01T10:00:00Z",
						by: "owner",
						key_id: null,
					},
				},
			},
			"DELETE /v1/sites/{id}/traffic-override": {
				status: 200,
				body: { override: null },
			},
			"GET /v1/sites/{id}/traffic-rules": {
				status: 200,
				body: trafficRulesFixture(),
			},
			"GET /v1/sites/{id}/funnels": {
				status: 200,
				body: { funnels: [storedFunnel], next_after: null },
			},
			"POST /v1/sites/{id}/query/marker-comparison": {
				status: 200,
				body: {
					site_id: site.id,
					marker_id: marker.id,
					revision: 1,
					time_zone: "UTC",
					day: marker.day,
					available_on: marker.day,
					overlaps: 0,
					history: "native",
					counting_unit: null,
					revenue: null,
					before: period,
					after: period,
					changes_pp: { conversion: null, funnel: null, customer: null },
					warnings: ["incomplete"],
				},
			},
			"GET /v1/sites/{id}/markers": {
				status: 200,
				body: {
					site_id: site.id,
					time_zone: "UTC",
					markers: [marker],
					from: marker.day,
					to: marker.day,
					next_cursor: null,
				},
			},
			"POST /v1/sites/{id}/markers": { status: 200, body: { marker } },
			"POST /v1/sites/{id}/markers/deliver": {
				status: 200,
				body: { result: "created" },
			},
			"PUT /v1/sites/{id}/markers/{marker}": { status: 200, body: { marker } },
			"DELETE /v1/sites/{id}/markers/{marker}": { status: 204 },
			"GET /v1/sites/{id}/funnels/{slug}": { status: 200, body: storedFunnel },
			"POST /v1/sites/{id}/funnels": { status: 201, body: storedFunnel },
			"PUT /v1/sites/{id}/funnels/{slug}": { status: 200, body: storedFunnel },
			"DELETE /v1/sites/{id}/funnels/{slug}": {
				status: 200,
				body: { deleted: true },
			},
			"GET /v1/sites/{id}/tracking-plan": {
				status: 200,
				body: trackingPlanFixture({
					site_id: site.id,
					strict: site.settings.strict,
				}),
			},
			"PUT /v1/sites/{id}/tracking-plan": {
				status: 200,
				body: trackingPlanFixture({
					site_id: site.id,
					strict: site.settings.strict,
				}),
			},
			"GET /v1/drops": { status: 200, body: dropsFixture({ site_id: null }) },
			"GET /v1/sites/{id}/email/preview-sale": {
				status: 200,
				body: { subject: "Test payment", text: "Amount 12.50 USD" },
			},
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
			"POST /v1/email/digest": {
				status: 200,
				body: { messages: [], submitted: 0, existing: 0 },
			},
			"POST /v1/email/setup": {
				status: 200,
				body: { state: "accepted", recipient_id: randomUUID() },
			},
			"GET /v1/jobs": { status: 200, body: jobsFixture() },
			"GET /v1/keys": { status: 200, body: { keys: [keyFixture()] } },
			"POST /v1/keys": (r) =>
				r.headers.cookie
					? {
							status: 201,
							body: {
								...JSON.parse(r.body),
								id: setupKey.slice(4, 16),
								key: setupKey,
							},
						}
					: { status: 201, body: createdKeyFixture() },
			"DELETE /v1/keys/{id}": { status: 200, body: revokedKeyFixture() },
			"POST /v1/events": {
				status: 202,
				body: { accepted: 1, duplicates: 0, dropped: 0 },
			},
			"POST /v1/identify": { status: 200, body: { outcome: "linked" } },
			"POST /v1/page-requests": {
				status: 202,
				body: { outcome: "stored", reason: null },
			},
			"POST /v1/sites/{id}/query/actors": {
				status: 200,
				body: actorsFixture({ site_id: site.id }),
			},
			"POST /v1/sites/{id}/query/journey": {
				status: 200,
				body: journeyFixture({ site_id: site.id }),
			},
			"POST /v1/sites/{id}/traits/prune": { status: 200, body: { removed: 1 } },
			"POST /v1/sites/{id}/actors/delete": {
				status: 200,
				body: { outcome: "deleted" },
			},
			"POST /v1/sites/{id}/actors/exclude": {
				status: 200,
				body: { outcome: "excluded" },
			},
			"GET /v1/sites/{id}/daily-sales": {
				status: 200,
				body: {
					source: "site",
					from: "2026-03-29",
					to: "2026-03-29",
					days: 1,
					open_days: 0,
					time_zone: "UTC",
					currencies: [],
				},
			},
			"PUT /v1/sites/{id}/daily-sales": {
				status: 200,
				body: { outcome: "stored" },
			},
			"POST /v1/revenue": { status: 200, body: { outcome: "stored" } },
			"GET /v1/sites/{id}/revenue/states": {
				status: 200,
				body: {
					site_id: site.id,
					livemode: true,
					states: [
						{ state: "attributed", rows: 3 },
						{ state: "before_install", rows: 0 },
						{ state: "no_web_session", rows: 1 },
						{ state: "unattributed", rows: 2 },
					],
					held: [],
				},
			},
			"POST /v1/sites/{id}/revenue/recompute": {
				status: 200,
				body: { site_id: site.id, applied: false, examined: 3, changed: 1 },
			},
			"POST /v1/sites/{id}/query/funnel": {
				status: 200,
				body: {
					range: RANGE_BODY,
					slug: "join",
					counting_unit: "session",
					overall_conversion: null,
					steps: [],
					rows: [],
				},
			},
			"POST /v1/sites/{id}/query/traffic": {
				status: 200,
				body: { days: [], sessions: [], sessions_available: true, reasons: [] },
			},
			"POST /v1/sites/{id}/query/purchase-time": {
				status: 200,
				body: {
					buyers: 0,
					eligible: 0,
					without_session: 0,
					unlinked_payments: 0,
					median_seconds: null,
					buckets: {
						under_hour: 0,
						hour_to_day: 0,
						day_to_week: 0,
						week_or_more: 0,
					},
				},
			},
			"POST /v1/sites/{id}/query/buyer-paths": {
				status: 200,
				body: { buyers: 0, without_pages: 0, rows: [] },
			},
			"POST /v1/sites/{id}/query/totals": {
				status: 200,
				body: nativeEvidence(site.id).totals,
			},
			"POST /v1/sites/{id}/query/timeseries": {
				status: 200,
				body: nativeEvidence(site.id).timeseries,
			},
			"POST /v1/sites/{id}/query/breakdown": (r) =>
				JSON.parse(r.body).history === "native"
					? { status: 200, body: nativeEvidence(site.id).breakdown }
					: {
							status: 200,
							body: { rows: [{ value: "person", metrics: { sessions: 2 } }] },
						},
			"POST /v1/sites/{id}/query/revenue/totals": {
				status: 200,
				body: {
					site_id: site.id,
					range: RANGE_BODY,
					livemode: true,
					touch: "first",
					base_currency: "NOK",
					visitors: 4,
					purchases: 2,
					new_customers: 1,
					conversion_rate: 0.25,
					currencies: [{ ...NO_MONEY, revenue_per_visitor: 0 }],
					freshness: FRESHNESS_BODY,
				},
			},
			"POST /v1/sites/{id}/query/revenue/timeseries": {
				status: 200,
				body: {
					site_id: site.id,
					range: RANGE_BODY,
					interval: "day",
					livemode: true,
					touch: "first",
					base_currency: "NOK",
					points: [
						{
							start: RANGE_BODY.from,
							end: RANGE_BODY.to,
							label: "2026-10-01",
							visitors: 0,
							purchases: 0,
							new_customers: 0,
							conversion_rate: null,
							currencies: [{ ...NO_MONEY, revenue_per_visitor: null }],
						},
					],
					freshness: FRESHNESS_BODY,
				},
			},
			"POST /v1/sites/{id}/query/revenue/rows": {
				status: 200,
				body: {
					site_id: site.id,
					range: RANGE_BODY,
					as_of: "2026-12-01T00:00:00.000Z",
					livemode: true,
					touch: "first",
					rows: [],
					limit: 25,
					next_cursor: null,
					freshness: FRESHNESS_BODY,
				},
			},
			"POST /v1/sites/{id}/query/revenue/breakdown": {
				status: 200,
				body: {
					site_id: site.id,
					range: RANGE_BODY,
					livemode: true,
					touch: "first",
					base_currency: "NOK",
					dimension: "channel",
					rows: [
						{
							value: "search",
							purchases: 2,
							new_customers: 1,
							currencies: [NO_MONEY],
						},
					],
					unexplained: ["before_install", "no_web_session", "unattributed"].map(
						(state) => ({
							state,
							purchases: 0,
							new_customers: 0,
							currencies: [NO_MONEY],
						}),
					),
					limit: 25,
					offset: 0,
					has_more: false,
					freshness: FRESHNESS_BODY,
				},
			},
			"POST /v1/sites/{id}/privacy-review": {
				status: 200,
				body: { reviewed_at: "2026-12-09T12:00:00.000Z" },
			},
			"POST /v1/sites/{id}/privacy-notice": {
				status: 200,
				body: noticeFixture("synthetic wording", true),
			},
			"GET /v1/doctor/one-address": { status: 200, body: { status: "clear" } },
			"GET /v1/migrations": {
				status: 200,
				body: {
					server_latest: 17,
					database_latest: 17,
					missing: [],
					unknown: [],
				},
			},
			"GET /v1/sites/{id}/hostnames": {
				status: 200,
				body: {
					site_id: site.id,
					as_of: "2026-12-09T12:00:00.000Z",
					stale_after_minutes: 60,
					hostnames: [
						{
							hostname: "shop.example",
							state: "fresh",
							last_event_at: "2026-12-09T11:59:00.000Z",
							age_seconds: 60,
						},
					],
				},
			},
			"GET /v1/sites/{id}/invariants": {
				status: 200,
				body: {
					site_id: site.id,
					as_of: "2026-12-09T12:00:00.000Z",
					sessions: 3,
					event_visitor_mismatch: 0,
					event_outside_session: 0,
					event_without_session: 0,
					session_without_events: 0,
				},
			},
			"POST /v1/sites/{id}/identify-secret": {
				status: 200,
				body: {
					site_id: site.id,
					secret: "placeholder",
					rotated_at: "2026-12-09T12:00:00.000Z",
					replaced: true,
					previous_valid_until: "2026-12-10T12:00:00.000Z",
				},
			},
			"GET /v1/identify-secrets/check": {
				status: 200,
				body: {
					sealed: 1,
					sites: [
						{
							site_id: site.id,
							slug: site.slug,
							current_opens: true,
							previous_opens: null,
						},
					],
				},
			},
			// A test time that is later at every read after the first, as a server's
			// is after a test event, and the event endpoint's own 202.
			"GET /v1/sites/{id}/query/live": (): Answer => {
				liveReads += 1;
				return {
					status: 200,
					body: {
						site_id: site.id,
						visitors: 0,
						window_seconds: 300,
						since: "2026-12-09T11:55:00.000Z",
						until: "2026-12-09T12:00:00.000Z",
						freshness: {
							state: "fresh",
							as_of: "2026-12-09T12:00:00.000Z",
							stale_after_minutes: 60,
							last_event_at: null,
							last_test_event_at:
								liveReads > 1
									? `2026-12-09T12:00:${String(liveReads).padStart(2, "0")}.000Z`
									: null,
							kinds: {
								browser: { state: "never", last_event_at: null },
								server: { state: "never", last_event_at: null },
							},
						},
					},
				};
			},
			"POST /api/event": { status: 202 },
			"POST /v1/sites/{id}/query/revenue/reconcile": {
				status: 200,
				body: {
					status: "match",
					currencies: [],
					missing_locally: [],
					missing_upstream: [],
					mismatched: [],
				},
			},
			"GET /v1/sites/{id}/polar": { status: 200, body: polar },
			"PUT /v1/sites/{id}/polar/{mode}": { status: 200, body: polar },
			"DELETE /v1/sites/{id}/polar/{mode}": {
				status: 200,
				body: { ...polar, test: polarMode("test", false) },
			},
			"GET /v1/sites/{id}/stripe": { status: 200, body: connection },
			"PUT /v1/sites/{id}/stripe/{mode}": { status: 200, body: connection },
		});
		plausible = await startFakeApi({
			...plausibleRoutes,
			"POST /api/v2/query": weekQuery,
		});
		USES["migrate plausible plan"] = [
			[
				"--base",
				plausible.url,
				"--site",
				"shop.test",
				"--target",
				"shop",
				"--from",
				"2026-10-10",
				"--to",
				"2026-10-10",
				"--cutoff",
				"2026-10-11",
				"--time-zone",
				"Europe/Oslo",
				"--imports",
				"exclude",
			],
		];
		const source = USES["migrate plausible plan"][0] ?? [];
		plan = (await preview("plan", source)).fingerprint;
		const apply = [
			...source,
			"--target-id",
			site.id,
			"--plan",
			plan,
			"--confirm",
		];
		const remove = ["--target-id", site.id, "--import-id", readyId];
		const rollback = [
			"--target-id",
			site.id,
			"--import-id",
			activeId,
			"--native",
		];
		await preview("apply", apply);
		USES["migrate plausible apply"] = [apply];
		USES["migrate plausible verify"] = [
			[...apply.slice(0, -1), "--import-id", readyId],
		];
		USES["migrate plausible compare"] = [weekOptions(plausible.url, site.id)];
		USES["migrate plausible activate"] = [[...apply, "--import-id", readyId]];
		USES["migrate plausible status"] = [
			remove,
			["--target-id", site.id, "--plan", plan],
		];
		for (const [verb, args] of [
			["rollback", rollback],
			["remove", remove],
		] as const) {
			const digest = (await preview(verb, args)).preview;
			USES[`migrate plausible ${verb}`] = [
				args,
				[...args, "--preview", digest, "--confirm"],
			];
		}
		USES["migrate plausible inspect"] = [
			["--base", plausible.url, "--site", "shop.test"],
		];
		stripe = await startFakeApi({
			"GET /v1/events": {
				status: 200,
				body: { object: "list", has_more: false, data: [] },
			},
			"GET /v1/refunds": {
				status: 200,
				body: { object: "list", has_more: false, data: [] },
			},
			"GET /v1/webhook_endpoints": {
				status: 200,
				body: {
					object: "list",
					has_more: false,
					data: [{ ...endpoint, enabled_events: ["invoice.paid"] }],
				},
			},
			"GET /v1/webhook_endpoints/{id}": { status: 200, body: endpoint },
			"POST /v1/webhook_endpoints/{id}": { status: 200, body: endpoint },
		});
	});
	afterAll(async () => {
		await api.close();
		await stripe.close();
		await plausible.close();
	});

	/** Every way each command is used, so every operation it lists is seen. */
	const USES: Record<string, string[][]> = {
		version: [[]],
		"sites summary": [
			[],
			[
				"--archived",
				"--query",
				"shop",
				"--sort",
				"name",
				"--direction",
				"desc",
			],
		],
		"sites list": [[], ["--archived", "--query", "x"]],
		"sites show": [[site.id], ["shop"]],
		"sites create": [
			["--name", "S", "--slug", "s", "--hostname", "a.b"],
			[
				"--name",
				"S",
				"--slug",
				"s",
				"--hostname",
				"a.b",
				"--base-currency",
				"EUR",
				"--require-consent",
				"false",
				"--respect-gpc",
				"true",
				"--strict",
				"true",
			],
		],
		"sites update": [
			[site.id, "--name", "S"],
			["shop", "--name", "S"],
			[site.id, "--stale-after-minutes", "60", "--clear-allowed-params"],
			[site.id, "--address-event-burst", "20"],
			[site.id, "--max-event-names", "50", "--max-property-keys", "200"],
			[site.id, "--base-currency", "EUR", "--require-consent", "null"],
			[site.id, "--strict", "false"],
			[site.id, "--trait-name", "plan", "--traits-allow-email", "false"],
			[site.id, "--clear-trait-names"],
			[site.id, "--declared-bots", "drop"],
		],
		"sites archive": [
			[site.id, "--confirm"],
			["shop", "--confirm"],
		],
		"sites restore": [[site.id], ["shop"]],
		"sites pin": [[site.id], ["shop"]],
		"sites unpin": [[site.id], ["shop"]],
		"sites drops": [[site.id], ["shop", "--from", "2026-12-01"]],
		"sites bots": [[site.id], ["shop", "--bot", "GPTBot", "--limit", "5"]],
		"sites prune-traits": [[site.id, "--confirm"]],
		"sites tracking-plan": [[site.id], ["shop"]],
		"funnels list": [["shop"]],
		"funnels show": [["shop", "join", "--include-untrusted"]],
		"funnels create": [["shop"]],
		"funnels update": [["shop"]],
		"funnels delete": [["shop", "join", "--confirm"]],
		"sites identify-secret": [
			[site.id, "--confirm"],
			["shop", "--previous", "drop", "--confirm"],
		],
		reconcile: [site.id, "shop"].map((ref) => [
			ref,
			"--mode",
			"test",
			"--from",
			new Date(Date.now() - 86400000).toISOString().slice(0, 10),
			"--to",
			new Date(Date.now() - 86400000).toISOString().slice(0, 10),
			"--json",
		]),
		"polar preview": [["shop", "--mode", "test"]],
		"polar show": [["shop", "--json"]],
		"polar connect": [["shop", "--mode", "test", "--confirm"]],
		"polar disconnect": [["shop", "--mode", "test", "--confirm"]],
		"stripe connect": [
			[site.id, "--mode", "test"],
			["shop", "--mode", "test"],
		],
		"search-console sync": [[site.id]],
		"search-console preview": [
			[
				site.id,
				"--revision",
				searchRevision,
				"--from",
				pacific,
				"--to",
				pacific,
			],
		],
		"search-console backfill": [
			[
				site.id,
				"--revision",
				searchRevision,
				"--from",
				pacific,
				"--to",
				pacific,
				"--confirm",
			],
		],
		"search-console refresh": [
			[site.id, "--revision", searchRevision, "--confirm"],
		],
		"search-console terms": [
			[
				site.id,
				"--revision",
				searchRevision,
				"--from",
				pacific,
				"--to",
				pacific,
				"--include-untrusted",
				"--confirm",
			],
		],
		"search-console remove": [
			[site.id, "--connection-id", searchConnection, "--confirm"],
		],
		"search-console status": [[site.id]],
		"search-console authorize": [
			[
				site.id,
				"--property",
				searchProperty,
				"--host",
				"shop.example",
				"--host",
				"www.shop.example",
				"--revision",
				searchRevision,
				"--confirm",
			],
		],
		"search-console probe": [
			[
				site.id,
				"--property",
				searchProperty,
				"--host",
				"shop.example",
				"--host",
				"www.shop.example",
				"--revision",
				searchRevision,
			],
		],
		"search-console disconnect": [
			[
				site.id,
				"--property",
				searchProperty,
				"--host",
				"shop.example",
				"--host",
				"www.shop.example",
				"--revision",
				searchRevision,
				"--confirm",
			],
		],
		"stripe show": [[site.id], ["shop", "--json"]],
		"traffic override": [
			[site.id, "--visitor", "a".repeat(32)],
			["shop", "--user", "x", "--kind", "person"],
			["shop", "--user", "x", "--clear", "--confirm", "--json"],
		],
		"traffic rules": [[site.id], ["shop", "--from", "2026-12-01"]],
		drops: [[], ["--to", "2026-12-09"]],
		"email digest": [["--preview"], ["--confirm"]],
		"email preview-sale": [["shop", "--test"]],
		"email silence": [
			[],
			["--site", "shop", "--all", "--window-minutes", "30", "--json"],
		],
		"email setup": [["--to", "operator@mail.example.edu"]],
		jobs: [[], ["--json"]],
		"keys list": [[]],
		"keys create": [
			["--name", "A", "--scope", "read"],
			["--name", "A", "--scope", "read", "--site", "shop"],
		],
		"keys revoke": [["abcdefghij12", "--confirm"]],
		"events send": [
			["--site", "mm_x", "--name", "n", "--user", "u", "--property", "a=b"],
		],
		"page-requests send": [
			["--site", "mm_x", "--url", "https://a.test/"],
			["--site", "mm_x", "--url", "https://a.test/", "--consent", "--gpc"],
		],
		identify: [
			["--site", "mm_x", "--user", "u"],
			["--site", "mm_x", "--user", "u", "--trait", "plan=pro"],
		],
		"markers compare": [[site.id, marker.id, "--revision", "1"]],
		"markers list": [[site.id, "--from", marker.day, "--to", marker.day]],
		"markers create": [[site.id, ...manual]],
		"markers update": [[site.id, marker.id, ...manual, "--revision", "1"]],
		"markers delete": [[site.id, marker.id, "--revision", "1", "--confirm"]],
		"markers deliver": [
			[
				site.id,
				"--time",
				marker.occurred_at,
				"--label",
				"Published",
				"--reference",
				"deploy_7",
				"--environment",
				"production",
				"--status",
				"success",
			],
		],
		delete: [[site.id, "--type", "user", "--confirm"]],
		exclude: [[site.id, "--type", "user", "--confirm"]],
		"sales send": [[site.id]],
		"sales show": [[site.id], ["shop"]],
		"revenue send": [
			[
				"--site",
				"mm_x",
				"--provider",
				"stripe",
				"--object",
				"in_1",
				"--type",
				"payment",
				"--time",
				"2026-12-01T00:00:00Z",
				"--amount",
				"1",
				"--currency",
				"USD",
				"--test",
			],
		],
		"revenue states": [[site.id], ["shop", "--test"]],
		"revenue recompute": [[site.id], ["shop", "--confirm"]],
		"revenue list": [[site.id], ["shop", "--test"]],
		"query search-console": [
			["shop", "--from", "2026-03-08", "--to", "2026-03-08"],
		],
		"query overview": [[site.id], ["shop", "--interval", "day"]],
		"query live": [[site.id], ["shop", "--json"]],
		"query pages": [[site.id], ["shop", "--json"]],
		"query sources": [[site.id], ["shop", "--json"]],
		"query events": [[site.id], ["shop", "--json"]],
		"query visitors": [[site.id], ["shop", "--json"]],
		"query journey": [
			[site.id, "u-alice"],
			["shop", "u-alice", "--json"],
		],
		"query funnel": [
			[site.id, "join"],
			["shop", "join", "--json"],
		],
		"query traffic": [[site.id], ["shop", "--kind", "agent,bot", "--json"]],
		"query kinds": [[site.id], ["shop", "--kind", "agent,bot"]],
		"query buyer-paths": [[site.id], ["shop", "--range", "7d"]],
		"query purchase-time": [[site.id], ["shop", "--range", "7d"]],
		"query conversions": [[site.id], ["shop", "--by", "channel"]],
		"query revenue": [
			[site.id],
			["shop", "--by", "channel"],
			["shop", "--interval", "day"],
		],
		"privacy notice": [["shop", "--json"]],
		"privacy review": [["shop", "b".repeat(64), "--json"]],
		doctor: [[], ["--site", "shop"]],
		setup: [
			[
				"--directory",
				configDir,
				"--existing",
				"--claim",
				"--yes",
				"--slug",
				"setup",
				"--hostname",
				"setup.example",
				"--require-consent",
				"true",
			],
		],
		pull: [["--site", site.slug, join(configDir, "pulled.json")]],
		validate: [[configFiles.valid]],
		// One file names the fake's site and changes it, the other names no site.
		// The third holds a tracking plan the fake's stored one is not (#192).
		plan: [[configFiles.plan]],
		apply: [
			[configFiles.change],
			[configFiles.create],
			[configFiles.plan],
			[configFiles.prune, "--prune", "--confirm"],
		],
		schema: [[]],
		"actors list": [
			[site.id],
			["shop", "--range", "7d", "--identified", "true"],
		],
		"actors journey": [
			[site.id, "--user", "u-alice"],
			["shop", "--visitor", "0a".repeat(16), "--include-untrusted"],
		],
	};

	it("covers every command", () => {
		expect(Object.keys(USES).sort()).toEqual([...SHIPPED].sort());
		expect(
			REGISTRY.filter((spec) => !USES[spec.name]?.length).map(
				(spec) => spec.name,
			),
		).toEqual([]);
		process.stdout.write(
			`Surface parity (#71) · ${Object.values(USES).flat().length} loopback CLI invocations for ${REGISTRY.length} registered commands.\n`,
		);
	});

	it.each(REGISTRY.map((spec) => [spec.name, spec] as const))(
		"%s calls only the operations it lists, and every one of them",
		async (_name, spec: CommandSpec) => {
			const called = new Set<string>();
			for (const args of USES[spec.name] ?? []) {
				const before = api.requests.length;
				const code = await run([...spec.name.split(" "), ...args], {
					env: {
						METRICS_CSRF_TOKEN: randomUUID(),
						METRICS_SESSION_COOKIE: `mm_session=${randomUUID()}`,
						HOME: spec.name === "email setup" ? configDir : "/nonexistent",
						METRICS_URL: api.url,
						...(spec.name === "setup"
							? {
									METRICS_BOOTSTRAP_TOKEN: randomUUID(),
									METRICS_OWNER_EMAIL: "owner@example.test",
									METRICS_OWNER_PASSWORD: randomUUID(),
								}
							: { METRICS_API_KEY: fakeApiKey() }),
						METRICS_POLAR_TEST_WEBHOOK_SECRET: [
							"whsec",
							Buffer.from(randomUUID()).toString("base64"),
						].join("_"),
						METRICS_STRIPE_TEST_KEY: stripeKey,
						PLAUSIBLE_API_KEY: fakeApiKey(),
					},
					out: () => {},
					err: () => {},
					// What a command that reads standard input gets, such as identify.
					input: async () =>
						["delete", "exclude"].includes(spec.name)
							? "user-1"
							: spec.name === "search-console authorize"
								? JSON.stringify({
										type: "service_account",
										client_email: "service@project.iam.gserviceaccount.com",
										private_key: `-----BEGIN PRIVATE KEY-----${randomUUID()}`,
									})
								: spec.name === "sales send"
									? JSON.stringify({
											day: "2026-03-29",
											time_zone: "UTC",
											currency: "USD",
											sales: 1,
											refunds: 0,
											gross_minor: 32,
											refunded_minor: 0,
											revision: 1,
										})
									: spec.name.startsWith("funnels ")
										? JSON.stringify(funnel)
										: "198.51.100.7\nBrowser/1\n",
					stripeApiUrl: stripe.url,
				});
				expect(code, `${spec.name} ${args.join(" ")}`).toBe(
					spec.name === "plan" ? EXIT.pending : EXIT.ok,
				);
				for (const request of api.requests.slice(before)) {
					called.add(`${request.method} ${request.route}`);
				}
			}
			expect([...called].sort()).toEqual([...spec.operations].sort());
		},
	);
});

it("refuses an unconfirmed clear and invalid actor combinations before any request", async () => {
	for (const args of [
		["--user", "account", "--clear"],
		["--user", "x", "--visitor", "a".repeat(32)],
		["--visitor", "x"],
		["--user", "x", "--kind", "agent"],
		["--user", "x", "--kind", "bot", "--clear", "--confirm"],
	]) {
		let calls = 0;
		const code = await run(["traffic", "override", "shop", ...args], {
			env: { METRICS_URL: "http://127.0.0.1:1", METRICS_API_KEY: "unused" },
			out: () => {},
			err: () => {},
			fetch: async () => {
				calls++;
				throw Error();
			},
		});
		expect([code, calls]).toEqual([2, 0]);
	}
});
it("maps every documented site query to a command for #71", () => {
	const documented = Object.entries(openapi.paths)
		.filter(([path]) => path.startsWith("/v1/sites/{id}/query/"))
		.flatMap(([path, ops]) =>
			Object.keys(ops)
				.filter((key) =>
					["get", "post", "delete", "patch", "put"].includes(key),
				)
				.map((key) => `${key.toUpperCase()} ${path}`),
		);
	const registered = new Set<string>(
		REGISTRY.flatMap((spec) => spec.operations),
	);
	expect(documented.length).toBeGreaterThan(0);
	expect(documented.filter((op) => !registered.has(op))).toEqual([]);
});
