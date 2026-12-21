import { domainToASCII } from "node:url";
import { z } from "zod";
import { parseProxyEntry } from "./address.js";
import { MAINSTREAM_BROWSER_USER_AGENTS } from "./browser-user-agents.js";
import {
	isAllowedParamName,
	isExcludedPathPattern,
	MAX_ALLOWED_PARAMS,
	MAX_EXCLUDED_PATH_LENGTH,
	MAX_EXCLUDED_PATHS,
	MAX_PARAM_NAME_LENGTH,
} from "./clean-url.js";
import { traitKeySchema } from "./event.js";
import { ACTOR_KINDS } from "./kind.js";
import { searchConsoleSchema } from "./search-console.js";
import { DEFAULT_TRAITS_ALLOW_EMAIL, MAX_TRAIT_KEYS } from "./traits.js";
import { asciiLower, foldUserAgent, hasWord } from "./user-agent.js";

/**
 * The fields of a site, their rules and their limits, in one place (#82).
 * The server's site routes and the config file's schema are both built from
 * these, so the API and the file cannot disagree about what a site holds.
 *
 * Nothing here reads the database. The database repeats the checks that
 * matter for safety (see `db/migrations/0002_sites.sql`).
 */

export const DEFAULT_IDENTITY_MODE = "cookieless";
export const DEFAULT_COOKIE_LIFETIME = "P13M";
export const identityModeSchema = z
	.enum(["cookieless", "persistent"])
	.describe(
		"Cookieless by default. Persistent identity is optional on Extended sites only and uses a first-party visitor cookie.",
	);
export type IdentityMode = z.output<typeof identityModeSchema>;
export const COOKIE_LIFETIME_RULE =
	"Choose P1M through P13M (1 to 13 calendar months) or P1D through P365D (1 to 365 days).";
export const cookieLifetimeSchema = z
	.string()
	.regex(
		/^P(?:[1-9]M|1[0-3]M|[1-9]D|[1-9][0-9]D|[12][0-9]{2}D|3[0-5][0-9]D|36[0-5]D)$/,
		COOKIE_LIFETIME_RULE,
	)
	.describe(
		"Lifetime from issue of an Extended visitor cookie. Default P13M. " +
			COOKIE_LIFETIME_RULE,
	);

/** UTC calendar months from issuance. Preserve time of day and clamp
 * month-end dates, so January 31 + 1 month never rolls into March. */
export function cookieExpiry(start: Date, lifetime: string): Date {
	if (!cookieLifetimeSchema.safeParse(lifetime).success)
		throw new RangeError(COOKIE_LIFETIME_RULE);
	const count = Number(lifetime.slice(1, -1));
	const end = new Date(start);
	if (lifetime.endsWith("D")) end.setUTCDate(start.getUTCDate() + count);
	else {
		end.setUTCMonth(start.getUTCMonth() + count + 1, 0);
		end.setUTCDate(Math.min(start.getUTCDate(), end.getUTCDate()));
	}
	return end;
}

export const DEFAULT_ANALYTICS_MODE = "privacy";
export const analyticsModeSchema = z
	.enum(["privacy", "extended"])
	.describe(
		"Fixed when a site is created. Privacy (the default) permits aggregate reports. Extended also permits account links, timelines and attribution. On update omit the mode or repeat it.",
	);
export type AnalyticsMode = z.output<typeof analyticsModeSchema>;
export const ANALYTICS_MODE_LOCKED =
	"The analytics mode is fixed at creation to keep histories separate. Create a new site with a new tracking key for a different mode.";
export const PRIVACY_SETTINGS_REFUSAL =
	"Privacy mode does not accept persistent identity, custom cookie lifetimes, extra URL parameters, user traits, sale emails or payment provider settings. Remove those settings or create a separate Extended site.";

/** Compare only fields supplied in the write. Empty lists and a false
 * email flag are also the inert values returned by a Privacy site. */
export function incompatiblePrivacySettings(settings: {
	identity_mode?: IdentityMode | undefined;
	cookie_lifetime?: string | undefined;
	allowed_params?: readonly string[] | undefined;
	trait_keys?: readonly string[] | undefined;
	traits_allow_email?: boolean | undefined;
	stripe?: unknown;
	polar?: unknown;
	email?: { sales?: string; sales_test?: boolean } | null;
}) {
	const fields: string[] = [];
	if (settings.identity_mode === "persistent") fields.push("identity_mode");
	if (
		settings.cookie_lifetime !== undefined &&
		settings.cookie_lifetime !== DEFAULT_COOKIE_LIFETIME
	)
		fields.push("cookie_lifetime");
	if (settings.allowed_params?.length) fields.push("allowed_params");
	if (settings.trait_keys?.length) fields.push("trait_keys");
	if (settings.traits_allow_email) fields.push("traits_allow_email");
	if (settings.stripe !== undefined) fields.push("stripe");
	if (
		(settings.email?.sales && settings.email.sales !== "off") ||
		settings.email?.sales_test
	)
		fields.push("email");
	if (settings.polar !== undefined) fields.push("polar");
	return fields;
}

