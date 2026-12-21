import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { MAINSTREAM_BROWSER_USER_AGENTS } from "./browser-user-agents.js";
import {
	CONSENT_REQUIRED,
	type ConfigProblem,
	findSecretPaths,
	looksLikeSecret,
	parseConfigText,
	SECRET_IN_FILE,
	SECRET_REF_NEEDED,
	secretRefSchema,
	validateConfig,
} from "./config.js";
import { emailSettingsSchema } from "./email-settings.js";
import {
	MAX_TRAFFIC_RULES,
	TOO_MANY_TRAFFIC_RULES,
	TRAFFIC_RULE_ACTION_REFUSAL,
	TRAFFIC_RULE_ADDRESS_RULE,
	TRAFFIC_RULE_ADDRESS_TOO_WIDE,
	TRAFFIC_RULE_MARKER_RULE,
	TRAFFIC_RULE_NAME_RULE,
	TRAFFIC_RULE_NAME_TAKEN,
	TRAFFIC_RULE_ONE_MATCH,
	TRAFFIC_RULE_USER_AGENT_BROWSER,
	TRAFFIC_RULE_USER_AGENT_RULE,
} from "./site.js";
import { MAX_PLAN_EVENTS } from "./tracking-plan.js";

/**
 * The config file's schema (#82). Every case says which path its problem is
 * at, and no message ever holds a value from the file.
 *
 * Values shaped like secrets are built at run time. The secret scan reads
 * every commit and has no allowlist, so no test holds one as a literal.
 */

const word = (bytes: number) =>
	randomBytes(bytes)
		.toString("base64")
		.replace(/[^A-Za-z0-9]/g, "")
		.slice(0, bytes);

const secrets = {
	apiKey: () =>
		["mmk", word(12).toLowerCase(), randomBytes(32).toString("base64url")].join(
			"_",
		),
	identifySecret: () => `mmis_${randomBytes(32).toString("base64url")}`,
	polarToken: () => ["polar", "oat", randomBytes(20).toString("hex")].join("_"),
	stripeSecret: () => ["sk", "live", word(24)].join("_"),
	stripeRestricted: () => ["rk", "test", word(24)].join("_"),
	stripeWebhook: () => ["whsec", word(32)].join("_"),
	privateKey: () =>
		[
			["-----BEGIN", "PRIVATE", "KEY-----"].join(" "),
			randomBytes(48).toString("base64"),
			["-----END", "PRIVATE", "KEY-----"].join(" "),
		].join("\n"),
	hexToken: () => randomBytes(32).toString("hex"),
	base64Token: () => `Ab1${randomBytes(33).toString("base64")}`,
};

/** A file as a person would write it, with every section filled in. */
function goodFile(): Record<string, unknown> {
	return {
		$schema: "./metrics.config.schema.json",
		version: 1,
		site: {
			slug: "acme-store-for-the-whole-family-2026",
			name: "Acme Store",
			hostnames: ["acme.example", "www.acme.example", "staging.acme.example"],
			time_zone: "America/Argentina/ComodRivadavia",
			base_currency: "EUR",
			settings: {
				excluded_paths: [
					"/admin/*",
					"/checkout/thank-you",
					"/account/settings/notifications/email-preferences",
				],
				allowed_params: ["ref_code", "campaign_variant_2026"],
				stale_after_minutes: 2880,
				site_events_per_minute: 6000,
				site_event_burst: 3000,
				address_events_per_minute: 600,
				address_event_burst: 300,
				max_event_names: 500,
				max_property_keys: 1000,
			},
		},
		privacy: { require_consent: false, respect_gpc: true },
		traffic: { declared_bots: "drop" },
		tracking_plan: {
			strict: true,
			page_properties: {
				section: { type: "string", description: "The part of the site." },
			},
			events: {
				signup: {
					description: "A person finished signing up.",
					properties: {
						plan: { type: "string", description: "The plan they chose." },
						seats: { type: "number", description: "How many seats." },
						trial: { type: "boolean", description: "Whether it is a trial." },
					},
				},
				"checkout started": { description: "A person opened the checkout." },
			},
		},
	};
}

function problemsOf(input: unknown): ConfigProblem[] {
	const result = validateConfig(input);
	return result.ok ? [] : result.problems;
}

function pathsOf(input: unknown): string[] {
	return problemsOf(input).map((problem) => problem.path);
}

/** The file with one change made at a path. */
function withValue(
	path: (string | number)[],
	value: unknown,
): Record<string, unknown> {
	const file = goodFile();
	let at: Record<string | number, unknown> = file;
	for (const part of path.slice(0, -1)) {
		at = at[part] as Record<string | number, unknown>;
	}
	const last = path[path.length - 1] as string | number;
	if (value === undefined) delete at[last];
	else at[last] = value;
	return file;
}

