import {
	ANALYTICS_MODE_LOCKED,
	type AnalyticsMode,
	analyticsModeSchema,
	type BotThresholds,
	botModeSchema,
	botThresholdsSchema,
	cookieLifetimeSchema,
	currencySchema,
	DECLARED_BOT_MODES,
	DEFAULT_ATTRIBUTION_LOOKBACK_DAYS,
	DEFAULT_ATTRIBUTION_SETTLE_DAYS,
	DEFAULT_DECLARED_BOTS,
	DEFAULT_RESPECT_GPC,
	DEFAULT_TRAITS_ALLOW_EMAIL,
	type DeclaredBotMode,
	declaredBotsSettingSchema,
	defaultKindsSchema,
	emailSettingsSchema,
	errorBody,
	errorBodySchema,
	hostnamesSchema,
	identityModeSchema,
	normalizeTrafficRules,
	PRIVACY_SETTINGS_REFUSAL,
	polarResolvedSchema,
	polarSettingsSchema,
	REQUIRE_SITE_TAG_TEXT,
	requireConsentSettingSchema,
	resolveStripeSettings,
	respectGpcSettingSchema,
	retentionMonthsSchema,
	STRIPE_ACCOUNT_ID_SOURCES,
	type StripeSettingsInput,
	searchConsoleSchema,
	siteNameSchema,
	siteSettingsShape,
	siteSlugSchema,
	strictSettingSchema,
	stripeSettingsSchema,
	TRAFFIC_RULE_ACTIONS,
	type TrafficRule,
	timeZoneSchema,
	trafficRulesSettingSchema,
} from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { AppEnv } from "../app.js";
import { accessOf, onlySiteOf } from "../auth/access.js";
import { isFormPost } from "../auth/origin.js";
import { FORM_REDIRECTS, isJson, sameOriginForms } from "../auth/routes.js";
import { sendError } from "../errors.js";
import type { TrackingPlans } from "../ingest.js";
import {
	EVENT_LIMIT_KEYS,
	EVENT_LIMIT_SETTINGS,
	type EventLimitSetting,
} from "../ingest-limits.js";
import {
	NAME_CAP_KEYS,
	NAME_CAP_SETTINGS,
	type NameCapSetting,
} from "../name-register.js";
import {
	ModeLockedError,
	PrivacySettingsError,
	SITE_SORT_FIELDS,
	type Site,
	SiteConflictError,
	type SiteSettings,
	type SiteStore,
	SiteTimeZoneError,
} from "../store/site-store.js";
import { normalizeHostname } from "./validate.js";

/**
 * The site routes under `/v1/sites`.
 *
 * They sit behind the owner's session (#47). The gate in `auth/routes.ts`
 * answers 401 without one, and 403 for a write made with the session's
 * cookie that does not carry its CSRF token.
 *
 * The site key is public. The tracker script names its site with it, so
 * anyone who loads a page can read it. It identifies a site and it is not
 * authentication. The list of host names is what ingest will check events
 * against (#66). It stops accidents and it is not authentication either.
 */

const requestIdHeader = z.object({
	"x-request-id": z.string().describe("Made by the server for each request."),
});

const ACCESS_NOTE =
	"Needs the owner's session. A write made with the session's cookie also needs its CSRF token in `x-csrf-token`. Or an API key in `Authorization: Bearer`, with the `read` scope for a read and `manage` for a write, which needs no CSRF token. A key restricted to one site gets 404 for any other site, sees only its own site in the list and cannot create a site or change email grants. Changing email grants requires read and manage on every site. The site key it returns is public and is not authentication.";

const nameSchema = siteNameSchema;
const slugSchema = siteSlugSchema;

/**
 * The keys that exist. Any other key is refused, never stored. The fields
 * and their limits come from `packages/core`, which the config file's schema
 * is built from too (#82).
 */