/** A label is letters, digits and dashes, not starting or ending with a dash. */
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
/** Anything that makes a value more than a host name. Checked before conversion. */
const NOT_A_HOSTNAME = /[\s\p{Cc}:/\\?#@*[\]%<>"'`|^{}]/u;
const MAX_HOSTNAME_LENGTH = 253;
/** The longest text taken as a host name before it is normalised. */
export const MAX_HOSTNAME_INPUT_LENGTH = 400;
/** The most host names a site holds. */
export const MAX_HOSTNAMES = 50;
/** The longest name of a site. */
export const MAX_SITE_NAME_LENGTH = 100;

/**
 * Turns what a person typed into a host name, or returns null.
 *
 * A host name is a host name and nothing else. It has no scheme, path, port,
 * wildcard, user, address or whitespace. One trailing dot is dropped, case is
 * folded and an internationalised name is stored in its ASCII (punycode) form.
 * The result is checked again after conversion, so what comes out is always
 * lower case letters, digits, dashes and dots.
 */
export function normalizeHostname(input: string): string | null {
	if (typeof input !== "string" || input.length > MAX_HOSTNAME_INPUT_LENGTH) {
		return null;
	}
	let text = input.trim();
	if (text.endsWith(".")) text = text.slice(0, -1);
	if (text === "" || NOT_A_HOSTNAME.test(text)) return null;
	const ascii = domainToASCII(text);
	if (ascii === "" || ascii.length > MAX_HOSTNAME_LENGTH) return null;
	const labels = ascii.split(".");
	if (!labels.every((label) => LABEL.test(label))) return null;
	// An address such as 203.0.113.7 is not a name, and a last label of digits
	// is how one is written.
	if (/^[0-9]+$/.test(labels[labels.length - 1] as string)) return null;
	return ascii;
}

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const MAX_SLUG_LENGTH = 63;

export function isSlug(value: string): boolean {
	return value.length <= MAX_SLUG_LENGTH && SLUG.test(value);
}

/**
 * A time zone is a name the runtime's own formatter accepts, so every name
 * people use works, aliases such as `Asia/Kolkata` and `US/Pacific` included.
 * The list `Intl.supportedValuesOf` gives holds one canonical name per zone and
 * refuses those, so it is not used. A character check and a length cap come
 * first, so nothing odd reaches the formatter. The database repeats the check
 * against its own list on create and update (`PgSiteStore`), because it is the
 * one that cuts days in the site's zone. No package is added for this.
 */
const TIME_ZONE_CHARS = /^[A-Za-z0-9/_+-]+$/;
export const MAX_TIME_ZONE_LENGTH = 64;
const CURRENCIES: ReadonlySet<string> = new Set(
	Intl.supportedValuesOf("currency"),
);

export function isTimeZone(value: string): boolean {
	if (value.length === 0 || value.length > MAX_TIME_ZONE_LENGTH) return false;
	if (!TIME_ZONE_CHARS.test(value)) return false;
	try {
		new Intl.DateTimeFormat("en", { timeZone: value });
		return true;
	} catch {
		return false;
	}
}

export function isCurrency(value: string): boolean {
	return CURRENCIES.has(value);
}

/**
 * Two days. A site that gets one visit a day has gaps close to 24 hours, and
 * must not look broken because of a quiet weekend or a slow day. A tracker
 * that breaks on a busy site is still flagged after two days with the default,
 * and the owner of a busy site is expected to lower it.
 */
export const DEFAULT_STALE_AFTER_MINUTES = 2_880;
/** Five minutes. Below this a pause between two visits is not a fault. */
export const MIN_STALE_AFTER_MINUTES = 5;
/** Thirty days. Past this the setting says nothing a person could act on. */
export const MAX_STALE_AFTER_MINUTES = 43_200;

/**
 * How many days before a payment a session may start and still be its last
 * touch (#18), for a site that never chose. 30 days is an assumption, the
 * window many analytics tools use by default for a last click, not a
 * measured value. The first touch has no window.
 */
export const DEFAULT_ATTRIBUTION_LOOKBACK_DAYS = 30;
/** The shortest window, one day. */
export const MIN_ATTRIBUTION_LOOKBACK_DAYS = 1;
/** The longest window, a year. */
export const MAX_ATTRIBUTION_LOOKBACK_DAYS = 365;

/**
 * How many days after the server received money the scheduled pass of late
 * resolution (#24) resolves it again while it is not attributed, for a site
 * that never chose. The hardest case it is for is an agent that signs up
 * through the API and a person who pays from a browser and identifies there
 * days later. Seven days covers a week of that, and a pass a day for a week
 * is cheap. It is a decision, not a measured value. Past the window a row is
 * resolved again only when a link for its user arrives or someone runs the
 * recompute.
 */
export const DEFAULT_ATTRIBUTION_SETTLE_DAYS = 7;
/** The shortest settle window, one day. */
export const MIN_ATTRIBUTION_SETTLE_DAYS = 1;
/** The longest settle window, 90 days, which bounds what every pass reads. */
export const MAX_ATTRIBUTION_SETTLE_DAYS = 90;

/** The limits of events that a site may tune, with their defaults (#66). */
export const EVENT_LIMIT_SETTINGS = {
	site_events_per_minute: { default: 6_000, min: 60, max: 600_000 },
	site_event_burst: { default: 3_000, min: 10, max: 100_000 },
	// An address's bucket is forgotten once it has refilled, so the longest
	// burst over the slowest rate bounds how long a hashed address is held.
	// 3600 at 60 a minute is one hour.
	address_events_per_minute: { default: 600, min: 60, max: 60_000 },
	address_event_burst: { default: 300, min: 10, max: 3_600 },
} as const;

export type EventLimitSetting = keyof typeof EVENT_LIMIT_SETTINGS;

export const EVENT_LIMIT_KEYS = Object.keys(
	EVENT_LIMIT_SETTINGS,
) as EventLimitSetting[];

/**
 * The caps on how many distinct event names and property keys a site's
 * browser events may create, with their defaults (#180). The defaults are
 * the project's own choice. 500 names and 1000 keys are far more than a
 * tracking plan of a real site declares, and few enough that a flood of
 * invented names stays small.
 */
export const NAME_CAP_SETTINGS = {
	max_event_names: { default: 500, min: 1, max: 10_000 },
	max_property_keys: { default: 1_000, min: 1, max: 10_000 },
} as const;

export type NameCapSetting = keyof typeof NAME_CAP_SETTINGS;

export const NAME_CAP_KEYS = Object.keys(NAME_CAP_SETTINGS) as NameCapSetting[];

/**
 * Whether Global Privacy Control counts as a refusal of consent, for a site
 * that never chose. Ingest reads it (#93).
 */
export const DEFAULT_RESPECT_GPC = true;

/** What `require_consent` does, for the API, the config file and the CLI (#93). */
export const REQUIRE_CONSENT_TEXT =
	"True means the server drops a browser event or identify that does not carry `consent: true` and counts it as `consent_missing`. The tracker script puts that mark on what it sends once the page has called `consent(true)`, and its tag must carry `data-require-consent` so that it waits for that call. The mark is a claim from the browser that catches a snippet that does not wait, and it does not stop a request written by hand. False means the server takes events without the mark, and so does null for now. Server events are not checked, and consent for them is the site's own duty. Whether a site needs consent is a decision for its operator.";

/** What `respect_gpc` does, for the API, the config file and the CLI (#93). */
export const RESPECT_GPC_TEXT =
	'Whether Global Privacy Control counts as a refusal of consent. When true, the server drops a browser event or identify whose request carries the header `Sec-GPC: 1` and counts it as `gpc`, and the header is never stored or logged. The tracker script reads its own tag and not this setting. It reads `navigator.globalPrivacyControl` and sends nothing when it is true, unless its tag carries `data-respect-gpc="false"`. So turning this off also needs that attribute on the tag, and a tag without it shows no drop, because the script sends nothing. Every site holds true until its owner turns it off, `require_consent` false included.';

// The schemas of a site's fields. The server's routes describe the API with
// them and the config file's schema is built from them. Each check carries
// a plain sentence for the file's `validate`. The API never shows it, because
// a validation failure there names fields only.

export const siteNameSchema = z
	.string()
	.trim()
	.min(1, "The name must not be empty.")
	.max(
		MAX_SITE_NAME_LENGTH,
		`The name must be at most ${MAX_SITE_NAME_LENGTH} characters.`,
	)
	// A control character in a name would reach pages, emails and logs.
	.refine(
		(value) => !/\p{Cc}/u.test(value),
		"The name must not hold a control character.",
	)
	.describe("What a person calls the site. Shown as text, never as HTML.");

export const siteSlugSchema = z
	.string()
	.max(MAX_SLUG_LENGTH, `A slug must be at most ${MAX_SLUG_LENGTH} characters.`)
	.refine(isSlug, "A slug is lower case letters, digits and single dashes.")
	.describe(
		"Lower case letters, digits and single dashes, up to 63 characters. Unique on the install. Used in dashboard addresses, the config file and the command line.",
	);

export const hostnameSchema = z
	.string()
	.max(MAX_HOSTNAME_INPUT_LENGTH, "This is not a host name.")
	.refine(
		(value) => normalizeHostname(value) !== null,
		"A host name has no scheme, path, port, wildcard, user or address.",
	)
	.describe(
		"A host name and nothing else. No scheme, path, port, wildcard, user or address. It is stored in lower case and ASCII form with no trailing dot. A host name belongs to one site only.",
	);

export const hostnamesSchema = z
	.array(hostnameSchema)
	.min(1, "A site needs at least one host name.")
	.max(MAX_HOSTNAMES, `A site holds at most ${MAX_HOSTNAMES} host names.`)
	.describe(
		"The site's host names, counted together, such as the apex, www and subdomains. Repeats are dropped. Ingest checks events against this list from #66 on. It stops accidents and it is not authentication.",
	);

export const timeZoneSchema = z
	.string()
	.refine(isTimeZone, "This is not a time zone name this runtime knows.")
	.describe(
		"An IANA time zone name, aliases such as Asia/Kolkata included, that the server's runtime and its database both know. Default UTC.",
	);

export const currencySchema = z
	.string()
	.refine(isCurrency, "This is not an ISO 4217 currency code in capitals.")
	.describe(
		"An ISO 4217 currency code in capitals that the server's runtime knows. Default USD.",
	);

export const excludedPathsSchema = z
	.array(
		z
			.string()
			.max(
				MAX_EXCLUDED_PATH_LENGTH,
				`A pattern must be at most ${MAX_EXCLUDED_PATH_LENGTH} characters.`,
			)
			.refine(
				isExcludedPathPattern,
				"A pattern is a path that starts with /, either exact or ending in /*.",
			)
			.describe("A path that starts with `/`, either exact or ending in `/*`."),
	)
	.max(
		MAX_EXCLUDED_PATHS,
		`At most ${MAX_EXCLUDED_PATHS} excluded paths are allowed.`,
	)
	.describe(
		`Paths that are never collected. The tracker script sends nothing on them (with \`data-exclude\`) and the server drops and counts any event for them before anything is stored. A pattern is an exact path such as \`/thanks\`, or a prefix that ends in \`/*\` such as \`/admin/*\`, which matches \`/admin\` and everything under it. A trailing slash is ignored. Case matters. A path is compared after escapes of ordinary characters are decoded, dot segments are resolved and path parameters are dropped. At most ${MAX_EXCLUDED_PATHS} patterns of ${MAX_EXCLUDED_PATH_LENGTH} characters. A list replaces the whole list.`,
	);

export const allowedParamsSchema = z
	.array(
		z
			.string()
			.max(
				MAX_PARAM_NAME_LENGTH,
				`A parameter name must be at most ${MAX_PARAM_NAME_LENGTH} characters.`,
			)
			.refine(
				isAllowedParamName,
				"A parameter name is lower case letters, digits and underscores, starting with a letter, and never a click id.",
			)
			.describe(
				"Lower case letters, digits and underscores, starting with a letter.",
			),
	)
	.max(
		MAX_ALLOWED_PARAMS,
		`At most ${MAX_ALLOWED_PARAMS} allowed parameters are allowed.`,
	)
	.describe(
		`Query parameter names kept besides \`utm_source\`, \`utm_medium\`, \`utm_campaign\`, \`utm_term\`, \`utm_content\`, \`ref\` and \`source\`. Their values are stored as text, up to 100 characters. A click id name (\`gclid\`, \`fbclid\`, \`msclkid\`, \`ttclid\`) is refused, because its value is never stored. At most ${MAX_ALLOWED_PARAMS} names. A list replaces the whole list.`,
	);

export const staleAfterMinutesSchema = z
	.number()
	.int()
	.min(MIN_STALE_AFTER_MINUTES)
	.max(MAX_STALE_AFTER_MINUTES)
	.describe(
		`How many minutes without an event make the site read as stale in the freshness block of every query answer. A whole number from ${MIN_STALE_AFTER_MINUTES} to ${MAX_STALE_AFTER_MINUTES}. A site that never set it follows the default of ${DEFAULT_STALE_AFTER_MINUTES} minutes, which is two days, so a site with one visit a day does not look broken. A site that has never received an event is not stale, it is \`never\`.`,
	);

export const attributionLookbackDaysSchema = z
	.number()
	.int()
	.min(MIN_ATTRIBUTION_LOOKBACK_DAYS)
	.max(MAX_ATTRIBUTION_LOOKBACK_DAYS)
	.describe(
		`How many days before a payment a session may start and still be its last touch (#18). The last touch is the latest session in that window whose channel is not Direct, else the latest Direct session in it, else Direct with no session. The first touch has no window. A checkout session that live money names is linked to the money's user only when it started inside the window before the server received the money. The window does not limit which checkout ids count for attribution. A whole number from ${MIN_ATTRIBUTION_LOOKBACK_DAYS} to ${MAX_ATTRIBUTION_LOOKBACK_DAYS}. A site that never set it follows the default of ${DEFAULT_ATTRIBUTION_LOOKBACK_DAYS} days. A change applies to money resolved after it, and never to a snapshot already taken.`,
	);

export const attributionSettleDaysSchema = z
	.number()
	.int()
	.min(MIN_ATTRIBUTION_SETTLE_DAYS)
	.max(MAX_ATTRIBUTION_SETTLE_DAYS)
	.describe(
		`How many days after the server received money that is not attributed an hourly pass resolves it again (#24), so money that arrived before its story is attributed when the story arrives. Measured from when the server stored the money, never from \`occurred_at\`. Past the window a row is resolved again only when a link for its user arrives or someone runs the recompute. A row that is attributed is never resolved again. A whole number from ${MIN_ATTRIBUTION_SETTLE_DAYS} to ${MAX_ATTRIBUTION_SETTLE_DAYS}. A site that never set it follows the default of ${DEFAULT_ATTRIBUTION_SETTLE_DAYS} days.`,
	);

/** What each limit of #66 is, for its description. */
const EVENT_LIMIT_TEXT: Record<EventLimitSetting, string> = {
	site_events_per_minute:
		"How many events a minute the site accepts from every sender together, once its burst is spent. Past it an event is dropped and counted as `site_rate`.",
	site_event_burst:
		"How many events the site accepts at once before its rate applies.",
	address_events_per_minute:
		"How many events a minute the site accepts from one client address, once its burst is spent. Past it an event is dropped and counted as `address_rate`. Many people behind one office or mobile network share an address. An IPv6 address counts by its /64, and a private, loopback, link-local or carrier NAT address has no limit of its own.",
	address_event_burst:
		"How many events the site accepts at once from one client address before its rate applies.",
};

export function eventLimitSchema(key: EventLimitSetting) {
	const bounds = EVENT_LIMIT_SETTINGS[key];
	return z
		.number()
		.int()
		.min(bounds.min)
		.max(bounds.max)
		.describe(
			`${EVENT_LIMIT_TEXT[key]} A whole number from ${bounds.min} to ${bounds.max}. A site that never set it follows the default of ${bounds.default}. The limits are held in memory for each server process and start full after a restart. See "Ingest limits" in docs/architecture.md.`,
		);
}

/** What each cap of #180 is, for its description. */
const NAME_CAP_TEXT: Record<NameCapSetting, string> = {
	max_event_names:
		"How many distinct custom event names the site's events may create, from the browser and from its backend. At the cap, an event with a name the site has not seen is dropped whole and counted as `event_name_cap`, and every name already seen keeps working. A server event (`POST /v1/events`) refused this way is not written, and the answer counts it in `refused`.",
	max_property_keys:
		"How many distinct property keys the site's events may create, from the browser and from its backend, page views included. At the cap, a key the site has not seen is removed, the event is stored without it, and the event is counted once as `property_key_cap`. Every key already seen keeps working. The answer to a server event (`POST /v1/events`) counts it in `properties_removed`.",
};

export function nameCapSchema(key: NameCapSetting) {
	const bounds = NAME_CAP_SETTINGS[key];
	return z
		.number()
		.int()
		.min(bounds.min)
		.max(bounds.max)
		.describe(
			`${NAME_CAP_TEXT[key]} A name or key the site's tracking plan declares is never refused. Lowering the cap below what the site already holds removes nothing. A whole number from ${bounds.min} to ${bounds.max}. A site that never set it follows the default of ${bounds.default}.`,
		);
}

/** The API's and the config file's `trait_keys` setting (#178). */
export const traitKeysSchema = z
	.array(
		traitKeySchema.describe(
			"A trait key, the shape of a property key, 1 to 64 characters with no control character, and not __proto__.",
		),
	)
	.max(MAX_TRAIT_KEYS, `A site accepts at most ${MAX_TRAIT_KEYS} trait keys.`)
	.describe(
		`The traits the site accepts on an identify (#178), at most ${MAX_TRAIT_KEYS} keys. A trait whose key is not on the list is dropped and counted as \`trait_not_allowed\`. Empty by default, so nothing is accepted until the site names its traits. Keys are compared exactly, case included. A list replaces the whole list. Taking a key off the list stops new values for it and hides the values already stored, which are kept and come back if the key is named again. Use sites prune-traits with confirmation to permanently remove disallowed values.`,
	);

/** The API's and the config file's `traits_allow_email` setting (#178). */
export const traitsAllowEmailSchema = z
	.boolean()
	.describe(
		`Whether a trait value that holds an email address, something of the shape \`local@domain.tld\` anywhere in the text, is stored. When false, such a value is dropped and counted as \`trait_email\`, and a stored value that holds one is hidden from the journey until the operator changes the setting or permanently removes disallowed values with sites prune-traits. A site that never set it follows the default, ${DEFAULT_TRAITS_ALLOW_EMAIL}.`,
	);

/** Native history (#102). A shorter window takes effect on the next purge. */
export const DEFAULT_RETENTION_MONTHS = 24;
export const retentionMonthsSchema = z
	.number()
	.int()
	.min(1)
	.max(120)
	.describe(
		`Native events and sessions are kept for 1 to 120 UTC calendar months. New sites default to ${DEFAULT_RETENTION_MONTHS}. An upgraded site without a window keeps its history until a number is explicitly set. Setting or shortening the window can permanently remove older history on the next successful purge.`,
	);

/**
 * The settings a site holds besides its privacy choices, each optional. The
 * API's settings add `require_consent` and `respect_gpc`, which the config
 * file holds in its own `privacy` section.
 */
export const siteSettingsShape = {
	search_console: searchConsoleSchema.nullable().optional(),
	primary_funnel: siteSlugSchema
		.nullable()
		.optional()
		.describe(
			"Funnel slug for this site's reports, regardless of editor. Null clears the choice. Omit to keep it. A missing slug stays unresolved.",
		),
	marker_automation: z
		.boolean()
		.describe(
			"Accept successful production deployment markers from a standalone site markers key. Off by default. Disabling preserves history.",
		)
		.optional(),
	identity_mode: identityModeSchema.optional(),
	cookie_lifetime: cookieLifetimeSchema.optional(),
	excluded_paths: excludedPathsSchema.optional(),
	allowed_params: allowedParamsSchema.optional(),
	retention_months: retentionMonthsSchema.optional(),
	stale_after_minutes: staleAfterMinutesSchema.optional(),
	attribution_lookback_days: attributionLookbackDaysSchema.optional(),
	attribution_settle_days: attributionSettleDaysSchema.optional(),
	site_events_per_minute: eventLimitSchema("site_events_per_minute").optional(),
	site_event_burst: eventLimitSchema("site_event_burst").optional(),
	address_events_per_minute: eventLimitSchema(
		"address_events_per_minute",
	).optional(),
	address_event_burst: eventLimitSchema("address_event_burst").optional(),
	max_event_names: nameCapSchema("max_event_names").optional(),
	max_property_keys: nameCapSchema("max_property_keys").optional(),
	trait_keys: traitKeysSchema.optional(),
	traits_allow_email: traitsAllowEmailSchema.optional(),
};

/** The API's `require_consent` setting, which may be set back to null. */
export const requireConsentSettingSchema = z
	.boolean()
	.nullable()
	.describe(
		`Whether the site requires the visitor's consent before anything is collected. ${REQUIRE_CONSENT_TEXT} Null means a person has not decided yet, which is what a site made without it holds, and \`doctor\` fails its consent check until a person decides. The config file must decide it.`,
	);

/**
 * Whether ingest holds a site's browser events to its tracking plan (#192),
 * for a site that never chose.
 */
export const DEFAULT_STRICT = false;

/** The API's `strict` setting (#192). */
export const strictSettingSchema = z
	.boolean()
	.describe(
		`Strict mode. When true, ingest holds the site's browser events to its tracking plan (\`GET /v1/sites/{id}/tracking-plan\`): an event whose name the plan does not declare is dropped and counted as \`undeclared_event\`, and a property it does not declare, or whose value has another type, is removed and the event is counted once as \`undeclared_property\` or \`property_type\`. A page view is always declared. With no plan, every custom event is dropped and page views keep no property. A site that never set it follows the default, ${DEFAULT_STRICT}, and then stores everything whatever its plan says. Server events (\`POST /v1/events\`) are held to it the same way. An event the plan does not declare is not written, a property is removed as for the browser, the other events of the request are stored, and the answer counts each by its reason in \`refused\` and \`properties_removed\`. A change reaches ingest at once in the process that made it, and within 30 seconds in any other.`,
	);

/** Scoring limits (#113). The evidence query retains at most 240 page views. */
export const botModeSchema = z
	.enum(["keep", "stop"])
	.describe(
		"After scoring a session as bot, keep later events by default. With stop, drop later events in that session. Events already accepted remain.",
	);
export const botThresholdsSchema = z
	.object({
		speed: z
			.number()
			.int()
			.min(20)
			.max(240)
			.optional()
			.describe("Page views in a minute. Default 60."),
		regular: z
			.number()
			.int()
			.min(8)
			.max(120)
			.optional()
			.describe("Page views at a steady cadence. Default 12."),
		breadth: z
			.number()
			.int()
			.min(15)
			.max(240)
			.optional()
			.describe("Different paths in fifteen seconds. Default 32."),
		script_free: z
			.number()
			.int()
			.min(8)
			.max(240)
			.optional()
			.describe(
				"Page requests without a browser event on a site using the script. Default 12.",
			),
		burst: z
			.number()
			.int()
			.min(5)
			.max(100)
			.optional()
			.describe("Sessions of the same visitor in ten minutes. Default 8."),
	})
	.strict()
	.describe(
		"Overrides for session scoring. Replaced as a whole. An empty object restores the defaults.",
	);
export type BotThresholds = z.infer<typeof botThresholdsSchema>;
/** Initial dashboard selection only. An explicit kind filter replaces it. */
export const defaultKindsSchema = z
	.array(z.enum(ACTOR_KINDS))
	.min(1)
	.max(ACTOR_KINDS.length)
	.refine(
		(values) => new Set(values).size === values.length,
		"Choose each kind once.",
	)
	.meta({
		uniqueItems: true,
		description:
			"The kinds selected when the dashboard opens without a kind filter. Choose at least one, each once. Defaults to person. This setting changes no stored kind.",
	});

/**
 * Declared crawlers (#57). Keep also stores a sessionless event (#213).
 */
export const DECLARED_BOT_MODES = ["count", "drop", "keep"] as const;
export type DeclaredBotMode = (typeof DECLARED_BOT_MODES)[number];
export const DEFAULT_DECLARED_BOTS: DeclaredBotMode = "count";

export const DECLARED_BOTS_TEXT = `What ingest does with a browser event whose user agent names a declared bot from the rules file (a search engine, an AI crawler, a link preview, an SEO tool, a monitor, an archive, a feed reader or an ad network), or is empty. \`count\`, the default, stores no event, visitor or session for it and adds one to a daily count by bot and path, which \`GET /v1/sites/{id}/bots\` reads. Each server process counts at most 200 distinct paths for each bot, site and UTC day, and the rest go to the bot's \`other\` row, so with more than one server process a bot can hold up to 200 paths for each process. \`drop\` stores nothing and counts it as the drop reason \`declared_bot\`. Neither mode writes an event. \`keep\` counts permitted requests and stores them with the rules label and kind \`crawler\`, outside default reports. It applies consent and tracking restrictions, stores no visitor or session and counts each origin independently. Only a bot that says what it is in its user agent is seen, and on the browser path only one that runs the script.`;

/** The API's `declared_bots` setting (#57). */
export const declaredBotsSettingSchema = z
	.enum(DECLARED_BOT_MODES)
	.describe(
		`${DECLARED_BOTS_TEXT} A site that never set it follows the default, \`${DEFAULT_DECLARED_BOTS}\`.`,
	);

/**
 * The traffic rules of a site (#114). A rule names some of the site's own
 * traffic, the team's visits, an uptime monitor, a load test or the
 * end-to-end tests. Internal browser traffic counts by rule. A kind rule
 * labels the session or individual server event instead.
 *
 * Only an authenticated server marker can select every kind (#255).
 */
export const TRAFFIC_RULE_ACTIONS = [
	"internal",
	"bot",
	"crawler",
	"agent",
	"person",
] as const;
export type TrafficRuleAction = (typeof TRAFFIC_RULE_ACTIONS)[number];

/** The most rules a site holds. */
export const MAX_TRAFFIC_RULES = 50;
export const MAX_TRAFFIC_RULE_NAME_LENGTH = 48;
export const MIN_USER_AGENT_TOKEN_LENGTH = 3;
export const MAX_USER_AGENT_TOKEN_LENGTH = 128;
export const MAX_TRAFFIC_MARKER_LENGTH = 64;
/** The longest text taken as an address or a range before it is read. */
const MAX_TRAFFIC_ADDRESS_INPUT_LENGTH = 64;

const RULE_NAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
const MARKER = /^[A-Za-z0-9_-]+$/;
const PRINTABLE_ASCII = /^[ -~]+$/;

export const TRAFFIC_RULE_NAME_RULE = `A rule's name is 1 to ${MAX_TRAFFIC_RULE_NAME_LENGTH} lower case letters, digits and dashes, and does not start or end with a dash.`;
export const TRAFFIC_RULE_NAME_TAKEN =
	"Each rule needs a name of its own, and an earlier rule of the site has this one.";
export const TRAFFIC_RULE_ACTION_REFUSAL =
	"Use internal or bot for marker, internal, bot or crawler for user_agent or address, and internal, person, agent, bot or crawler for server_marker.";
export const TRAFFIC_RULE_ONE_MATCH =
	"A rule matches on exactly one of user_agent, address, marker and server_marker.";
export const TRAFFIC_RULE_USER_AGENT_RULE = `A user agent token is ${MIN_USER_AGENT_TOKEN_LENGTH} to ${MAX_USER_AGENT_TOKEN_LENGTH} printable ASCII characters with no space at either end.`;
export const TRAFFIC_RULE_ADDRESS_RULE =
	"An address is one IPv4 or IPv6 address, or a range written as an address, a slash and a prefix length of at least 1, such as 203.0.113.0/24.";
export const TRAFFIC_RULE_MARKER_RULE = `A marker is 1 to ${MAX_TRAFFIC_MARKER_LENGTH} letters, digits, dashes and underscores.`;
export const TRAFFIC_RULE_USER_AGENT_BROWSER =
	"This token is in the user agent of a browser on the project's list in some version, the headless browser of test tools included, so the rule would hide real visitors or label strangers' automation as the site's own traffic. For your own tests, use a marker or a suffix of your own on the user agent.";

/**
 * The shortest prefix a range of a rule may have, by family (review of #114).
 * A range wider than these covers a share of the internet that no one
 * operator's own traffic needs, and two such halves cover everything, which
 * refusing only `/0` did not stop. /8 still takes 10.0.0.0/8, the widest
 * private range of IPv4, and /16 for IPv6 still takes any block an operator
 * holds. The numbers are this project's choice, not a measured bound.
 */
export const MIN_TRAFFIC_PREFIX = { 4: 8, 6: 16 } as const;

export const TRAFFIC_RULE_ADDRESS_TOO_WIDE = `A range must have a prefix of at least /${MIN_TRAFFIC_PREFIX[4]} for IPv4 and /${MIN_TRAFFIC_PREFIX[6]} for IPv6, because a wider one would hide visitors from a large part of the internet.`;

/** Every run of digits as one `0`, so any version compares as any other. */
const foldDigits = (text: string) => text.replace(/[0-9]+/g, "0");

/** The browsers' user agents folded once, for the refusal of a token. */
let foldedBrowsers: readonly string[] | null = null;

/**
 * True when the token stands as a word in the user agent of an ordinary
 * browser of the list, by the same matcher ingest uses, with every run of
 * digits folded on both sides (recheck of #114). So `Chrome/141.0.0.0` is
 * refused because the list holds `Chrome/143.0.0.0`, and `Windows NT 6.1`
 * because it holds `Windows NT 10.0`. It covers the listed browsers in any
 * version. It is a guard against the obvious mistake and not a promise. A
 * browser or a platform the list lacks is not covered, and the share of
 * `GET /v1/sites/{id}/traffic-rules` and the check of #273 catch the rest.
 * The token is the operator's, at most 128 characters, so the one regular
 * expression here runs on no text a visitor wrote.
 */
export function holdsBrowserToken(token: string): boolean {
	if (foldedBrowsers === null) {
		foldedBrowsers = MAINSTREAM_BROWSER_USER_AGENTS.flatMap((userAgent) => {
			const folded = foldUserAgent(userAgent);
			return folded === null ? [] : [foldDigits(folded)];
		});
	}
	const folded = foldDigits(asciiLower(token));
	return foldedBrowsers.some((userAgent) => hasWord(userAgent, folded));
}

/** True for a range no wider than the shortest prefix of its family. */
export function isNarrowEnoughRange(value: string): boolean {
	const entry =
		value.length > MAX_TRAFFIC_ADDRESS_INPUT_LENGTH
			? null
			: parseProxyEntry(value);
	if (entry === null) return true;
	return (
		entry.prefix === null || entry.prefix >= MIN_TRAFFIC_PREFIX[entry.family]
	);
}

export const TOO_MANY_TRAFFIC_RULES = `A site holds at most ${MAX_TRAFFIC_RULES} traffic rules.`;

export function isTrafficRuleName(value: string): boolean {
	return value.length <= MAX_TRAFFIC_RULE_NAME_LENGTH && RULE_NAME.test(value);
}

export function isUserAgentToken(value: string): boolean {
	return (
		value.length >= MIN_USER_AGENT_TOKEN_LENGTH &&
		value.length <= MAX_USER_AGENT_TOKEN_LENGTH &&
		PRINTABLE_ASCII.test(value) &&
		value.trim() === value
	);
}

export function isTrafficMarker(value: string): boolean {
	return value.length <= MAX_TRAFFIC_MARKER_LENGTH && MARKER.test(value);
}

/** The address or range in its one spelling, or null. `/0` is refused. */
export function normalizeTrafficAddress(value: string): string | null {
	if (value.length > MAX_TRAFFIC_ADDRESS_INPUT_LENGTH) return null;
	return parseProxyEntry(value)?.text ?? null;
}

export const trafficRuleSchema = z
	.object({
		name: z
			.string()
			.refine(isTrafficRuleName, TRAFFIC_RULE_NAME_RULE)
			.describe(
				`The rule's name, 1 to ${MAX_TRAFFIC_RULE_NAME_LENGTH} lower case letters, digits and dashes, unique on the site. What the rule counted is kept under it, so renaming a rule starts a new count.`,
			),
		action: z
			.enum(TRAFFIC_RULE_ACTIONS, { error: TRAFFIC_RULE_ACTION_REFUSAL })
			.describe(TRAFFIC_RULE_ACTION_REFUSAL),
		user_agent: z
			.string()
			.refine(isUserAgentToken, TRAFFIC_RULE_USER_AGENT_RULE)
			.refine(
				(value) => !isUserAgentToken(value) || !holdsBrowserToken(value),
				TRAFFIC_RULE_USER_AGENT_BROWSER,
			)
			.optional()
			.describe(
				"A token of the request's `User-Agent` header, such as the name an uptime monitor sends. It is compared in ASCII lower case with the first 512 characters of the header, and only where no letter or digit stands right before or after it, so `my-pinger` matches `my-pinger/1.0` and not `xmy-pingers`. It is plain text, never a pattern. A token that the user agent of a browser on the project's list holds in any version, such as `Mozilla`, `Chrome/141.0.0.0`, `Windows NT 6.1` or `CrOS`, is refused, because the rule would hide real visitors. That is a guard against the obvious mistake and not a promise. A browser the list lacks is not covered, and each rule's share in `GET /v1/sites/{id}/traffic-rules` is what shows the rest.",
			),
		address: z
			.string()
			.refine(
				(value) => normalizeTrafficAddress(value) !== null,
				TRAFFIC_RULE_ADDRESS_RULE,
			)
			.refine(isNarrowEnoughRange, TRAFFIC_RULE_ADDRESS_TOO_WIDE)
			.optional()
			.describe(
				"One IPv4 or IPv6 address, or a range such as `203.0.113.0/24`. It is compared in memory with the client address, the one ingest reads after the trusted proxies of `METRICS_TRUSTED_PROXIES`, and the client address is dropped afterwards and never stored. The range is stored in its normalised form. A range wider than /8 for IPv4 or /16 for IPv6 is refused. A private range such as `10.0.0.0/8` holds every request on an install whose proxy is not named in `METRICS_TRUSTED_PROXIES`.",
			),
		server_marker: z
			.string()
			.refine(isTrafficMarker, TRAFFIC_RULE_MARKER_RULE)
			.optional()
			.describe(
				"Exact marker on a server event sent with an ingest key. Never matched against browser input.",
			),
		marker: z
			.string()
			.refine(isTrafficMarker, TRAFFIC_RULE_MARKER_RULE)
			.optional()
			.describe(
				"A value the site puts on its own tracker tag with `data-marker`, or on the module with the `marker` option, which the tracker then sends with every page view, custom event and identify and with the question of `ids()`. Compared exactly, case included. It marks pages, not people. Every visitor of a page whose tag carries it sends it, so a marker shipped to production by mistake hides the whole site. Anyone can send it. A bot label can affect an entire shared session.",
			),
	})
	.strict()
	.superRefine((rule, context) => {
		const matchers = [
			rule.user_agent,
			rule.address,
			rule.marker,
			rule.server_marker,
		].filter((value) => value !== undefined);
		if (
			rule.server_marker === undefined &&
			(rule.action === "agent" ||
				rule.action === "person" ||
				(rule.action === "crawler" && rule.marker !== undefined))
		)
			context.addIssue({
				code: "custom",
				message: TRAFFIC_RULE_ACTION_REFUSAL,
				path: ["action"],
			});
		if (matchers.length !== 1) {
			context.addIssue({ code: "custom", message: TRAFFIC_RULE_ONE_MATCH });
		}
	})
	.describe(
		"One traffic rule. It has a name, an action and exactly one of `user_agent`, `address`, `marker` and `server_marker`.",
	);

export type TrafficRule = z.output<typeof trafficRuleSchema>;

/** The text that says what the setting does, for the API, the file and the CLI. */
export const TRAFFIC_RULES_TEXT =
	"The first matching rule wins. Internal hides an event. Browser traffic marked internal counts by rule and UTC day, and server events appear only in refused.internal. Other actions label the session or the individual server event. A browser marker can only select internal or bot. A user agent or address can also select crawler. Only server_marker can select person or agent. A list replaces all rules, up to 50. Empty by default.";
/** The API's `traffic_rules` setting (#114). */
export const trafficRulesSettingSchema = z
	.array(trafficRuleSchema)
	.max(MAX_TRAFFIC_RULES, TOO_MANY_TRAFFIC_RULES)
	.superRefine((rules, context) => {
		const seen = new Set<string>();
		rules.forEach((rule, index) => {
			if (seen.has(rule.name)) {
				context.addIssue({
					code: "custom",
					message: TRAFFIC_RULE_NAME_TAKEN,
					path: [index, "name"],
				});
			}
			seen.add(rule.name);
		});
	})
	.describe(TRAFFIC_RULES_TEXT);

/**
 * The rules as they are stored: each address in its one spelling and only
 * the keys a rule has. Call it on rules the schema has checked.
 */
export function normalizeTrafficRules(
	rules: readonly TrafficRule[],
): TrafficRule[] {
	return rules.map((rule) => ({
		name: rule.name,
		action: rule.action,
		...(rule.user_agent === undefined ? {} : { user_agent: rule.user_agent }),
		...(rule.address === undefined
			? {}
			: {
					address: normalizeTrafficAddress(rule.address) ?? rule.address,
				}),
		...(rule.server_marker === undefined
			? {}
			: { server_marker: rule.server_marker }),
		...(rule.marker === undefined ? {} : { marker: rule.marker }),
	}));
}

/** The API's `respect_gpc` setting. */
export const respectGpcSettingSchema = z
	.boolean()
	.describe(
		`${RESPECT_GPC_TEXT} A site that never set it follows the default, ${DEFAULT_RESPECT_GPC}.`,
	);