describe("the config file's schema (#82)", () => {
	it("takes a whole file, and the smallest one", () => {
		const result = validateConfig(goodFile());
		expect(result.problems).toEqual([]);
		expect(result.ok).toBe(true);
		const smallest = {
			version: 1,
			site: { slug: "acme" },
			privacy: { require_consent: false },
		};
		expect(validateConfig(smallest).ok).toBe(true);
	});

	it("needs version 1, a site and its slug", () => {
		expect(pathsOf(withValue(["version"], undefined))).toEqual(["version"]);
		expect(pathsOf(withValue(["version"], 2))).toEqual(["version"]);
		expect(pathsOf(withValue(["site"], undefined))).toEqual(["site"]);
		expect(pathsOf(withValue(["site", "slug"], undefined))).toEqual([
			"site.slug",
		]);
		expect(pathsOf(withValue(["site", "slug"], "Not A Slug"))).toEqual([
			"site.slug",
		]);
	});

	it("refuses a file that is not an object", () => {
		for (const input of [null, [], "text", 1]) {
			expect(pathsOf(input)).toEqual([""]);
		}
	});

	it("refuses a file without require_consent with one plain sentence", () => {
		for (const file of [
			withValue(["privacy", "require_consent"], undefined),
			withValue(["privacy", "require_consent"], null),
			withValue(["privacy"], undefined),
		]) {
			const problems = problemsOf(file);
			expect(problems).toHaveLength(1);
			expect(problems[0]?.message).toBe(CONSENT_REQUIRED);
		}
		expect(CONSENT_REQUIRED).toMatch(/^[A-Z][^:—]*\.$/u);
		expect(CONSENT_REQUIRED.split(". ")).toHaveLength(1);
		expect(CONSENT_REQUIRED).toContain("require_consent");
	});

	it("takes require_consent true now that the gate is built (#93)", () => {
		const checked = validateConfig(
			withValue(["privacy", "require_consent"], true),
		);
		expect(checked.ok).toBe(true);
		expect(problemsOf(withValue(["privacy", "require_consent"], true))).toEqual(
			[],
		);
	});

	it("takes respect_gpc as true or false only", () => {
		expect(
			validateConfig(withValue(["privacy", "respect_gpc"], false)).ok,
		).toBe(true);
		expect(pathsOf(withValue(["privacy", "respect_gpc"], "yes"))).toEqual([
			"privacy.respect_gpc",
		]);
	});

	it("takes the caps on distinct names and keys as whole numbers from 1 to 10000 (#180)", () => {
		for (const key of ["max_event_names", "max_property_keys"]) {
			for (const value of [1, 10_000]) {
				expect(
					validateConfig(withValue(["site", "settings", key], value)).ok,
					`${key} ${value}`,
				).toBe(true);
			}
			expect(pathsOf(withValue(["site", "settings", key], "500"))).toEqual([
				`site.settings.${key}`,
			]);
		}
	});

	it("refuses an unknown key in every section, by its path", () => {
		expect(pathsOf({ ...goodFile(), extra: 1 })).toEqual(["extra"]);
		expect(pathsOf(withValue(["site", "site_key"], "x"))).toEqual([
			"site.site_key",
		]);
		expect(pathsOf(withValue(["site", "settings", "colour"], "x"))).toEqual([
			"site.settings.colour",
		]);
		expect(pathsOf(withValue(["privacy", "banner"], true))).toEqual([
			"privacy.banner",
		]);
		// The privacy choices live in their own section, never in the settings.
		expect(
			pathsOf(withValue(["site", "settings", "require_consent"], false)),
		).toEqual(["site.settings.require_consent"]);
	});

	it("holds the site's fields to the limits of the site resource", () => {
		const cases: [(string | number)[], unknown, string][] = [
			[["site", "name"], "", "site.name"],
			[["site", "name"], "x".repeat(101), "site.name"],
			[["site", "hostnames"], [], "site.hostnames"],
			[["site", "hostnames", 1], "https://acme.example/", "site.hostnames[1]"],
			[
				["site", "hostnames"],
				Array.from({ length: 51 }, (_, i) => `h${i}.example`),
				"site.hostnames",
			],
			[["site", "time_zone"], "Mars/Olympus", "site.time_zone"],
			[["site", "base_currency"], "eur", "site.base_currency"],
			[
				["site", "settings", "excluded_paths"],
				Array.from({ length: 51 }, (_, i) => `/p${i}`),
				"site.settings.excluded_paths",
			],
			[
				["site", "settings", "excluded_paths", 0],
				`/${"a".repeat(200)}`,
				"site.settings.excluded_paths[0]",
			],
			[
				["site", "settings", "excluded_paths", 2],
				"admin",
				"site.settings.excluded_paths[2]",
			],
			[
				["site", "settings", "allowed_params"],
				Array.from({ length: 21 }, (_, i) => `p${i}`),
				"site.settings.allowed_params",
			],
			[
				["site", "settings", "allowed_params", 0],
				"gclid",
				"site.settings.allowed_params[0]",
			],
			[
				["site", "settings", "allowed_params", 1],
				"a".repeat(33),
				"site.settings.allowed_params[1]",
			],
			[
				["site", "settings", "stale_after_minutes"],
				4,
				"site.settings.stale_after_minutes",
			],
			[
				["site", "settings", "stale_after_minutes"],
				43_201,
				"site.settings.stale_after_minutes",
			],
			[
				["site", "settings", "stale_after_minutes"],
				60.5,
				"site.settings.stale_after_minutes",
			],
			[
				["site", "settings", "site_events_per_minute"],
				59,
				"site.settings.site_events_per_minute",
			],
			[
				["site", "settings", "address_event_burst"],
				3_601,
				"site.settings.address_event_burst",
			],
			// The caps on distinct names and keys (#180).
			[
				["site", "settings", "max_event_names"],
				0,
				"site.settings.max_event_names",
			],
			[
				["site", "settings", "max_event_names"],
				10_001,
				"site.settings.max_event_names",
			],
			[
				["site", "settings", "max_property_keys"],
				0,
				"site.settings.max_property_keys",
			],
			[
				["site", "settings", "max_property_keys"],
				2.5,
				"site.settings.max_property_keys",
			],
		];
		for (const [path, value, expected] of cases) {
			expect(pathsOf(withValue(path, value)), expected).toEqual([expected]);
		}
	});

	it("reports every problem at once, each with a plain sentence that holds no value", () => {
		const marker = "zz-marker-value";
		const file = withValue(["site", "slug"], marker.toUpperCase());
		(file.site as Record<string, unknown>).time_zone = marker;
		(file.site as Record<string, unknown>).hostnames = [`${marker}/path`];
		(file.privacy as Record<string, unknown>).respect_gpc = marker;
		const problems = problemsOf(file);
		expect(problems.map((p) => p.path).sort()).toEqual([
			"privacy.respect_gpc",
			"site.hostnames[0]",
			"site.slug",
			"site.time_zone",
		]);
		for (const problem of problems) {
			expect(problem.message).toMatch(/^[A-Z][^:—]*\.$/u);
			expect(problem.message.toLowerCase()).not.toContain(marker);
		}
	});

	it("reads JSON text and says only where it broke, never what it read", () => {
		const secret = secrets.stripeSecret();
		const result = parseConfigText(`{\n  "version": 1,\n  "x": ${secret}\n}`);
		expect(result.ok).toBe(false);
		const problems = result.ok ? [] : result.problems;
		expect(problems).toHaveLength(1);
		expect(problems[0]?.path).toBe("");
		expect(problems[0]?.message).toMatch(/^The file is not valid JSON\./);
		expect(JSON.stringify(problems)).not.toContain(secret);
		expect(parseConfigText(JSON.stringify(goodFile())).ok).toBe(true);
	});
});