const settingsSchema = z
	.object({
		...siteSettingsShape,
		analytics_mode: analyticsModeSchema.optional(),
		require_consent: requireConsentSettingSchema.optional(),
		respect_gpc: respectGpcSettingSchema.optional(),
		strict: strictSettingSchema.optional(),
		bots: botModeSchema.optional(),
		bot_thresholds: botThresholdsSchema.optional(),
		default_kinds: defaultKindsSchema.optional(),
		declared_bots: declaredBotsSettingSchema.optional(),
		stripe: stripeSettingsSchema.optional(),
		polar: polarSettingsSchema.nullable().optional(),
		email: emailSettingsSchema.nullable().optional(),
		traffic_rules: trafficRulesSettingSchema.optional(),
	})
	.strict()
	.describe(
		"The site's settings. A key left out keeps its value on a change. For an upgraded site awaiting a decision, setting `retention_months` enables permanent removal of older native history on the next successful purge. On create a list left out is an empty list, `traffic_rules` included, and `retention_months`, `stale_after_minutes`, `attribution_lookback_days`, `attribution_settle_days`, the limits on rate, the caps on names and keys, `respect_gpc`, `strict`, `traits_allow_email`, `declared_bots` and `stripe` left out follow their defaults, and `require_consent` left out is null. `stripe` is given whole and replaces what the site held. Any other key is refused.",
	);

const siteSchema = z
	.object({
		id: z.uuid(),
		slug: z.string(),
		name: z.string(),
		hostnames: z.array(z.string()),
		site_key: z
			.string()
			.describe(
				"Made by the server. Public. The script names its site with it. It is not a secret and not authentication, and it cannot be set or changed through the API.",
			),
		time_zone: z.string(),
		base_currency: z.string(),
		settings: z.object({
			search_console: searchConsoleSchema.nullable().optional(),
			polar: polarResolvedSchema.nullable().optional(),
			email: emailSettingsSchema.nullable().optional(),
			analytics_mode: analyticsModeSchema,
			identity_mode: identityModeSchema,
			cookie_lifetime: cookieLifetimeSchema,
			marker_automation: z.boolean(),
			primary_funnel: siteSettingsShape.primary_funnel,
			retention_months: retentionMonthsSchema
				.nullable()
				.describe(
					"The site's retention window in UTC calendar months. New sites default to 24. A null result means no valid window is set. For an upgraded site, explicitly set 1 to 120 months to enable purging, including while archived. Null cannot be written.",
				),
			excluded_paths: z.array(z.string()),
			allowed_params: z.array(z.string()),
			stale_after_minutes: z
				.number()
				.int()
				.describe(
					"The value in force, which is the default of 2880 for a site that never set one.",
				),
			attribution_lookback_days: z
				.number()
				.int()
				.describe(
					`The lookback window of last touch in days (#18), which is the default of ${DEFAULT_ATTRIBUTION_LOOKBACK_DAYS} for a site that never set one.`,
				),
			attribution_settle_days: z
				.number()
				.int()
				.describe(
					`The settle window of late resolution in days (#24), which is the default of ${DEFAULT_ATTRIBUTION_SETTLE_DAYS} for a site that never set one.`,
				),
			...Object.fromEntries(
				EVENT_LIMIT_KEYS.map((key) => [
					key,
					z
						.number()
						.int()
						.describe(
							`The value in force, which is the default of ${EVENT_LIMIT_SETTINGS[key].default} for a site that never set one.`,
						),
				]),
			),
			...Object.fromEntries(
				NAME_CAP_KEYS.map((key) => [
					key,
					z
						.number()
						.int()
						.describe(
							`The cap in force (#180), which is the default of ${NAME_CAP_SETTINGS[key].default} for a site that never set one.`,
						),
				]),
			),
			require_consent: z
				.boolean()
				.nullable()
				.describe(
					"Whether the site requires the visitor's consent before anything is collected, or null when a person has not decided yet. True means ingest drops a browser event or identify without `consent: true` and counts it as `consent_missing`. Null takes events as false does, and `doctor` fails its consent check until a person decides.",
				),
			respect_gpc: z
				.boolean()
				.describe(
					`The value in force, which is the default of ${DEFAULT_RESPECT_GPC} for a site that never set one. True means ingest drops a browser event or identify whose request carries \`Sec-GPC: 1\` and counts it as \`gpc\`.`,
				),
			strict: z
				.boolean()
				.describe(
					"Strict mode (#192). True when ingest holds the site's browser events to its tracking plan, `GET /v1/sites/{id}/tracking-plan`. False, the default, stores everything.",
				),
			trait_keys: z
				.array(z.string())
				.describe(
					"The traits the site accepts on an identify (#178). Empty, the default, accepts none. A trait with another key is dropped and counted as `trait_not_allowed`.",
				),
			traits_allow_email: z
				.boolean()
				.describe(
					`Whether a trait value that holds an email address is stored (#178). The default is ${DEFAULT_TRAITS_ALLOW_EMAIL}, and then such a value is dropped and counted as \`trait_email\`.`,
				),
			bots: botModeSchema,
			bot_thresholds: botThresholdsSchema,
			default_kinds: defaultKindsSchema,
			declared_bots: z
				.enum(DECLARED_BOT_MODES)
				.describe(
					`What ingest does with a browser event from a declared bot (#57), the value in force, which is \`${DEFAULT_DECLARED_BOTS}\` for a site that never set one. \`count\` adds it to the counts of \`GET /v1/sites/{id}/bots\` and stores no event. \`drop\` stores nothing and counts it as \`declared_bot\`. \`keep\` counts permitted requests and stores crawler events without a visitor or session.`,
				),
			stripe: z
				.object({
					account_id_from: z
						.enum(STRIPE_ACCOUNT_ID_SOURCES)
						.describe(
							"Where the account id of a Stripe checkout is read (#36), the value in force, which is `none` for a site that never set one.",
						),
					account_id_key: z
						.string()
						.nullable()
						.describe(
							"The metadata key of the account id, for `checkout_metadata` and `subscription_metadata`, and null otherwise.",
						),
					require_site_tag: z.boolean().describe(REQUIRE_SITE_TAG_TEXT),
					products: z
						.array(z.string())
						.describe(
							"The products and prices that are the site's (#264), empty for a site that names none.",
						),
				})
				.describe(
					"How Stripe money is read for the site (#36), with every default filled in.",
				),
			traffic_rules: z
				.array(
					z.object({
						name: z.string(),
						action: z.enum(TRAFFIC_RULE_ACTIONS),
						user_agent: z.string().optional(),
						address: z.string().optional(),
						marker: z.string().optional(),
						server_marker: z.string().optional(),
					}),
				)
				.describe(
					"The site's traffic rules (#114), in the order ingest checks them, each with an address in its normalised form. Empty by default. Kind rules label sessions or server events. The counts at `GET /v1/sites/{id}/traffic-rules` cover only internal browser traffic.",
				),
		}),
		archived_at: z.iso
			.datetime()
			.nullable()
			.describe(
				"When the site was archived, or null. An archived site stops accepting events and is left out of the list unless asked for. Configured retention still applies while archived.",
			),
		pinned: z
			.boolean()
			.describe(
				"True when the owner pinned the site to the top of the Sites page. Read only: set and cleared with `PUT` and `DELETE` on `/v1/sites/{id}/pin`, or `POST` with `pinned`, and a body that names it is refused. It is a preference of the install and not a setting.",
			),
		demo: z
			.boolean()
			.describe(
				"True for a site that the demo data commands made. Read only: it cannot be set or changed through the API, and a body that names it is refused.",
			),
		created_at: z.iso.datetime(),
		updated_at: z.iso.datetime(),
	})
	.meta({ id: "Site" });

