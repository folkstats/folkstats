import { z } from "zod";
import { emailSettingsSchema } from "./email-settings.js";
import { funnelListSchema } from "./funnel.js";
import { polarSettingsSchema } from "./polar.js";
import { privacyPlanAllowed } from "./privacy.js";
import { privacyFunnelAllowed } from "./privacy-funnel.js";
import { searchPropertyHost } from "./search-console.js";
import {
	analyticsModeSchema,
	botModeSchema,
	botThresholdsSchema,
	currencySchema,
	DECLARED_BOT_MODES,
	DECLARED_BOTS_TEXT,
	DEFAULT_DECLARED_BOTS,
	DEFAULT_RESPECT_GPC,
	defaultKindsSchema,
	hostnamesSchema,
	incompatiblePrivacySettings,
	PRIVACY_SETTINGS_REFUSAL,
	REQUIRE_CONSENT_TEXT,
	RESPECT_GPC_TEXT,
	siteNameSchema,
	siteSettingsShape,
	siteSlugSchema,
	TRAFFIC_RULES_TEXT,
	timeZoneSchema,
	trafficRulesSettingSchema,
} from "./site.js";
import { STRIPE_SETTINGS_TEXT, stripeSettingsSchema } from "./stripe.js";
import { trackingPlanShape } from "./tracking-plan.js";

/**
 * `metrics.config.json`, the config file (#82). It sits in the customer's
 * repository and declares exactly one site, named by its slug, so an agent
 * can set the site up from the repository. `validate` checks it with no
 * server, and `apply` makes the site match what it declares.
 *
 * The site's fields are the site resource's own, built from the schemas in
 * `site.ts`, which the server's routes use too, so the file and the API
 * cannot disagree about names, types or limits. The privacy choices live in
 * their own section, because a person makes them, and `require_consent` has
 * no default.
 *
 * Later sections have their names reserved now, so the issues that build
 * them know where they go. Each is refused with one sentence that names its
 * issue until then, and never ignored.
 *
 * Every problem is a path and a fixed sentence. No sentence ever holds a
 * value from the file, and a key of the file that looks like a secret is not
 * written in a path either.
 */

export const CONFIG_FILE_NAME = "metrics.config.json";
export const CONFIG_SCHEMA_FILE_NAME = "metrics.config.schema.json";
export const CONFIG_VERSION = 1;

export const CONSENT_REQUIRED =
	"The file must set privacy.require_consent, because whether visitors are asked for consent is a choice for a person and the tool never makes it for them.";

export const SECRET_IN_FILE =
	"This value looks like a secret, and a secret never goes in the file, so put it in an environment variable instead.";

export const SECRET_REF_NEEDED =
	"A secret never goes in the file, so put it in an environment variable and give that variable's name here in an object with the one key env.";

const UNKNOWN_KEY = "The file has no such key here.";
const NESTED_TOO_DEEP = "This value is nested too deeply to be checked.";

export const STRICT_REQUIRED =
	"A tracking plan must set strict to true or false, because a file that declares a plan owns the whole of it.";

// The name of an environment variable, as POSIX shells take it.
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const MAX_ENV_NAME_LENGTH = 128;
const ENV_NAME_RULE =
	"An environment variable name is capital letters, digits and underscores, and does not start with a digit.";

/** A reference to an environment variable, `{ "env": "NAME" }`. */
export const envRefSchema = z
	.object({
		env: z
			.string()
			.max(MAX_ENV_NAME_LENGTH, ENV_NAME_RULE)
			.regex(ENV_NAME, ENV_NAME_RULE)
			.describe("The name of the environment variable that holds the value."),
	})
	.strict()
	.describe(
		"Names the environment variable that holds a secret. The secret itself never goes in the file.",
	);

/**
 * The schema of a field that needs a secret. It takes only a reference to an
 * environment variable, and refuses a string with a sentence that says so.
 * No field of #82 takes a secret, nor does the stripe section of #36, whose
 * signing secrets #42 stores sealed. Email setup also keeps credentials outside config.
 */