it("checks Privacy funnel declarations against the plan in the file #405", () => {
	const file = {
		version: 1,
		site: { slug: "public" },
		privacy: { mode: "privacy", require_consent: false },
		funnels: [
			{ slug: "join", name: "Join", steps: [{ path: "/" }, { event: "join" }] },
		],
	};
	expect(validateConfig(file).ok).toBe(true);
	expect(pathsOf({ ...file, tracking_plan: { strict: false } })).toContain(
		"funnels[0].steps",
	);
	expect(
		pathsOf({
			...file,
			funnels: [
				{
					slug: "join",
					name: "Join",
					steps: [
						{ path: "/" },
						{ event: "join", filters: [{ key: "account", value: "private" }] },
					],
				},
			],
		}),
	).toContain("funnels[0].steps");
});
it("takes an explicit analytics mode, preserving omission and refusing incompatible Privacy settings #405", () => {
	const file = {
		version: 1,
		site: { slug: "test" },
		privacy: { require_consent: false },
	};
	const incompatible = {
		...file,
		privacy: { require_consent: false, mode: "privacy" },
		tracking_plan: {
			strict: false,
			events: {
				signup: {
					description: "Starts",
					properties: {
						account: { type: "string", description: "The account" },
					},
				},
			},
		},
	};
	expect(pathsOf(incompatible)).toContain("tracking_plan");
	for (const key of ["trait_keys", "traits_allow_email"]) {
		const site = {
			...file.site,
			settings: { [key]: key === "trait_keys" ? ["plan"] : true },
		};
		expect(
			pathsOf({
				...file,
				site,
				privacy: { require_consent: false, mode: "privacy" },
			}),
		).toEqual([`site.settings.${key}`]);
	}
	const checked = validateConfig(file);
	expect(checked.ok && checked.config.privacy).toEqual({
		require_consent: false,
	});
	for (const mode of ["privacy", "extended"])
		expect(
			validateConfig({ ...file, privacy: { ...file.privacy, mode } }).ok,
		).toBe(true);
	expect(
		pathsOf({ ...file, privacy: { ...file.privacy, mode: "unknown" } }),
	).toEqual(["privacy.mode"]);
	expect(
		pathsOf({ ...goodFile(), privacy: { ...file.privacy, mode: "privacy" } }),
	).toContain("site.settings.allowed_params");
	expect(
		validateConfig({
			...file,
			privacy: { ...file.privacy, mode: "privacy" },
			stripe: { account_id_from: "none" },
		}).ok,
	).toBe(false);
});

describe("secrets in the file (#82)", () => {
	it("knows the shapes of a key of this tool, a payment provider's keys, a private key and a long random token", () => {
		for (const [name, make] of Object.entries(secrets)) {
			expect(looksLikeSecret(make()), name).toBe(true);
			// Inside other text too, such as a pasted line.
			if (name !== "hexToken" && name !== "base64Token") {
				expect(looksLikeSecret(`key ${make()} here`), name).toBe(true);
			}
		}
	});

	it("does not fire on the host names, paths, parameter names and other strings of a normal file", () => {
		expect(findSecretPaths(goodFile())).toEqual([]);
		for (const value of [
			"acme.example",
			"xn--bcher-kva.example",
			"/admin/*",
			"/blog/2026/how-we-measured-our-launch-week/*",
			"campaign_variant_2026",
			"America/Argentina/ComodRivadavia",
			"Acme Store for the Whole Family 2026",
			"a-very-long-slug-for-the-shop-of-the-family-2026",
			"./metrics.config.schema.json",
			"https://acme.example/metrics.config.schema.json",
			"METRICS_STRIPE_SECRET_KEY",
			"sk_public_example",
		]) {
			expect(looksLikeSecret(value), value).toBe(false);
		}
	});

	it("refuses a file with a secret-shaped value by its path, and never prints the value", () => {
		for (const make of Object.values(secrets)) {
			const secret = make();
			const file = withValue(["site", "name"], secret);
			const problems = problemsOf(file);
			expect(problems).toContainEqual({
				path: "site.name",
				message: SECRET_IN_FILE,
			});
			expect(JSON.stringify(problems)).not.toContain(secret);
		}
		// Anywhere in the file, an unknown key or a list included.
		const deep = withValue(["site", "settings", "excluded_paths", 1], "/ok");
		(deep as Record<string, unknown>).notes = ["fine", secrets.stripeWebhook()];
		expect(problemsOf(deep)).toContainEqual({
			path: "notes[1]",
			message: SECRET_IN_FILE,
		});
		expect(SECRET_IN_FILE).toMatch(/^[A-Z][^:—]*\.$/u);
	});

	it("never prints a key of the file that is shaped like a secret", () => {
		const secret = secrets.apiKey();
		const file = { ...goodFile(), [secret]: true };
		const problems = problemsOf(file);
		expect(problems.length).toBeGreaterThan(0);
		expect(JSON.stringify(problems)).not.toContain(secret);
	});
});