const createBodySchema = z
	.object({
		name: nameSchema,
		slug: slugSchema,
		hostnames: hostnamesSchema,
		time_zone: timeZoneSchema.default("UTC"),
		base_currency: currencySchema.default("USD"),
		settings: settingsSchema.default({}),
	})
	// An unknown key, such as a site key, is refused and never ignored.
	.strict()
	.meta({ id: "CreateSite" });

const updateBodySchema = z
	.object({
		name: nameSchema,
		slug: slugSchema,
		hostnames: hostnamesSchema.describe(
			`${hostnamesSchema.description} The list replaces the whole list.`,
		),
		time_zone: timeZoneSchema,
		base_currency: currencySchema,
		settings: settingsSchema,
		archived: z
			.boolean()
			.describe("True archives the site. False restores it."),
	})
	.partial()
	.strict()
	.refine((body) => Object.keys(body).length > 0)
	.meta({ id: "UpdateSite" });

const idParamSchema = z.object({
	id: z.uuid().describe("The site's id, a UUID made by the database."),
});

const listQuerySchema = z.object({
	q: z
		.string()
		.max(100)
		.optional()
		.describe(
			"Search text, matched anywhere in the name, the slug and the host names, without regard to case. Plain text. Characters such as % and _ mean themselves.",
		),
	sort: z.enum(SITE_SORT_FIELDS).default("name"),
	direction: z.enum(["asc", "desc"]).default("asc"),
	include_archived: z
		.enum(["true", "false"])
		.default("false")
		.describe("Archived sites are left out unless this is true."),
	limit: z.coerce.number().int().min(1).max(500).default(100),
});