export function secretRefSchema() {
	return z
		.object(envRefSchema.shape, {
			error: (issue) =>
				issue.code === "invalid_type" && typeof issue.input === "string"
					? SECRET_REF_NEEDED
					: undefined,
		})
		.strict()
		.describe(envRefSchema.description ?? "");
}

const requireConsentSchema = z
	.boolean({
		error: (issue) =>
			issue.input === undefined || issue.input === null
				? CONSENT_REQUIRED
				: undefined,
	})
	.describe(
		`Required, with no default. Whether the site requires the visitor's consent before anything is collected. A person decides it, because whether a site needs consent depends on its country and its setup, and the tool never decides it for them. ${REQUIRE_CONSENT_TEXT}`,
	);

const privacySchema = z
	.object(
		{
			mode: analyticsModeSchema.optional(),
			require_consent: requireConsentSchema,
			respect_gpc: z
				.boolean()
				.optional()
				.describe(
					`${RESPECT_GPC_TEXT} Left out, the site keeps what it has, which is ${DEFAULT_RESPECT_GPC} for a new site.`,
				),
		},
		{
			error: (issue) =>
				issue.code === "invalid_type" && issue.input === undefined
					? CONSENT_REQUIRED
					: undefined,
		},
	)
	.strict()
	.describe("The site's privacy choices. A person makes them.");

/**
 * The tracking plan (#192). Left out of the file, the site's plan and its
 * `strict` setting are left alone. Declared, it owns the whole plan, and
 * `apply` replaces the stored plan with it.
 */
const trackingPlanSectionSchema = z
	.object({
		strict: z
			.boolean({
				error: (issue) =>
					issue.input === undefined || issue.input === null
						? STRICT_REQUIRED
						: undefined,
			})
			.describe(
				"Required. Strict mode, the site's `strict` setting. When true, ingest drops a browser event whose name the plan does not declare and removes a property it does not declare or whose value has another type, and counts each by reason. A server event from the site's backend (`POST /v1/events`) is held to the plan the same way, and the answer counts what was refused or removed. When false, the plan still marks conversions and ingest drops nothing for the plan.",
			),
		...trackingPlanShape,
	})
	.strict()
	.describe(
		"The site's tracking plan: every custom event it sends with a description, and the properties of each event and of page views with a type and a description. Left out, the site's plan and strict mode are left alone. Declared, the file owns the whole plan, and apply replaces the stored one.",
	);

/**
 * The traffic section (#57). It holds what ingest does with declared bots,
 * and the traffic rules of #114. Left out, the site keeps what it has.
 */
const trafficSectionSchema = z
	.object({
		bots: botModeSchema.optional(),
		bot_thresholds: botThresholdsSchema.optional(),
		default_kinds: defaultKindsSchema.optional(),
		declared_bots: z
			.enum(DECLARED_BOT_MODES)
			.optional()
			.describe(
				`${DECLARED_BOTS_TEXT} Left out, the site keeps what it has, which is \`${DEFAULT_DECLARED_BOTS}\` for a new site. The site's \`declared_bots\` setting.`,
			),
		rules: trafficRulesSettingSchema
			.optional()
			.describe(
				`${TRAFFIC_RULES_TEXT} Left out, the site keeps the rules it has. Declared, the file owns the whole list, and an empty list removes every rule. The site's \`traffic_rules\` setting.`,
			),
	})
	.strict()
	.describe(
		"How the site treats traffic that is not a person. It holds what ingest does with declared bots, and the traffic rules that name the site's own traffic. A key left out is left alone.",
	);

const configSettingsSchema = z
	.object(siteSettingsShape)
	.strict()
	.describe(
		"The site's settings, under the API's own names and with its limits. A key left out is left alone. A list the file declares is the whole list. The privacy choices are in the privacy section, not here.",
	);

const configSiteSchema = z
	.object({
		slug: siteSlugSchema,
		name: siteNameSchema
			.optional()
			.describe(
				"What a person calls the site. Shown as text, never as HTML. A site the file creates is named by its slug when this is left out.",
			),
		hostnames: hostnamesSchema.optional(),
		time_zone: timeZoneSchema.optional(),
		base_currency: currencySchema.optional(),
		settings: configSettingsSchema.optional(),
	})
	.strict()
	.describe(
		"The one site this file declares, named by its slug. Only the slug is required. A field left out is left alone, and a site the file creates gets the API's defaults for it. A site that does not exist yet needs hostnames.",
	);