describe("an environment variable in place of a secret (#82)", () => {
	const section = z.object({ api_key: secretRefSchema() }).strict();

	it("takes the name of an environment variable", () => {
		expect(section.safeParse({ api_key: { env: "STRIPE_KEY" } }).success).toBe(
			true,
		);
		expect(section.safeParse({ api_key: { env: "_X1" } }).success).toBe(true);
	});

	it("refuses a string with a sentence that says to use an environment variable", () => {
		const parsed = section.safeParse({ api_key: "anything" });
		expect(parsed.success).toBe(false);
		expect(parsed.error?.issues[0]?.message).toBe(SECRET_REF_NEEDED);
		expect(SECRET_REF_NEEDED).toMatch(/environment variable/);
		expect(SECRET_REF_NEEDED).toMatch(/^[A-Z][^:—]*\.$/u);
	});

	it("refuses a name that is not one and any other key", () => {
		for (const value of [
			{ env: "lower" },
			{ env: "1X" },
			{ env: "A-B" },
			{ env: "" },
			{ env: "A".repeat(129) },
			{ env: "A", value: "x" },
			{},
		]) {
			expect(
				section.safeParse({ api_key: value }).success,
				JSON.stringify(value),
			).toBe(false);
		}
	});
});

describe("the tracking plan section (#192)", () => {
	it("takes a plan with strict mode, page properties and events", () => {
		const result = validateConfig(goodFile());
		expect(result.problems).toEqual([]);
		expect(result.ok && result.config.tracking_plan?.strict).toBe(true);
		// Both parts may be left out, and then declare nothing.
		expect(
			validateConfig(withValue(["tracking_plan"], { strict: false })).ok,
		).toBe(true);
		// The section itself may be left out, and then the site's plan is left alone.
		expect(validateConfig(withValue(["tracking_plan"], undefined)).ok).toBe(
			true,
		);
	});

	it("needs strict to be set, with a plain sentence", () => {
		const problems = problemsOf(
			withValue(["tracking_plan", "strict"], undefined),
		);
		expect(problems).toHaveLength(1);
		expect(problems[0]?.path).toBe("tracking_plan.strict");
		expect(problems[0]?.message).toMatch(/^[A-Z][^:—]*\.$/u);
		expect(pathsOf(withValue(["tracking_plan", "strict"], "yes"))).toEqual([
			"tracking_plan.strict",
		]);
	});

	it("needs a description on every event and property, and a type from three", () => {
		expect(
			pathsOf(
				withValue(
					["tracking_plan", "events", "signup", "description"],
					undefined,
				),
			),
		).toEqual(["tracking_plan.events.signup.description"]);
		expect(
			pathsOf(
				withValue(
					["tracking_plan", "page_properties", "section", "description"],
					"",
				),
			),
		).toEqual(["tracking_plan.page_properties.section.description"]);
		expect(
			pathsOf(
				withValue(
					["tracking_plan", "events", "signup", "properties", "plan", "type"],
					"date",
				),
			),
		).toEqual(["tracking_plan.events.signup.properties.plan.type"]);
		expect(
			pathsOf(
				withValue(
					["tracking_plan", "events", "signup", "description"],
					"x".repeat(501),
				),
			),
		).toEqual(["tracking_plan.events.signup.description"]);
		expect(
			pathsOf(
				withValue(
					["tracking_plan", "events", "signup", "description"],
					"Two\nlines.",
				),
			),
		).toEqual(["tracking_plan.events.signup.description"]);
	});

	it("refuses an unknown key in the plan, an event or a property", () => {
		expect(pathsOf(withValue(["tracking_plan", "mode"], "strict"))).toEqual([
			"tracking_plan.mode",
		]);
		expect(
			pathsOf(withValue(["tracking_plan", "events", "signup", "props"], {})),
		).toEqual(["tracking_plan.events.signup.props"]);
		expect(
			pathsOf(
				withValue(
					["tracking_plan", "page_properties", "section", "required"],
					true,
				),
			),
		).toEqual(["tracking_plan.page_properties.section.required"]);
	});

	it("holds names and keys to the rules of ingest, and counts to its limits", () => {
		const events = (entries: [string, unknown][]) =>
			withValue(["tracking_plan", "events"], Object.fromEntries(entries));
		const one = { description: "An event." };
		expect(pathsOf(events([["x".repeat(120), one]]))).toEqual([]);
		expect(pathsOf(events([["x".repeat(121), one]]))).toEqual([
			`tracking_plan.events[${JSON.stringify(`${"x".repeat(64)}...`)}]`,
		]);
		expect(pathsOf(events([["", one]]))).toEqual(['tracking_plan.events[""]']);
		expect(pathsOf(events([["a\u0001b", one]]))).toHaveLength(1);
		const many = Array.from(
			{ length: MAX_PLAN_EVENTS + 1 },
			(_, i) => [`event_${i}`, one] as [string, unknown],
		);
		expect(pathsOf(events(many))).toEqual(["tracking_plan.events"]);
		expect(pathsOf(events(many.slice(1)))).toEqual([]);
		const property = { type: "number", description: "A number." };
		const props = (count: number) =>
			Object.fromEntries(
				Array.from({ length: count }, (_, i) => [`k${i}`, property]),
			);
		expect(
			pathsOf(withValue(["tracking_plan", "page_properties"], props(30))),
		).toEqual([]);
		expect(
			pathsOf(withValue(["tracking_plan", "page_properties"], props(31))),
		).toEqual(["tracking_plan.page_properties"]);
		expect(
			pathsOf(
				withValue(
					["tracking_plan", "events", "signup", "properties"],
					props(31),
				),
			),
		).toEqual(["tracking_plan.events.signup.properties"]);
		expect(
			pathsOf(
				withValue(["tracking_plan", "page_properties"], {
					["k".repeat(65)]: property,
				}),
			),
		).toHaveLength(1);
	});

	it("never puts a value from the plan in a sentence", () => {
		const marker = `marker${randomBytes(4).toString("hex")}`;
		const problems = problemsOf(
			withValue(["tracking_plan", "events"], {
				signup: { description: `${marker}\u0007`, properties: { a: 1 } },
			}),
		);
		expect(problems.length).toBeGreaterThan(0);
		for (const problem of problems) {
			expect(problem.message).not.toContain(marker);
		}
	});
});