const errorResponse = (description: string) => ({
	description,
	content: { "application/json": { schema: errorBodySchema } },
	headers: requestIdHeader,
});

const unauthorizedResponse = errorResponse(
	"No live session of the owner and no live API key. Sign in first (#47), or send a key (#55).",
);
const forbiddenResponse = errorResponse(
	"Signed in with the cookie, but the CSRF token is missing or wrong, or an API key without the `manage` scope.",
);
const readForbiddenResponse = errorResponse(
	"An API key without the `read` scope.",
);
const notFoundResponse = errorResponse(
	"No site has this id, or an API key restricted to another site asked for it.",
);
const validationResponse = errorResponse(
	"The request is readable and does not match the schema. `fields` names schema fields only.",
);
const internalResponse = errorResponse(
	"An unexpected error. Every route can answer this.",
);

export const createSiteRoute = createRoute({
	method: "post",
	path: "/sites",
	summary: "Create a site",
	description: `Makes a site and returns it with its public site key. The analytics mode defaults to Privacy. Set settings.analytics_mode to extended to opt in to attribution, user accounts and timelines. Privacy refuses persistent identity, custom cookie lifetimes, extra URL parameters, user traits and Stripe configuration. ${ACCESS_NOTE} The host names are checked and normalised, and a host name belongs to one site only.`,
	request: {
		body: {
			required: true,
			content: { "application/json": { schema: createBodySchema } },
		},
	},
	responses: {
		201: {
			description: "The site, with the key the server made for it.",
			content: { "application/json": { schema: siteSchema } },
			headers: requestIdHeader,
		},
		400: validationResponse,
		409: errorResponse(
			"The slug or a host name belongs to another site. `fields` names `slug` or `hostnames`, never the value.",
		),
		401: unauthorizedResponse,
		403: errorResponse(
			"Signed in with the cookie, but the CSRF token is missing or wrong, or an API key without the `manage` scope, or a key restricted to one site, which cannot create a site or change email grants.",
		),
		500: internalResponse,
	},
});

export const listSitesRoute = createRoute({
	method: "get",
	path: "/sites",
	summary: "List sites",
	description: `Lists sites with search, a sort field from a fixed list and a limit. Archived sites are left out unless asked for. ${ACCESS_NOTE}`,
	request: { query: listQuerySchema },
	responses: {
		200: {
			description: "The sites that match, sorted.",
			content: {
				"application/json": {
					schema: z.object({ sites: z.array(siteSchema) }),
				},
			},
			headers: requestIdHeader,
		},
		400: validationResponse,
		401: unauthorizedResponse,
		403: readForbiddenResponse,
		500: internalResponse,
	},
});

export const showSiteRoute = createRoute({
	method: "get",
	path: "/sites/{id}",
	summary: "Show a site",
	description: `Shows one site, archived or not. ${ACCESS_NOTE}`,
	request: { params: idParamSchema },
	responses: {
		200: {
			description: "The site.",
			content: { "application/json": { schema: siteSchema } },
			headers: requestIdHeader,
		},
		400: validationResponse,
		404: notFoundResponse,
		401: unauthorizedResponse,
		403: readForbiddenResponse,
		500: internalResponse,
	},
});