export const configFileSchema = z
	.object(
		{
			$schema: z
				.string()
				.optional()
				.describe(
					"Where an editor finds this schema, such as ./metrics.config.schema.json. The tool ignores it.",
				),
			version: z
				.literal(CONFIG_VERSION, { error: "The version must be 1." })
				.describe("The version of the file's format. Always 1 for now."),
			site: configSiteSchema,
			privacy: privacySchema,
			tracking_plan: trackingPlanSectionSchema.optional(),
			traffic: trafficSectionSchema.optional(),
			funnels: funnelListSchema.optional(),
			polar: polarSettingsSchema.nullable().optional(),
			stripe: stripeSettingsSchema
				.optional()
				.describe(
					`${STRIPE_SETTINGS_TEXT} Left out, the site keeps what it has. Declared, the file owns the whole setting, and apply replaces the stored one. The site's \`stripe\` setting.`,
				),
			email: emailSettingsSchema.nullable().optional(),
		},
		{
			error: (issue) =>
				issue.code === "invalid_type" && issue.path?.length === 0
					? "The file must hold one JSON object."
					: undefined,
		},
	)
	.strict()
	.superRefine((config, ctx) => {
		const property = config.site.settings?.search_console?.property;
		if (
			property &&
			config.site.hostnames &&
			!config.site.hostnames.some(
				(h) => h.toLowerCase() === searchPropertyHost(property),
			)
		)
			ctx.addIssue({
				code: "custom",
				message: "The Search Console property needs an exact site host.",
				path: ["site", "settings", "search_console"],
			});
		if (config.privacy.mode !== "privacy") return;
		for (const [index, funnel] of (config.funnels ?? []).entries()) {
			if (!privacyFunnelAllowed(funnel, config.tracking_plan))
				ctx.addIssue({
					code: "custom",
					message:
						"Privacy funnels require public page paths and declared events and properties.",
					path: ["funnels", index, "steps"],
				});
		}
		if (config.tracking_plan && !privacyPlanAllowed(config.tracking_plan)) {
			ctx.addIssue({
				code: "custom",
				message:
					"Privacy mode requires public event names and only string page_id, link_id and link_type properties. Only page_id is available on page views.",
				path: ["tracking_plan"],
			});
		}
		for (const field of incompatiblePrivacySettings({
			...config.site.settings,
			stripe: config.stripe,
			polar: config.polar,
			email: config.email,
		})) {
			ctx.addIssue({
				code: "custom",
				message: PRIVACY_SETTINGS_REFUSAL,
				path:
					field === "email" || field === "stripe" || field === "polar"
						? [field]
						: ["site", "settings", field],
			});
		}
	})
	.meta({
		title: CONFIG_FILE_NAME,
		description:
			"The Folkstats config file. It declares exactly one site, named by its slug, its privacy choices, its tracking plan and funnels, how it treats declared bots, its traffic rules and how its Stripe and Polar money is read, and `folkstats apply` makes that site match it. `validate` checks it with no server. Secrets never go in it, and a field that needs one names an environment variable. Email is opt-in and references registered recipient IDs. Any other key is refused.",
	});

export type ConfigFile = z.output<typeof configFileSchema>;

export interface ConfigProblem {
	/** Where in the file, such as `site.hostnames[0]`. Empty for the whole file. */
	path: string;
	/** One fixed sentence. It never holds a value from the file. */
	message: string;
}

export type ConfigResult =
	| { ok: true; config: ConfigFile; problems: [] }
	| { ok: false; problems: ConfigProblem[] };