describe("the traffic section (#57)", () => {
	it("takes declared_bots as count, drop or keep, and leaves it out when absent", () => {
		for (const mode of ["count", "drop", "keep"]) {
			expect(problemsOf(withValue(["traffic", "declared_bots"], mode))).toEqual(
				[],
			);
		}
		expect(problemsOf(withValue(["traffic"], undefined))).toEqual([]);
		expect(problemsOf(withValue(["traffic"], {}))).toEqual([]);
	});

	it("refuses any other mode and any other key, by its path and with no value", () => {
		const marker = "block-them-all";
		expect(problemsOf(withValue(["traffic", "declared_bots"], marker))).toEqual(
			[
				{
					path: "traffic.declared_bots",
					message: "This value is not one of the values allowed here.",
				},
			],
		);
		expect(pathsOf(withValue(["traffic", "blocklist"], []))).toEqual([
			"traffic.blocklist",
		]);
		expect(pathsOf(withValue(["traffic"], "count"))).toEqual(["traffic"]);
		// The setting lives in the traffic section, never in the settings.
		expect(
			pathsOf(withValue(["site", "settings", "declared_bots"], "count")),
		).toEqual(["site.settings.declared_bots"]);
	});
});

describe("the stripe section (#36)", () => {
	it("takes each place of the account id, the site tag, and an empty section", () => {
		for (const section of [
			{},
			{ account_id_from: "none" },
			{ account_id_from: "client_reference_id" },
			{ account_id_from: "checkout_metadata", account_id_key: "account_id" },
			{
				account_id_from: "subscription_metadata",
				account_id_key: "account_id",
			},
			{ require_site_tag: true },
			{ products: ["prod_plan", "price_1Abc"] },
			{ products: [] },
		]) {
			expect(
				problemsOf(withValue(["stripe"], section)),
				JSON.stringify(section),
			).toEqual([]);
		}
		expect(problemsOf(withValue(["stripe"], undefined))).toEqual([]);
	});

	it("needs a key with subscription metadata, as with checkout metadata (#264)", () => {
		expect(
			pathsOf(
				withValue(["stripe"], { account_id_from: "subscription_metadata" }),
			),
		).toEqual(["stripe.account_id_key"]);
	});

	it("refuses products on a site that requires the tag, where they could mean nothing (review of #264)", () => {
		expect(
			pathsOf(
				withValue(["stripe"], {
					require_site_tag: true,
					products: ["prod_plan"],
				}),
			),
		).toEqual(["stripe.products"]);
	});

	it("holds products to Stripe ids, at most 50 and no repeats (#264)", () => {
		for (const products of [
			["prod plan"],
			["<b>"],
			[""],
			Array.from({ length: 51 }, (_, i) => `prod_${i}`),
			["prod_a", "prod_a"],
			"prod_a",
		]) {
			const paths = pathsOf(withValue(["stripe"], { products }));
			const label = JSON.stringify(products).slice(0, 40);
			expect(paths.length, label).toBeGreaterThan(0);
			for (const path of paths) {
				expect(path.startsWith("stripe.products"), label).toBe(true);
			}
		}
	});

	it("needs a key with checkout metadata and refuses one with anything else", () => {
		expect(
			pathsOf(withValue(["stripe"], { account_id_from: "checkout_metadata" })),
		).toEqual(["stripe.account_id_key"]);
		expect(
			pathsOf(
				withValue(["stripe"], {
					account_id_from: "client_reference_id",
					account_id_key: "account_id",
				}),
			),
		).toEqual(["stripe.account_id_key"]);
	});

	it("holds the key to Stripe's 40 characters and this tool's characters, and keeps the keys it reads for itself", () => {
		for (const key of [
			"x".repeat(41),
			"",
			"a[b]",
			"<b>",
			"mm_site",
			"mm_visitor_id",
		]) {
			expect(
				pathsOf(
					withValue(["stripe"], {
						account_id_from: "checkout_metadata",
						account_id_key: key,
					}),
				),
				key,
			).toEqual(["stripe.account_id_key"]);
		}
	});

	it("refuses an unknown key and a secret, by its path and with no value", () => {
		expect(pathsOf(withValue(["stripe"], { prices: [] }))).toEqual([
			"stripe.prices",
		]);
		const marker = ["sk", "live", "x".repeat(24)].join("_");
		const problems = problemsOf(
			withValue(["stripe"], {
				account_id_from: "checkout_metadata",
				account_id_key: marker,
			}),
		);
		expect(problems.length).toBeGreaterThan(0);
		for (const problem of problems)
			expect(problem.message).not.toContain(marker);
	});
});