export const updateSiteRoute = createRoute({
	method: "patch",
	path: "/sites/{id}",
	summary: "Change a site, archive it or restore it",
	description: `Changes the fields it is given on the one site it names. Omit settings.analytics_mode or repeat its current value. The mode cannot change even on an empty site. Privacy refuses persistent identity, custom cookie lifetimes, extra URL parameters, user traits and Stripe configuration. \`archived\` set to true archives the site, and false restores it. The site key and the id cannot be changed, and a body that names them is refused. A new list of host names replaces the old one. An archived site keeps its host names. A key restricted to one site may change its own site's other fields, but not its \`slug\` or \`hostnames\`, which need the owner or a key for every site, so that a 409 never tells it what other sites hold. ${ACCESS_NOTE}`,
	request: {
		params: idParamSchema,
		body: {
			required: true,
			content: { "application/json": { schema: updateBodySchema } },
		},
	},
	responses: {
		200: {
			description: "The site as it is now.",
			content: { "application/json": { schema: siteSchema } },
			headers: requestIdHeader,
		},
		400: validationResponse,
		404: notFoundResponse,
		409: errorResponse(
			"The requested analytics mode differs from the original mode, or the slug or a host name belongs to another site. `fields` names `settings.analytics_mode`, `slug` or `hostnames`, never the value.",
		),
		401: unauthorizedResponse,
		403: errorResponse(
			"Signed in with the cookie, but the CSRF token is missing or wrong, or an API key without the `manage` scope, or a key restricted to one site that names `slug` or `hostnames`. Refused before any uniqueness check.",
		),
		500: internalResponse,
	},
});

const pinSchema = z
	.object({
		id: z.uuid(),
		pinned: z.boolean().describe("Whether the site is pinned now."),
	})
	.meta({ id: "SitePin" });

const PIN_NOTE =
	"A pin is a preference of the install and not a setting of the site, so it is not in the settings and not in any config file. An install has one owner in version 1, so the pin belongs to the install. It never changes the site's `updated_at`. An archived site can be pinned.";

export const pinSiteRoute = createRoute({
	method: "put",
	path: "/sites/{id}/pin",
	summary: "Pin a site",
	description: `Pins the site to the top of the Sites page and of the summary. Pinning a pinned site changes nothing. ${PIN_NOTE} ${ACCESS_NOTE}`,
	request: { params: idParamSchema },
	responses: {
		200: {
			description: "The site's pinned state, which is now true.",
			content: { "application/json": { schema: pinSchema } },
			headers: requestIdHeader,
		},
		400: validationResponse,
		404: notFoundResponse,
		401: unauthorizedResponse,
		403: forbiddenResponse,
		500: internalResponse,
	},
});

export const unpinSiteRoute = createRoute({
	method: "delete",
	path: "/sites/{id}/pin",
	summary: "Unpin a site",
	description: `Removes the pin. Unpinning a site that is not pinned changes nothing. ${PIN_NOTE} ${ACCESS_NOTE}`,
	request: { params: idParamSchema },
	responses: {
		200: {
			description: "The site's pinned state, which is now false.",
			content: { "application/json": { schema: pinSchema } },
			headers: requestIdHeader,
		},
		400: validationResponse,
		404: notFoundResponse,
		401: unauthorizedResponse,
		403: forbiddenResponse,
		500: internalResponse,
	},
});

const setPinJsonSchema = z
	.object({
		pinned: z.boolean().describe("True pins the site. False removes the pin."),
	})
	.strict()
	.meta({ id: "SetSitePin" });

/** What the pin button of the Sites page sends (#147). */
const setPinFormSchema = z.object({
	pinned: z
		.enum(["true", "false"])
		.describe("`true` pins the site. `false` removes the pin."),
	csrf_token: z
		.string()
		.optional()
		.describe(
			"The session's CSRF token. The gate reads it and the route does not.",
		),
});