// What a secret looks like. Each shape is a key of this tool, a payment
// provider's secret, restricted or webhook key, a private key block, or a
// long random token. They are chosen so that the host names, paths,
// parameter names and names of a normal file never match.
const SECRET_SHAPES: readonly RegExp[] = [
	// An API key of this tool, `mmk_` with its id and its secret (#55).
	/mmk_[a-z0-9]{6,}_[A-Za-z0-9_-]{20,}/,
	// An identify secret, 32 bytes in base64url after `mmis_` (#83).
	/mmis_[A-Za-z0-9_-]{43}/,
	// A Stripe secret or restricted key.
	/(?:^|[^A-Za-z0-9])[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/,
	// A Polar access token, including one embedded in a longer value.
	/polar_(?:oat|pat|at)_[A-Za-z0-9._~-]{12,}/i,
	// A Stripe or Polar webhook signing secret.
	/(?:^|[^A-Za-z0-9])whsec_[A-Za-z0-9+/=]{16,}/,
	// A private key in PEM form.
	/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
];

/** The shortest value taken as a long random token. */
const MIN_TOKEN_LENGTH = 32;

/**
 * A whole value that is a long random token. Hex of 32 or more digits, or 32
 * or more characters of base64 or base64url with lower case, capitals and
 * digits all in it. A path starts with a slash, a host name has dots, and a
 * slug, a parameter name or an environment variable name lacks one of the
 * three kinds of character, so none of them is a token.
 */
function isLongRandomToken(value: string): boolean {
	if (value.length < MIN_TOKEN_LENGTH) return false;
	if (/^[0-9a-fA-F]+$/.test(value)) return true;
	if (value.startsWith("/") || !/^[A-Za-z0-9+/_=-]+$/.test(value)) {
		return false;
	}
	return /[a-z]/.test(value) && /[A-Z]/.test(value) && /[0-9]/.test(value);
}

/** True for a string shaped like a secret. */
export function looksLikeSecret(value: string): boolean {
	return (
		SECRET_SHAPES.some((shape) => shape.test(value)) || isLongRandomToken(value)
	);
}

const SECRET_KEY_SEGMENT = "(a key shaped like a secret)";
const PLAIN_KEY = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const MAX_KEY_SHOWN = 64;

/**
 * A path as text, such as `site.settings.excluded_paths[3]`. A key that is
 * not a plain name is quoted and cut short, and a key shaped like a secret is
 * never written.
 */
export function formatConfigPath(path: readonly PropertyKey[]): string {
	let text = "";
	for (const part of path) {
		if (typeof part === "number") {
			text += `[${part}]`;
			continue;
		}
		const key = String(part);
		let segment: string;
		if (looksLikeSecret(key)) segment = SECRET_KEY_SEGMENT;
		else if (PLAIN_KEY.test(key) && key.length <= MAX_KEY_SHOWN) segment = key;
		else {
			const shown =
				key.length > MAX_KEY_SHOWN ? `${key.slice(0, MAX_KEY_SHOWN)}...` : key;
			text += `[${JSON.stringify(shown)}]`;
			continue;
		}
		text += text === "" ? segment : `.${segment}`;
	}
	return text;
}

/** Deeper than this, a value is not walked. No valid file comes close. */
const MAX_DEPTH = 64;

function walkSecrets(
	value: unknown,
	path: PropertyKey[],
	found: ConfigProblem[],
): void {
	if (path.length > MAX_DEPTH) {
		found.push({ path: formatConfigPath(path), message: NESTED_TOO_DEEP });
		return;
	}
	if (typeof value === "string") {
		if (looksLikeSecret(value)) {
			found.push({ path: formatConfigPath(path), message: SECRET_IN_FILE });
		}
		return;
	}
	if (Array.isArray(value)) {
		value.forEach((item, index) => {
			walkSecrets(item, [...path, index], found);
		});
		return;
	}
	if (value !== null && typeof value === "object") {
		for (const [key, inner] of Object.entries(value)) {
			const at = [...path, key];
			if (looksLikeSecret(key)) {
				found.push({ path: formatConfigPath(at), message: SECRET_IN_FILE });
			}
			walkSecrets(inner, at, found);
		}
	}
}

function secretProblems(input: unknown): ConfigProblem[] {
	const found: ConfigProblem[] = [];
	walkSecrets(input, [], found);
	return found;
}

/** The paths of every string in a value that is shaped like a secret. */
export function findSecretPaths(input: unknown): string[] {
	return secretProblems(input)
		.filter((problem) => problem.message === SECRET_IN_FILE)
		.map((problem) => problem.path);
}

const TYPE_SENTENCES: Record<string, string> = {
	string: "This must be text.",
	number: "This must be a number.",
	int: "This must be a whole number.",
	boolean: "This must be true or false.",
	array: "This must be a list.",
	object: "This must be an object.",
	never: "This key is not allowed here.",
};

/**
 * The sentence for a problem that its schema gives none. It is built from
 * the kind of the problem and the schema's own bounds, and never from the
 * value that was read.
 */
function sentenceFor(issue: z.core.$ZodRawIssue): string {
	switch (issue.code) {
		case "invalid_type":
			if (issue.input === undefined) return "This field is required.";
			return (
				TYPE_SENTENCES[String(issue.expected)] ??
				"This value has the wrong type."
			);
		case "too_small": {
			const minimum = Number(issue.minimum);
			if (issue.origin === "array") {
				return `This list must hold at least ${minimum} ${minimum === 1 ? "item" : "items"}.`;
			}
			if (issue.origin === "string") {
				return minimum === 1
					? "This must not be empty."
					: `This must be at least ${minimum} characters.`;
			}
			return `This must be at least ${minimum}.`;
		}
		case "too_big": {
			const maximum = Number(issue.maximum);
			if (issue.origin === "array") {
				return `This list must hold at most ${maximum} items.`;
			}
			if (issue.origin === "string") {
				return `This must be at most ${maximum} characters.`;
			}
			return `This must be at most ${maximum}.`;
		}
		case "invalid_value":
			return "This value is not one of the values allowed here.";
		case "invalid_format":
			return "This value does not have the form needed here.";
		default:
			return "This value is not allowed here.";
	}
}

function schemaProblems(issues: readonly z.core.$ZodIssue[]): ConfigProblem[] {
	const problems: ConfigProblem[] = [];
	for (const issue of issues) {
		if (issue.code === "unrecognized_keys") {
			for (const key of issue.keys) {
				problems.push({
					path: formatConfigPath([...issue.path, key]),
					message: UNKNOWN_KEY,
				});
			}
			continue;
		}
		problems.push({
			path: formatConfigPath(issue.path),
			message: issue.message,
		});
	}
	return problems;
}

/**
 * Checks a parsed file. Every problem is reported at once, one for each
 * path, with a secret first where a value is both a secret and wrong.
 */
export function validateConfig(input: unknown): ConfigResult {
	const secrets = secretProblems(input);
	const parsed = configFileSchema.safeParse(input, { error: sentenceFor });
	const seen = new Set<string>();
	const problems: ConfigProblem[] = [];
	for (const problem of [
		...secrets,
		...(parsed.success ? [] : schemaProblems(parsed.error.issues)),
	]) {
		if (seen.has(problem.path)) continue;
		seen.add(problem.path);
		problems.push(problem);
	}
	if (parsed.success && problems.length === 0) {
		return { ok: true, config: parsed.data, problems: [] };
	}
	return { ok: false, problems };
}

/**
 * Checks the text of a file. A parse error names where the text broke, by
 * line and column when the parser says, and never quotes what it read.
 */
export function parseConfigText(text: string): ConfigResult {
	const body = text.startsWith("﻿") ? text.slice(1) : text;
	let input: unknown;
	try {
		input = JSON.parse(body);
	} catch (error) {
		const position = /position (\d+)/.exec(
			error instanceof Error ? error.message : "",
		)?.[1];
		let message = "The file is not valid JSON.";
		if (position !== undefined) {
			const before = body.slice(0, Number(position)).split("\n");
			const line = before.length;
			const column = (before[before.length - 1]?.length ?? 0) + 1;
			message = `${message} It breaks near line ${line}, column ${column}.`;
		}
		return { ok: false, problems: [{ path: "", message }] };
	}
	return validateConfig(input);
}

/** The JSON Schema of the file, generated from the zod schema. */
export function configJsonSchema(): Record<string, unknown> {
	return z.toJSONSchema(configFileSchema, {
		target: "draft-2020-12",
		io: "input",
	}) as Record<string, unknown>;
}

/** The text of `metrics.config.schema.json`: two spaces and a trailing newline. */
export function renderConfigJsonSchema(): string {
	return `${JSON.stringify(configJsonSchema(), null, 2)}\n`;
}