describe("the traffic rules (#114)", () => {
	const RULES = [
		{ name: "uptime-monitor", action: "internal", user_agent: "my-pinger" },
		{ name: "office", action: "internal", address: "203.0.113.0/24" },
		{ name: "office-v6", action: "internal", address: "2001:db8::/48" },
		{ name: "one-laptop", action: "internal", address: "198.51.100.7" },
		{ name: "e2e", action: "internal", marker: "e2e_Run-1" },
	];
	const withRules = (rules: unknown) => withValue(["traffic", "rules"], rules);
	const withRule = (rule: Record<string, unknown>) =>
		withRules([{ name: "r", action: "internal", ...rule }]);

	it("takes a rule on a user agent token, on an address or range, and on a marker", () => {
		expect(problemsOf(withRules(RULES))).toEqual([]);
		expect(problemsOf(withRules([]))).toEqual([]);
	});

	it("refuses a malformed range with one sentence that holds no value", () => {
		for (const address of [
			"203.0.113.0/33",
			"203.0.113.0/0",
			"::/0",
			"203.0.113.0/",
			"203.0.113.0/24/1",
			"203.0.113",
			"example.com",
			"203.0.113.0-203.0.113.9",
			"2001:db8::/129",
			` ${"1".repeat(80)}`,
		]) {
			expect(problemsOf(withRule({ address }))).toEqual([
				{
					path: "traffic.rules[0].address",
					message: TRAFFIC_RULE_ADDRESS_RULE,
				},
			]);
		}
	});

	it("permits only less trusted kinds from public traffic (#255)", () => {
		for (const [matcher, allowed] of [
			[{ user_agent: "my-pinger" }, ["internal", "bot", "crawler"]],
			[{ address: "203.0.113.7" }, ["internal", "bot", "crawler"]],
			[{ marker: "e2e" }, ["internal", "bot"]],
			[
				{ server_marker: "e2e" },
				["internal", "bot", "crawler", "agent", "person"],
			],
		] as const) {
			for (const action of [
				"internal",
				"person",
				"agent",
				"bot",
				"crawler",
				"keep",
				"",
			]) {
				expect(
					problemsOf(withRule({ ...matcher, action })),
					JSON.stringify({ matcher, action }),
				).toEqual(
					(allowed as readonly string[]).includes(action)
						? []
						: [
								{
									path: "traffic.rules[0].action",
									message: TRAFFIC_RULE_ACTION_REFUSAL,
								},
							],
				);
			}
		}
		expect(
			problemsOf(withRule({ marker: "e2e", server_marker: "e2e" })),
		).toHaveLength(1);
		expect(problemsOf(withRule({ server_marker: "bad value" }))).toHaveLength(
			1,
		);
	});
	it("needs exactly one of user_agent, address and marker", () => {
		expect(problemsOf(withRule({}))).toEqual([
			{ path: "traffic.rules[0]", message: TRAFFIC_RULE_ONE_MATCH },
		]);
		expect(
			problemsOf(withRule({ user_agent: "my-pinger", marker: "e2e" })),
		).toEqual([{ path: "traffic.rules[0]", message: TRAFFIC_RULE_ONE_MATCH }]);
	});

	it("refuses a short, long or unprintable user agent token, and one with a space at an end", () => {
		for (const user_agent of [
			"ab",
			"x".repeat(129),
			" my-pinger",
			"my-pinger ",
			"bot\u0000",
			"p\u00efnger",
		]) {
			expect(problemsOf(withRule({ user_agent }))).toEqual([
				{
					path: "traffic.rules[0].user_agent",
					message: TRAFFIC_RULE_USER_AGENT_RULE,
				},
			]);
		}
		expect(problemsOf(withRule({ user_agent: "Better Uptime Bot" }))).toEqual(
			[],
		);
	});

	it("refuses a marker that is empty, too long or holds other characters", () => {
		for (const marker of ["", "x".repeat(65), "e2e run", "e2e/1", "\u00e9"]) {
			expect(problemsOf(withRule({ marker }))).toEqual([
				{ path: "traffic.rules[0].marker", message: TRAFFIC_RULE_MARKER_RULE },
			]);
		}
	});

	it("refuses a bad or repeated name, and more rules than the cap", () => {
		for (const name of ["", "-a", "a-", "Office", "of fice", "x".repeat(49)]) {
			expect(problemsOf(withRule({ name, marker: "m" }))).toEqual([
				{ path: "traffic.rules[0].name", message: TRAFFIC_RULE_NAME_RULE },
			]);
		}
		expect(
			problemsOf(
				withRules([
					{ name: "same", action: "internal", marker: "a" },
					{ name: "same", action: "internal", marker: "b" },
				]),
			),
		).toEqual([
			{ path: "traffic.rules[1].name", message: TRAFFIC_RULE_NAME_TAKEN },
		]);
		const many = Array.from({ length: MAX_TRAFFIC_RULES + 1 }, (_, i) => ({
			name: `r${i}`,
			action: "internal",
			marker: `m${i}`,
		}));
		expect(problemsOf(withRules(many))).toEqual([
			{ path: "traffic.rules", message: TOO_MANY_TRAFFIC_RULES },
		]);
		expect(problemsOf(withRules(many.slice(1)))).toEqual([]);
	});

	it("refuses another key on a rule, and rules in the settings", () => {
		expect(pathsOf(withRule({ marker: "m", kind: "bot" }))).toEqual([
			"traffic.rules[0].kind",
		]);
		expect(
			pathsOf(withValue(["site", "settings", "traffic_rules"], RULES)),
		).toEqual(["site.settings.traffic_rules"]);
	});

	it("never puts a value from the file in a sentence", () => {
		const planted = "zz-planted-value-zz";
		const problems = [
			...problemsOf(withRule({ address: planted })),
			...problemsOf(withRule({ user_agent: `${planted}\u0001` })),
			...problemsOf(withRule({ marker: `${planted}!` })),
			...problemsOf(withRule({ action: planted, marker: "m" })),
			...problemsOf(withRule({ name: `${planted}!`, marker: "m" })),
		];
		expect(problems.length).toBe(5);
		for (const problem of problems) {
			expect(problem.message).not.toContain(planted);
			expect(problem.message).toMatch(/^[A-Z][^:\u2014]*\.$/u);
		}
	});
});