export const setPinRoute = createRoute({
	method: "post",
	path: "/sites/{id}/pin",
	summary: "Pin or unpin a site, from a form or with JSON",
	description: `Sets the pin to \`pinned\`, as \`PUT\` does for true and \`DELETE\` for false, by the method an HTML form has. The pin button of the Sites page is such a form (#147). It takes JSON, or a form (\`application/x-www-form-urlencoded\`) with \`pinned\` set to \`true\` or \`false\` and the session's CSRF token in the field \`csrf_token\`. A form must show that it came from a page on this origin, with \`Origin\` or \`Sec-Fetch-Site\`, and is answered with a 303 to \`/\`, the Sites page. A request that a browser marks as made by a page on another origin is refused with 403. ${PIN_NOTE} ${ACCESS_NOTE}`,
	middleware: [sameOriginForms],
	request: {
		params: idParamSchema,
		body: {
			required: false,
			content: {
				"application/json": { schema: setPinJsonSchema },
				"application/x-www-form-urlencoded": { schema: setPinFormSchema },
			},
		},
	},
	responses: {
		200: {
			description: "The site's pinned state, as it is now.",
			content: { "application/json": { schema: pinSchema } },
			headers: requestIdHeader,
		},
		303: {
			description: "A form was handled. Always `/`, the Sites page.",
			headers: z.object({
				"x-request-id": z
					.string()
					.describe("Made by the server for each request."),
				location: z
					.string()
					.describe(
						"A fixed path of the dashboard. Nothing from the request is in it.",
					),
			}),
		},
		400: errorResponse(
			"The body is not JSON or a form, or does not match the schema. `fields` names schema fields only.",
		),
		404: notFoundResponse,
		401: unauthorizedResponse,
		403: errorResponse(
			"Signed in with the cookie, but the CSRF token is missing or wrong, a form that did not come from this origin, a request that a browser marks as sent by a page on another origin, or an API key without the `manage` scope.",
		),
		500: internalResponse,
	},
});

/** A list written twice is kept once, in the order first given. */
function unique(list: string[] | undefined): string[] | undefined {
	return list === undefined ? undefined : [...new Set(list)];
}

function normalizeSettings(
	settings: {
		analytics_mode?: AnalyticsMode | undefined;
		identity_mode?: SiteSettings["identity_mode"] | undefined;
		cookie_lifetime?: string | undefined;
		marker_automation?: boolean | undefined;
		primary_funnel?: SiteSettings["primary_funnel"];
		retention_months?: number | undefined;
		excluded_paths?: string[] | undefined;
		allowed_params?: string[] | undefined;
		stale_after_minutes?: number | undefined;
		attribution_lookback_days?: number | undefined;
		attribution_settle_days?: number | undefined;
		require_consent?: boolean | null | undefined;
		respect_gpc?: boolean | undefined;
		strict?: boolean | undefined;
		trait_keys?: string[] | undefined;
		traits_allow_email?: boolean | undefined;
		bots?: "keep" | "stop" | undefined;
		bot_thresholds?: BotThresholds | undefined;
		default_kinds?: import("@folkstats/core").ActorKind[] | undefined;
		declared_bots?: DeclaredBotMode | undefined;
		search_console?: SiteSettings["search_console"];
		polar?: SiteSettings["polar"];
		email?: SiteSettings["email"];
		stripe?: StripeSettingsInput | undefined;
		traffic_rules?: TrafficRule[] | undefined;
	} & Partial<Record<EventLimitSetting | NameCapSetting, number | undefined>>,
): Partial<SiteSettings> {
	const excluded = unique(settings.excluded_paths);
	const allowed = unique(settings.allowed_params);
	const traitKeys = unique(settings.trait_keys);
	return {
		...(settings.identity_mode && { identity_mode: settings.identity_mode }),
		...(settings.retention_months !== undefined && {
			retention_months: settings.retention_months,
		}),
		...(settings.marker_automation !== undefined && {
			marker_automation: settings.marker_automation,
		}),
		...(settings.primary_funnel !== undefined && {
			primary_funnel: settings.primary_funnel,
		}),
		...(settings.cookie_lifetime && {
			cookie_lifetime: settings.cookie_lifetime,
		}),
		...(settings.analytics_mode && { analytics_mode: settings.analytics_mode }),
		...(excluded === undefined ? {} : { excluded_paths: excluded }),
		...(allowed === undefined ? {} : { allowed_params: allowed }),
		...(settings.stale_after_minutes === undefined
			? {}
			: { stale_after_minutes: settings.stale_after_minutes }),
		...(settings.attribution_lookback_days === undefined
			? {}
			: { attribution_lookback_days: settings.attribution_lookback_days }),
		...(settings.attribution_settle_days === undefined
			? {}
			: { attribution_settle_days: settings.attribution_settle_days }),
		...Object.fromEntries(
			[...EVENT_LIMIT_KEYS, ...NAME_CAP_KEYS].flatMap((key) =>
				settings[key] === undefined ? [] : [[key, settings[key]]],
			),
		),
		// Null is a value here. It sets the choice back to not decided.
		...(settings.require_consent === undefined
			? {}
			: { require_consent: settings.require_consent }),
		...(settings.respect_gpc === undefined
			? {}
			: { respect_gpc: settings.respect_gpc }),
		...(settings.strict === undefined ? {} : { strict: settings.strict }),
		...(traitKeys === undefined ? {} : { trait_keys: traitKeys }),
		...(settings.traits_allow_email === undefined
			? {}
			: { traits_allow_email: settings.traits_allow_email }),
		...(settings.bots && { bots: settings.bots }),
		...(settings.default_kinds && { default_kinds: settings.default_kinds }),
		...(settings.bot_thresholds && { bot_thresholds: settings.bot_thresholds }),
		...(settings.declared_bots === undefined
			? {}
			: { declared_bots: settings.declared_bots }),
		// Given whole, so a key left out inside it takes its default.
		...(settings.search_console === undefined
			? {}
			: { search_console: settings.search_console }),
		...(settings.email === undefined ? {} : { email: settings.email }),
		...(settings.polar === undefined ? {} : { polar: settings.polar }),
		...(settings.stripe === undefined
			? {}
			: { stripe: resolveStripeSettings(settings.stripe) }),
		...(settings.traffic_rules === undefined
			? {}
			: { traffic_rules: normalizeTrafficRules(settings.traffic_rules) }),
	};
}