describe("the traffic rules that would hide ordinary visitors (#114, review)", () => {
	const withRule = (rule: Record<string, unknown>) =>
		withValue(
			["traffic", "rules"],
			[{ name: "r", action: "internal", ...rule }],
		);

	it("refuses a user agent token that an ordinary browser's user agent holds", () => {
		for (const user_agent of [
			"Mozilla",
			"mozilla",
			"5.0",
			"AppleWebKit",
			"Chrome",
			"Safari",
			"like Gecko",
			"Mobile",
			"Windows NT",
			"Firefox",
			"Instagram",
		]) {
			expect(problemsOf(withRule({ user_agent })), user_agent).toEqual([
				{
					path: "traffic.rules[0].user_agent",
					message: TRAFFIC_RULE_USER_AGENT_BROWSER,
				},
			]);
		}
		expect(TRAFFIC_RULE_USER_AGENT_BROWSER).toMatch(/^[A-Z][^:\u2014]*\.$/u);
	});

	it("still takes a tool's own token, and refuses none that the list does not hold", () => {
		for (const user_agent of [
			"molted-pinger",
			"k6/",
			"Better Uptime Bot",
			"HeadlessChromeX",
			"curl",
		]) {
			expect(problemsOf(withRule({ user_agent })), user_agent).toEqual([]);
		}
		expect(MAINSTREAM_BROWSER_USER_AGENTS.length).toBeGreaterThan(30);
	});

	it("refuses a range wider than /8 for IPv4 or /16 for IPv6, which two halves of the internet used to pass", () => {
		for (const address of [
			"0.0.0.0/1",
			"128.0.0.0/1",
			"10.0.0.0/7",
			"64.0.0.0/2",
			"::/1",
			"8000::/1",
			"2000::/3",
			"2001::/15",
		]) {
			expect(problemsOf(withRule({ address })), address).toEqual([
				{
					path: "traffic.rules[0].address",
					message: TRAFFIC_RULE_ADDRESS_TOO_WIDE,
				},
			]);
		}
		for (const address of [
			"10.0.0.0/8",
			"192.168.0.0/16",
			"203.0.113.7",
			"2001::/16",
			"fd12:3456:789a::/48",
			"2001:db8::1",
		]) {
			expect(problemsOf(withRule({ address })), address).toEqual([]);
		}
	});
});

describe("the browser tokens in any version (#114, recheck)", () => {
	const withRule = (rule: Record<string, unknown>) =>
		withValue(
			["traffic", "rules"],
			[{ name: "r", action: "internal", ...rule }],
		);

	it("refuses a token shaped like a version or a release of a listed browser, and the platforms the list lacked", () => {
		for (const user_agent of [
			"Chrome/141.0.0.0",
			"Firefox/145.0",
			"rv:145.0",
			"Firefox/140.0",
			"Edg/142.0.0.0",
			"Version/18.6",
			"Android 14",
			"iPhone OS 17_6",
			"CrOS",
			"Windows NT 6.1",
			"Xbox",
			"Edge",
			"Fedora",
		]) {
			expect(problemsOf(withRule({ user_agent })), user_agent).toEqual([
				{
					path: "traffic.rules[0].user_agent",
					message: TRAFFIC_RULE_USER_AGENT_BROWSER,
				},
			]);
		}
	});

	it("refuses Playwright's own HeadlessChrome, and the sentence says what to use for a site's own tests (recheck)", () => {
		for (const user_agent of ["HeadlessChrome", "HeadlessChrome/120"]) {
			expect(problemsOf(withRule({ user_agent })), user_agent).toEqual([
				{
					path: "traffic.rules[0].user_agent",
					message: TRAFFIC_RULE_USER_AGENT_BROWSER,
				},
			]);
		}
		expect(TRAFFIC_RULE_USER_AGENT_BROWSER).toContain("automation");
		expect(TRAFFIC_RULE_USER_AGENT_BROWSER).toContain("marker");
		expect(TRAFFIC_RULE_USER_AGENT_BROWSER).toMatch(/^[A-Z][^:\u2014]*\.$/u);
	});

	it("still takes a real tool's token, a version in it included", () => {
		for (const user_agent of [
			"molted-pinger",
			"UptimeRobot",
			"acme-monitor/2.1",
			"acme-monitor/2.1.7",
			"k6/0.45",
		]) {
			expect(problemsOf(withRule({ user_agent })), user_agent).toEqual([]);
		}
	});
});

describe("funnel definitions", () => {
	const steps = [
		{ path: "/shop/*" },
		{
			event: "checkout",
			filters: [
				{ key: "plan", value: "pro" },
				{ key: "paid", value: true },
				{ key: "qty", value: 2 },
			],
		},
	];
	const funnel = { slug: "shop", name: "Shop", steps };
	const check = (changes: Record<string, unknown>) =>
		pathsOf({ ...goodFile(), funnels: [{ ...funnel, ...changes }] });
	it("accepts a funnel with typed filters, two to eight steps and a window up to 90 days", () => {
		expect(check({})).toEqual([]);
		expect(check({ window_days: 1 })).toEqual([]);
		expect(
			check({ steps: Array(4).fill(steps).flat(), window_days: 90 }),
		).toEqual([]);
	});
	for (const size of [1, 9])
		it(`refuses a funnel with ${size} steps`, () => {
			expect(
				check({ steps: Array(size).fill({ event: "signup" }) }),
			).not.toEqual([]);
		});
	for (const days of [0, 1.5, 91])
		it(`refuses a funnel window of ${days} days`, () => {
			expect(check({ window_days: days })).not.toEqual([]);
		});
	it("refuses ambiguous, unknown or unusable funnel steps and duplicate slugs", () => {
		for (const step of [
			{},
			{ event: "" },
			{ event: "foo", path: "/foo" },
			{ path: "/a/*/b" },
			{ event: "x", extra: true },
			{ path: "/", filters: [{ key: "plan", value: null }] },
			{
				event: "y",
				filters: [
					{ key: "x", value: 1 },
					{ key: "x", value: true },
				],
			},
			{ event: "z", filters: [{ key: "__proto__", value: 1 }] },
		]) {
			expect(check({ steps: [steps[0], step] })).not.toEqual([]);
		}
		expect(check({ slug: "bad slug" })).not.toEqual([]);
		expect(check({ name: " " })).not.toEqual([]);
		expect(pathsOf({ ...goodFile(), funnels: [funnel, funnel] })).toEqual([
			"funnels",
		]);
	});
});

it("keeps purpose optional and the primary independent of config ownership (#560)", () => {
	const check = (purpose: unknown, primary_funnel: unknown) =>
		validateConfig({
			...goodFile(),
			site: { slug: "shop", settings: { primary_funnel } },
			funnels: [
				{
					slug: "join",
					name: "Join",
					purpose,
					steps: [{ path: "/" }, { event: "signup" }],
				},
			],
		}).ok;
	for (const purpose of [
		"signup",
		"activation",
		"purchase",
		"engagement",
		"custom",
		undefined,
	])
		expect(check(purpose, "manual-journey")).toBe(true);
	expect(check(undefined, null)).toBe(true);
	for (const purpose of ["Signup", "generic", null, true])
		expect(check(purpose, "join")).toBe(false);
	for (const primary of ["", "bad slug", "join--now", [], true])
		expect(check("signup", primary)).toBe(false);
});