function present(site: Site) {
	return {
		id: site.id,
		slug: site.slug,
		name: site.name,
		hostnames: site.hostnames,
		site_key: site.siteKey,
		time_zone: site.timeZone,
		base_currency: site.baseCurrency,
		settings: site.settings,
		archived_at:
			site.archivedAt === null ? null : site.archivedAt.toISOString(),
		pinned: site.pinnedAt !== null,
		demo: site.isDemo,
		created_at: site.createdAt.toISOString(),
		updated_at: site.updatedAt.toISOString(),
	};
}

/** Normalised, and a host name written twice is kept once, in the order first given. */
function normalizeList(hostnames: string[]): string[] {
	const seen = new Set<string>();
	for (const hostname of hostnames) {
		// The schema already refused anything that is null here.
		const normal = normalizeHostname(hostname);
		if (normal !== null) seen.add(normal);
	}
	return [...seen];
}

export function mountSiteRoutes(
	v1: OpenAPIHono<AppEnv>,
	sites: SiteStore,
	/** Reloaded for a site whose `strict` setting a request set (#192). */
	plans?: TrackingPlans,
) {
	/**
	 * A change of `strict` reaches ingest before the answer, in this process.
	 * A reload that fails is logged, and the timer catches up.
	 */
	const strictChanged = async (
		settings: { strict?: boolean | undefined } | undefined,
		siteId: string,
	) => {
		if (settings?.strict !== undefined) await plans?.reload?.(siteId);
	};

	function mayGrant(c: Parameters<typeof accessOf>[0]) {
		const access = accessOf(c);
		return (
			access.kind === "owner" ||
			(access.siteId === null && access.scopes.includes("read"))
		);
	}
	v1.openapi(createSiteRoute, async (c) => {
		const body = c.req.valid("json");
		if (body.settings?.email !== undefined && !mayGrant(c))
			return sendError(c, "forbidden");
		try {
			const site = await sites.create({
				slug: body.slug,
				name: body.name,
				hostnames: normalizeList(body.hostnames),
				timeZone: body.time_zone,
				baseCurrency: body.base_currency,
				settings: normalizeSettings(body.settings),
			});
			await strictChanged(body.settings, site.id);
			return c.json(present(site), 201);
		} catch (error) {
			if (error instanceof PrivacySettingsError)
				return c.json(
					errorBody(
						"validation_failed",
						PRIVACY_SETTINGS_REFUSAL,
						c.get("requestId"),
						error.fields,
					),
					400,
				);
			if (error instanceof SiteConflictError) {
				return sendError(c, "conflict", [error.field]);
			}
			if (error instanceof SiteTimeZoneError) {
				return sendError(c, "validation_failed", ["time_zone"]);
			}
			throw error;
		}
	});

	v1.openapi(listSitesRoute, async (c) => {
		const query = c.req.valid("query");
		// A key restricted to a site sees that site and no other (#55).
		const only = onlySiteOf(c);
		const found = await sites.list({
			...(only === null ? {} : { onlyId: only }),
			...(query.q === undefined ? {} : { search: query.q }),
			sort: query.sort,
			direction: query.direction,
			includeArchived: query.include_archived === "true",
			limit: query.limit,
		});
		return c.json({ sites: found.map(present) }, 200);
	});

	v1.openapi(showSiteRoute, async (c) => {
		const site = await sites.get(c.req.valid("param").id);
		if (site === null) return sendError(c, "not_found");
		return c.json(present(site), 200);
	});

	v1.openapi(updateSiteRoute, async (c) => {
		const body = c.req.valid("json");
		// A key restricted to a site may not set its slug or host names. A 409
		// would tell it which values other sites hold, and host names decide
		// which origins ingest answers. Refused before any uniqueness check, so
		// a taken value and a free one get the same answer (#165).
		if (
			(onlySiteOf(c) !== null &&
				(body.slug !== undefined || body.hostnames !== undefined)) ||
			(body.settings?.email !== undefined && !mayGrant(c))
		) {
			return sendError(c, "forbidden");
		}
		try {
			const site = await sites.update(c.req.valid("param").id, {
				...(body.slug === undefined ? {} : { slug: body.slug }),
				...(body.name === undefined ? {} : { name: body.name }),
				...(body.hostnames === undefined
					? {}
					: { hostnames: normalizeList(body.hostnames) }),
				...(body.time_zone === undefined ? {} : { timeZone: body.time_zone }),
				...(body.base_currency === undefined
					? {}
					: { baseCurrency: body.base_currency }),
				...(body.settings === undefined
					? {}
					: { settings: normalizeSettings(body.settings) }),
				...(body.archived === undefined ? {} : { archived: body.archived }),
			});
			if (site === null) return sendError(c, "not_found");
			await strictChanged(body.settings, site.id);
			return c.json(present(site), 200);
		} catch (error) {
			if (error instanceof ModeLockedError)
				return c.json(
					errorBody("conflict", ANALYTICS_MODE_LOCKED, c.get("requestId"), [
						"settings.analytics_mode",
					]),
					409,
				);
			if (error instanceof PrivacySettingsError)
				return c.json(
					errorBody(
						"validation_failed",
						PRIVACY_SETTINGS_REFUSAL,
						c.get("requestId"),
						error.fields,
					),
					400,
				);
			if (error instanceof SiteConflictError) {
				if (error.field === "settings.polar")
					return c.json(
						errorBody(
							"conflict",
							"Disconnect Polar in both modes before changing the scope or account trust policy.",
							c.get("requestId"),
							[error.field],
						),
						409,
					);
				return sendError(c, "conflict", [error.field]);
			}
			if (error instanceof SiteTimeZoneError) {
				return sendError(c, "validation_failed", ["time_zone"]);
			}
			throw error;
		}
	});

	// The method a form has, for the pin button of the Sites page (#147). The
	// gate has checked the session and its CSRF token, or the key, and
	// `sameOriginForms` the origin, before this runs.
	v1.openapi(setPinRoute, async (c) => {
		const form = isFormPost(c.req.header("content-type"));
		if (!form && !isJson(c.req.header("content-type"))) {
			return sendError(c, "bad_request");
		}
		// JSON holds a boolean and a form the word, each checked by its schema.
		const body = form ? c.req.valid("form") : c.req.valid("json");
		const pinned = body.pinned === true || body.pinned === "true";
		const site = await sites.setPinned(c.req.valid("param").id, pinned);
		if (site === null) return sendError(c, "not_found");
		if (form) return c.redirect(FORM_REDIRECTS.sites, 303);
		return c.json({ id: site.id, pinned: site.pinnedAt !== null }, 200);
	});

	for (const [route, pinned] of [
		[pinSiteRoute, true],
		[unpinSiteRoute, false],
	] as const) {
		v1.openapi(route, async (c) => {
			const site = await sites.setPinned(c.req.valid("param").id, pinned);
			if (site === null) return sendError(c, "not_found");
			return c.json({ id: site.id, pinned: site.pinnedAt !== null }, 200);
		});
	}
}