it("pull #92 accepts a revision only in the config funnel and only as a UUID", () => {
	const file = goodFile();
	const funnel = {
		slug: "join",
		name: "Join",
		steps: [{ event: "start" }, { event: "end" }],
	};
	const check = (adopt_revision: unknown) =>
		validateConfig({ ...file, funnels: [{ ...funnel, adopt_revision }] }).ok;
	expect(check(randomUUID())).toBe(true);
	expect(check("changed")).toBe(false);
	expect(check(true)).toBe(false);
});
it("only accepts explicit public Search Console properties for a listed host (#445)", () => {
	const check = (property: string, coverage = "url_prefix") =>
		validateConfig({
			version: 1,
			site: {
				slug: "studio",
				hostnames: ["first.test"],
				settings: { search_console: { property, coverage } },
			},
			privacy: { require_consent: true },
		}).ok;
	expect(check("https://first.test/docs/")).toBe(true);
	expect(check("sc-domain:first.test", "domain_and_children")).toBe(true);
	for (const value of [
		"https://first.test/docs",
		"https://other.test/",
		"sc-domain:first.test",
		"https://first.test/?token=oops",
		"https://first.test/a/../",
		"https://first.test:443/",
		"https://first.test/%2f/",
		"https://first.test/a\nb/",
		"https://first.test/#frag",
	])
		expect(check(value)).toBe(false);
});
it("accepts bounded Search refresh schedules (#446)", () => {
	const check = (refresh_days: number, schedule = "daily") =>
		validateConfig({
			version: 1,
			site: {
				slug: "studio",
				settings: {
					search_console: {
						property: "https://first.test/",
						coverage: "url_prefix",
						schedule,
						refresh_days,
					},
				},
			},
			privacy: { require_consent: true },
		}).ok;
	expect(check(7)).toBe(true);
	expect(check(8)).toBe(false);
	expect(check(1, "hourly")).toBe(false);
});
it("accepts opt-in email by recipient ID and refuses addresses and Privacy sales", () => {
	const recipients = ["df20098a-72b6-4064-8fd1-bbc1a354c109"];
	const file = {
		version: 1,
		site: { slug: "studio" },
		privacy: { mode: "privacy", require_consent: true },
		email: { recipients, digest: true },
	};
	expect(pathsOf(file)).toEqual([]);
	expect(
		pathsOf({ ...file, email: { recipients: ["owner@example.test"] } }),
	).not.toEqual([]);
	expect(pathsOf({ ...file, email: { recipients, sales: "first" } })).toEqual([
		"email",
	]);
});
it("accepts a digest weekday and delivery mode with a recipient grant (#26)", () => {
	const file = goodFile();
	const settings = (digest_weekday: number, digest_mode: string) =>
		pathsOf({
			...file,
			email: {
				recipients: [randomUUID()],
				digest: true,
				digest_weekday,
				digest_mode,
			},
		});
	expect(settings(7, "per_site")).toEqual([]);
	expect(settings(1, "combined")).toEqual([]);
	expect(settings(0, "combined")).toEqual(["email.digest_weekday"]);
	expect(settings(8, "combined")).toEqual(["email.digest_weekday"]);
	expect(settings(1, "all")).toEqual(["email.digest_mode"]);
});
it("keeps both digest highlights off until explicitly selected (#452)", () => {
	const recipients = [randomUUID()];
	const settings = emailSettingsSchema.parse({ recipients, digest: true });
	expect(settings).toMatchObject({
		digest_weekday: 1,
		digest_mode: "combined",
		digest_search: false,
		digest_changes: false,
	});
	expect(
		pathsOf({
			...goodFile(),
			email: { ...settings, digest_search: true, digest_changes: true },
		}),
	).toEqual([]);
	expect(
		pathsOf({ ...goodFile(), email: { ...settings, digest_search: "yes" } }),
	).toEqual(["email.digest_search"]);
});
it("rejects test sale mail in Privacy and accepts explicit Extended test grants", () => {
	const recipients = ["df20098a-72b6-4064-8fd1-bbc1a354c109"];
	const file = {
		version: 1,
		site: { slug: "studio" },
		privacy: { mode: "privacy", require_consent: true },
	};
	expect(pathsOf({ ...file, email: { recipients, sales_test: true } })).toEqual(
		["email"],
	);
	expect(
		pathsOf({
			...file,
			privacy: { mode: "extended", require_consent: true },
			email: { recipients, sales: "first", sales_test: true },
		}),
	).toEqual([]);
});
it("bounds the silence window and threshold and supplies safe defaults", () => {
	const file = {
		version: 1,
		site: { slug: "studio" },
		privacy: { require_consent: true },
		email: { recipients: [], silence: true },
	};
	const result = validateConfig(file);
	if (!result.ok) throw Error("Expected valid setup");
	expect(result.config.email).toMatchObject({
		silence_window_minutes: 120,
		silence_threshold: 5,
	});
	for (const setting of [
		{ silence_window_minutes: 0 },
		{ silence_window_minutes: 1441 },
		{ silence_threshold: 0 },
		{ silence_threshold: 10001 },
	])
		expect(
			pathsOf({ ...file, email: { ...file.email, ...setting } }),
		).not.toEqual([]);
});

it("only accepts 1 to 120 whole months of retention", () => {
	const path = ["site", "settings", "retention_months"];
	for (const value of [1, 24, 120])
		expect(pathsOf(withValue(path, value))).toEqual([]);
	for (const value of [0, 121, 1.5, null, "12", true])
		expect
			.soft(pathsOf(withValue(path, value)))
			.toEqual(["site.settings.retention_months"]);
});
