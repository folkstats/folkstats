import type { ApiClient, components } from "@folkstats/api-client";
import {
	analyticsModeSchema,
	COOKIE_LIFETIME_RULE,
	cookieLifetimeSchema,
	DEFAULT_ANALYTICS_MODE,
	type DeclaredBotMode,
	defaultKindsSchema,
	funnelSlugSchema,
	identityModeSchema,
	retentionMonthsSchema,
} from "@folkstats/core";
import { answer, Failure } from "../client.js";
import { type CommandContext, UsageError } from "../command.js";
import { fields, list, printJson, table } from "../output.js";

/** The `sites` commands (#77), clients of the routes under `/v1/sites`. */

type Site = components["schemas"]["Site"];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The server's slug rule: lower case letters, digits and single dashes. */
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_SLUG = 63;
/** The most sites the list route gives in one answer. */
const LIST_LIMIT = 500;

/**
 * The site an argument names, by its id or by its slug. A slug is looked up
 * in the list, archived sites included, and must match whole. Anything else
 * is a usage error, and nothing is sent for it.
 */
export async function findSite(
	api: ApiClient,
	ref: string,
	what: string,
): Promise<{ id: string; site: Site | null }> {
	if (UUID.test(ref)) return { id: ref.toLowerCase(), site: null };
	if (ref.length > MAX_SLUG || !SLUG.test(ref)) {
		throw new UsageError(`${what} must be a site's id or its slug.`);
	}
	const site = await siteBySlug(api, ref);
	if (site === null) throw new Failure("No site has that slug.");
	return { id: site.id, site };
}

/**
 * The site with exactly this slug, archived or not, or null. The search
 * matches anywhere in a name, a slug or a host name, so the slug is compared
 * whole here.
 */
export async function siteBySlug(
	api: ApiClient,
	slug: string,
): Promise<Site | null> {
	const { sites } = await answer(
		api.GET("/v1/sites", {
			params: {
				query: {
					q: slug,
					include_archived: "true",
					limit: LIST_LIMIT,
					sort: "name",
					direction: "asc",
				},
			},
		}),
	);
	const exact = sites.find((candidate) => candidate.slug === slug);
	// The list has no cursor. A full page cannot prove that the site is missing.
	if (!exact && sites.length >= LIST_LIMIT) {
		throw new Failure(
			`Site search returned ${LIST_LIMIT} matches without the exact slug. The site may be beyond the search limit.`,
		);
	}
	return exact ?? null;
}

export function siteMode(
	site: Site,
	requested?: Site["settings"]["analytics_mode"],
) {
	const parsed = analyticsModeSchema.safeParse(site.settings.analytics_mode);
	if (!parsed.success)
		throw new Failure(
			"The server did not report an analytics mode. Upgrade the server first.",
		);
	if (requested !== undefined && requested !== parsed.data)
		throw new Failure(
			"The server returned a different analytics mode. Check the created site before sending data.",
		);
	return parsed.data;
}

function identityFromFlags(context: CommandContext) {
	const mode = identityModeSchema
		.optional()
		.safeParse(context.values["identity-mode"]);
	if (!mode.success)
		throw new UsageError("--identity-mode takes cookieless or persistent.");
	const lifetime = cookieLifetimeSchema
		.optional()
		.safeParse(context.values["identity-lifetime"]);
	if (!lifetime.success) throw new UsageError(COOKIE_LIFETIME_RULE);
	return {
		...(mode.data === undefined ? {} : { identity_mode: mode.data }),
		...(lifetime.data === undefined ? {} : { cookie_lifetime: lifetime.data }),
	};
}

function requestedMode(context: CommandContext) {
	const raw = context.values["analytics-mode"];
	if (raw === undefined) return {};
	const parsed = analyticsModeSchema.safeParse(raw);
	if (!parsed.success)
		throw new UsageError("--analytics-mode takes privacy or extended.");
	return { analytics_mode: parsed.data };
}

function printSite(context: CommandContext, site: Site): void {
	if (context.json) {
		printJson(context.io, site);
		return;
	}
	const months = site.settings.retention_months;
	context.io.out(
		fields([
			["id", site.id],
			["slug", site.slug],
			["name", site.name],
			["host names", list(site.hostnames)],
			["site key", site.site_key],
			["time zone", site.time_zone],
			["currency", site.base_currency],
			["primary funnel", site.settings.primary_funnel ?? "none"],
			["analytics mode", siteMode(site)],
			["identity mode", site.settings.identity_mode ?? "unavailable"],
			["cookie lifetime", site.settings.cookie_lifetime ?? "unavailable"],
			[
				"marker automation",
				site.settings.marker_automation ? "enabled" : "off",
			],
			[
				"require consent",
				site.settings.require_consent === null
					? "not decided"
					: site.settings.require_consent
						? "yes"
						: "no",
			],
			["respect GPC", site.settings.respect_gpc ? "yes" : "no"],
			["strict mode", site.settings.strict ? "yes" : "no"],
			["default kinds", site.settings.default_kinds?.join(",") ?? "person"],
			["declared bots", site.settings.declared_bots],
			["scored bots", site.settings.bots],
			["bot thresholds", JSON.stringify(site.settings.bot_thresholds)],
			[
				"stripe account id",
				site.settings.stripe.account_id_from === "checkout_metadata"
					? `checkout metadata ${site.settings.stripe.account_id_key ?? ""}`
					: site.settings.stripe.account_id_from === "subscription_metadata"
						? `subscription metadata ${site.settings.stripe.account_id_key ?? ""}`
						: site.settings.stripe.account_id_from === "client_reference_id"
							? "client_reference_id"
							: "none",
			],
			[
				"stripe site tag",
				site.settings.stripe.require_site_tag ? "required" : "not required",
			],
			[
				"Search Console property",
				site.settings.search_console?.property ?? "none",
			],
			["stripe products", list(site.settings.stripe.products)],
			["traffic rules", String(site.settings.traffic_rules.length)],
			["excluded paths", list(site.settings.excluded_paths)],
			["allowed params", list(site.settings.allowed_params)],
			[
				"retention",
				months === null
					? "pending owner decision (automatic purge off)"
					: months === undefined
						? "unavailable"
						: `${months} month${months === 1 ? "" : "s"}`,
			],
			["stale after", `${site.settings.stale_after_minutes} minutes`],
			["lookback", `${site.settings.attribution_lookback_days} days`],
			["settle window", `${site.settings.attribution_settle_days} days`],
			[
				"site rate",
				`${site.settings.site_events_per_minute} a minute, burst ${site.settings.site_event_burst}`,
			],
			[
				"address rate",
				`${site.settings.address_events_per_minute} a minute, burst ${site.settings.address_event_burst}`,
			],
			["event names", `at most ${site.settings.max_event_names}`],
			["property keys", `at most ${site.settings.max_property_keys}`],
			["trait keys", list(site.settings.trait_keys)],
			["email in traits", site.settings.traits_allow_email ? "yes" : "no"],
			["archived", site.archived_at ?? "no"],
			["pinned", site.pinned ? "yes" : "no"],
			["demo", site.demo ? "yes" : "no"],
			["created", site.created_at],
			["updated", site.updated_at],
		]),
	);
}

const str = (value: unknown): string | undefined =>
	typeof value === "string" ? value : undefined;
const strs = (value: unknown): string[] | undefined =>
	Array.isArray(value) ? value.map(String) : undefined;

export async function sitesList(context: CommandContext): Promise<void> {
	const query = str(context.values.query);
	const data = await answer(
		context.api().GET("/v1/sites", {
			params: {
				query: {
					include_archived: context.values.archived === true ? "true" : "false",
					limit: LIST_LIMIT,
					sort: "name",
					direction: "asc",
					...(query === undefined ? {} : { q: query }),
				},
			},
		}),
	);
	if (data.sites.length >= LIST_LIMIT) {
		context.io.err(
			`Showing the first ${LIST_LIMIT} sites. Narrow the list with --query.`,
		);
	}
	if (context.json) {
		printJson(context.io, data);
		return;
	}
	if (data.sites.length === 0) {
		context.io.out("No sites.");
		return;
	}
	context.io.out(
		table(
			["SLUG", "NAME", "HOST NAMES", "MODE", "ARCHIVED", "ID"],
			data.sites.map((site) => [
				site.slug,
				site.name,
				list(site.hostnames),
				siteMode(site),
				site.archived_at === null ? "no" : "yes",
				site.id,
			]),
		),
	);
}

type Revenue = NonNullable<components["schemas"]["SiteSummaryRow"]["revenue"]>;
function siteNet(entries: Revenue["last_24h"] | undefined): string {
	if (entries === undefined) return "Not connected";
	return list(
		entries.map(({ currency, minor_unit_digits: digits, net_minor: net }) => {
			if (net === null) return `${currency} unavailable`;
			// Split the integer as text to preserve the last digit of large sums.
			const units = String(Math.abs(net)).padStart(digits + 1, "0");
			const value =
				digits === 0
					? units
					: `${units.slice(0, -digits)}.${units.slice(-digits)}`;
			return `${net < 0 ? "-" : ""}${currency} ${value}`;
		}),
	);
}

export async function sitesSummary(context: CommandContext): Promise<void> {
	const q = str(context.values.query);
	const sort = str(context.values.sort);
	const direction = str(context.values.direction);
	if (
		sort !== undefined &&
		sort !== "visitors" &&
		sort !== "name" &&
		sort !== "last_event"
	)
		throw new UsageError("--sort must be visitors, name or last_event.");
	if (direction !== undefined && direction !== "asc" && direction !== "desc")
		throw new UsageError("--direction must be asc or desc.");
	const data = await answer(
		context.api().GET("/v1/sites/summary", {
			params: {
				query: {
					include_archived: context.values.archived === true ? "true" : "false",
					...(q === undefined ? {} : { q }),
					...(sort === undefined ? {} : { sort }),
					...(direction === undefined ? {} : { direction }),
				},
			},
		}),
	);
	if (data.sites.length >= 1000)
		context.io.err(
			"Showing the first 1000 sites. Narrow the list with --query.",
		);
	if (context.json) {
		printJson(context.io, data);
		return;
	}
	context.io.out(
		data.sites.length === 0
			? "No sites."
			: table(
					["SLUG", "MODE", "VISITORS 24H", "LIVE NET 24H", "PREVIOUS 24H"],
					data.sites.map((site) => [
						site.slug,
						site.analytics_mode,
						String(site.last_24h.visitors),
						site.analytics_mode === "extended"
							? siteNet(site.revenue?.last_24h)
							: "Unavailable",
						site.analytics_mode === "extended"
							? siteNet(site.revenue?.previous_24h)
							: "Unavailable",
					]),
				),
	);
}

export async function sitesShow(context: CommandContext): Promise<void> {
	const api = context.api();
	const found = await findSite(api, context.positionals[0] ?? "", "The site");
	const site =
		found.site ??
		(await answer(
			api.GET("/v1/sites/{id}", { params: { path: { id: found.id } } }),
		));
	printSite(context, site);
}

/**
 * The privacy choices of #82 from `--require-consent` and `--respect-gpc`.
 * `--require-consent` takes `null` to set the choice back to not decided.
 * What each value does is the server's (#93), and its refusal of a value is
 * shown as a failure, so the rule lives in one place.
 */
function privacyFromFlags(context: CommandContext): {
	require_consent?: boolean | null;
	respect_gpc?: boolean;
} {
	const consent = str(context.values["require-consent"]);
	const gpc = str(context.values["respect-gpc"]);
	const choices: { require_consent?: boolean | null; respect_gpc?: boolean } =
		{};
	if (consent !== undefined) {
		if (consent !== "true" && consent !== "false" && consent !== "null") {
			throw new UsageError("--require-consent takes true, false or null.");
		}
		choices.require_consent = consent === "null" ? null : consent === "true";
	}
	if (gpc !== undefined) {
		if (gpc !== "true" && gpc !== "false") {
			throw new UsageError("--respect-gpc takes true or false.");
		}
		choices.respect_gpc = gpc === "true";
	}
	return choices;
}

/**
 * Strict mode of #192 from `--strict`, named as the API names the setting.
 * It is a setting of the site, as the privacy choices are, so create and
 * update both take it.
 */
function strictFromFlags(context: CommandContext): { strict?: boolean } {
	const strict = str(context.values.strict);
	if (strict === undefined) return {};
	if (strict !== "true" && strict !== "false") {
		throw new UsageError("--strict takes true or false.");
	}
	return { strict: strict === "true" };
}

/**
 * What ingest does with declared bots (#57), from `--declared-bots`, named
 * as the API names the setting.
 */
function declaredBotsFromFlags(context: CommandContext): {
	declared_bots?: DeclaredBotMode;
} {
	const mode = str(context.values["declared-bots"]);
	if (mode === undefined) return {};
	if (mode !== "count" && mode !== "drop" && mode !== "keep") {
		throw new UsageError("--declared-bots takes count, drop or keep.");
	}
	return { declared_bots: mode };
}

function kindsFromFlags(context: CommandContext) {
	const text = str(context.values["default-kinds"]);
	if (text === undefined) return {};
	const parsed = defaultKindsSchema.safeParse(text.split(","));
	if (!parsed.success)
		throw new UsageError(
			"--default-kinds takes one or more distinct kinds (person, agent, bot or crawler), separated by commas.",
		);
	return { default_kinds: parsed.data };
}

export async function sitesCreate(context: CommandContext): Promise<void> {
	const name = str(context.values.name);
	const slug = str(context.values.slug);
	const hostnames = strs(context.values.hostname) ?? [];
	const timeZone = str(context.values["time-zone"]);
	const currency = str(context.values["base-currency"]);
	if (name === undefined || slug === undefined || hostnames.length === 0) {
		throw new UsageError(
			"A new site needs --name, --slug and at least one --hostname.",
		);
	}
	const privacy = {
		...retentionFromFlags(context),
		...primaryFromFlags(context),
		analytics_mode: DEFAULT_ANALYTICS_MODE,
		...requestedMode(context),
		...identityFromFlags(context),
		...privacyFromFlags(context),
		...strictFromFlags(context),
		...declaredBotsFromFlags(context),
		...kindsFromFlags(context),
	} as const;
	const site = await answer(
		context.api().POST("/v1/sites", {
			// The generated type marks the fields that have a default in the
			// document as required. The server fills them when they are left out.
			body: {
				name,
				slug,
				hostnames,
				...(timeZone === undefined ? {} : { time_zone: timeZone }),
				...(currency === undefined ? {} : { base_currency: currency }),
				settings: privacy,
			} as components["schemas"]["CreateSite"],
		}),
	);
	siteMode(site, privacy.analytics_mode);
	printSite(context, site);
}

/** A whole number of digits. The server checks the range and shows its refusal. */
const WHOLE_NUMBER = /^[0-9]{1,9}$/;

/**
 * One list of the settings. A list flag replaces the whole list, its clear
 * flag sets it to empty, and giving both is a usage error.
 */
function listSetting(
	context: CommandContext,
	flag: string,
	clear: string,
): string[] | undefined {
	const given = strs(context.values[flag]);
	const cleared = context.values[clear] === true;
	if (given !== undefined && cleared) {
		throw new UsageError(`--${flag} and --${clear} cannot be used together.`);
	}
	return cleared ? [] : given;
}

/**
 * The lookback window of last touch (#18), the settle window of late
 * resolution (#24), the limits on rate a site may set (#66) and the caps on
 * names and keys (#180), as the API names them.
 */
const LIMIT_FIELDS = [
	"attribution_lookback_days",
	"attribution_settle_days",
	"site_events_per_minute",
	"site_event_burst",
	"address_events_per_minute",
	"address_event_burst",
	"max_event_names",
	"max_property_keys",
] as const;

function primaryFromFlags(context: CommandContext) {
	const slug = context.values["primary-funnel"];
	if (context.values["clear-primary-funnel"]) {
		if (slug !== undefined)
			throw new UsageError(
				"Choose either --primary-funnel or --clear-primary-funnel.",
			);
		return { primary_funnel: null };
	}
	if (slug === undefined) return {};
	const parsed = funnelSlugSchema.safeParse(slug);
	if (!parsed.success)
		throw new UsageError("--primary-funnel takes one funnel slug.");
	return { primary_funnel: parsed.data };
}

function retentionFromFlags(context: CommandContext) {
	const value = str(context.values["retention-months"]);
	if (value === undefined) return {};
	const parsed = retentionMonthsSchema.safeParse(Number(value));
	if (!WHOLE_NUMBER.test(value) || !parsed.success)
		throw new UsageError(
			"--retention-months must be a whole number from 1 to 120.",
		);
	return { retention_months: parsed.data };
}
function settingsFromFlags(
	context: CommandContext,
): components["schemas"]["UpdateSite"]["settings"] {
	const excluded = listSetting(
		context,
		"excluded-path",
		"clear-excluded-paths",
	);
	const allowed = listSetting(context, "allowed-param", "clear-allowed-params");
	// The traits of #178. The flag says name, since a flag named like a key
	// reads as a secret, and the setting is the API's `trait_keys`.
	const traitKeys = listSetting(context, "trait-name", "clear-trait-names");
	const allowEmail = str(context.values["traits-allow-email"]);
	if (
		allowEmail !== undefined &&
		allowEmail !== "true" &&
		allowEmail !== "false"
	) {
		throw new UsageError("--traits-allow-email takes true or false.");
	}
	const stale = str(context.values["stale-after-minutes"]);
	if (stale !== undefined && !WHOLE_NUMBER.test(stale)) {
		throw new UsageError("--stale-after-minutes must be a whole number.");
	}
	// The limits on rate (#66) and the caps (#180), each named as the API names it.
	const limits: Record<string, number> = {};
	for (const field of LIMIT_FIELDS) {
		const flag = field.replaceAll("_", "-");
		const value = str(context.values[flag]);
		if (value === undefined) continue;
		if (!WHOLE_NUMBER.test(value)) {
			throw new UsageError(`--${flag} must be a whole number.`);
		}
		limits[field] = Number(value);
	}
	const settings = {
		...retentionFromFlags(context),
		...primaryFromFlags(context),
		...(excluded === undefined ? {} : { excluded_paths: excluded }),
		...(allowed === undefined ? {} : { allowed_params: allowed }),
		...(stale === undefined ? {} : { stale_after_minutes: Number(stale) }),
		...limits,
		...requestedMode(context),
		...identityFromFlags(context),
		...privacyFromFlags(context),
		...strictFromFlags(context),
		...(traitKeys === undefined ? {} : { trait_keys: traitKeys }),
		...(allowEmail === undefined
			? {}
			: { traits_allow_email: allowEmail === "true" }),
		...declaredBotsFromFlags(context),
		...kindsFromFlags(context),
	};
	return Object.keys(settings).length === 0 ? undefined : settings;
}

export async function sitesUpdate(context: CommandContext): Promise<void> {
	const name = str(context.values.name);
	const slug = str(context.values.slug);
	const hostnames = strs(context.values.hostname);
	const timeZone = str(context.values["time-zone"]);
	const currency = str(context.values["base-currency"]);
	const settings = settingsFromFlags(context);
	const body: components["schemas"]["UpdateSite"] = {
		...(name === undefined ? {} : { name }),
		...(slug === undefined ? {} : { slug }),
		...(hostnames === undefined ? {} : { hostnames }),
		...(timeZone === undefined ? {} : { time_zone: timeZone }),
		...(currency === undefined ? {} : { base_currency: currency }),
		...(settings === undefined ? {} : { settings }),
	};
	if (Object.keys(body).length === 0) {
		throw new UsageError(
			"Give at least one of --name, --slug, --hostname, --time-zone, --base-currency, --primary-funnel, --clear-primary-funnel, --retention-months, --stale-after-minutes, --attribution-lookback-days, --attribution-settle-days, --excluded-path, --clear-excluded-paths, --allowed-param, --clear-allowed-params, --site-events-per-minute, --site-event-burst, --address-events-per-minute, --address-event-burst, --max-event-names, --max-property-keys, --trait-name, --clear-trait-names, --traits-allow-email, --analytics-mode, --identity-mode, --identity-lifetime, --require-consent, --respect-gpc, --strict, --default-kinds and --declared-bots.",
		);
	}
	const api = context.api();
	const found = await findSite(api, context.positionals[0] ?? "", "The site");
	const site = await answer(
		api.PATCH("/v1/sites/{id}", {
			params: { path: { id: found.id } },
			body,
		}),
	);
	printSite(context, site);
}

/** Archives or restores a site, through the same route as `sites update`. */
async function setArchived(
	context: CommandContext,
	archived: boolean,
): Promise<void> {
	const api = context.api();
	const found = await findSite(api, context.positionals[0] ?? "", "The site");
	const site = await answer(
		api.PATCH("/v1/sites/{id}", {
			params: { path: { id: found.id } },
			body: { archived },
		}),
	);
	printSite(context, site);
}

export const sitesArchive = (context: CommandContext): Promise<void> =>
	setArchived(context, true);

export const sitesRestore = (context: CommandContext): Promise<void> =>
	setArchived(context, false);

/** Pins or unpins a site with `PUT` or `DELETE` on its pin. */
async function setPinned(
	context: CommandContext,
	pinned: boolean,
): Promise<void> {
	const api = context.api();
	const found = await findSite(api, context.positionals[0] ?? "", "The site");
	const params = { params: { path: { id: found.id } } };
	const state = await answer(
		pinned
			? api.PUT("/v1/sites/{id}/pin", params)
			: api.DELETE("/v1/sites/{id}/pin", params),
	);
	if (context.json) {
		printJson(context.io, state);
		return;
	}
	context.io.out(
		fields([
			["id", state.id],
			["pinned", state.pinned ? "yes" : "no"],
		]),
	);
}

export const sitesPin = (context: CommandContext): Promise<void> =>
	setPinned(context, true);

export const sitesUnpin = (context: CommandContext): Promise<void> =>
	setPinned(context, false);

/**
 * Rotates a site's identify secret (#230) and prints the new one once, on
 * standard output, in human output and in `--json` alike. The note that it is
 * shown once goes to standard error and holds no part of the secret.
 * Destructive, so it needs `--confirm`. The old secret keeps checking proofs
 * for 24 hours unless `--previous drop` is given.
 */
export async function sitesIdentifySecret(
	context: CommandContext,
): Promise<void> {
	const previous = context.values.previous ?? "keep";
	if (previous !== "keep" && previous !== "drop") {
		throw new UsageError("--previous is keep or drop.");
	}
	const api = context.api();
	const found = await findSite(api, context.positionals[0] ?? "", "The site");
	const rotated = await answer(
		api.POST("/v1/sites/{id}/identify-secret", {
			params: { path: { id: found.id }, query: { previous } },
		}),
	);
	context.io.err(
		"The secret is shown once and cannot be shown again. Give it to the site's backend and never paste it into a chat.",
	);
	if (context.json) {
		printJson(context.io, rotated);
		return;
	}
	context.io.out(
		fields([
			["site", rotated.site_id],
			["rotated", rotated.rotated_at],
			["replaced", rotated.replaced ? "yes" : "no"],
			["previous valid until", rotated.previous_valid_until ?? "no longer"],
			["secret", rotated.secret],
		]),
	);
}

/** One explicit cleanup of a site's hidden traits (#221). */
export async function sitesPruneTraits(ctx: CommandContext) {
	const id = ctx.positionals[0] ?? "";
	if (!UUID.test(id)) throw new UsageError("Supply the site UUID.");
	const { removed } = await answer(
		ctx.api().POST("/v1/sites/{id}/traits/prune", {
			params: { path: { id } },
			body: { confirm: true },
		}),
	);
	if (ctx.json) return printJson(ctx.io, { removed });
	ctx.io.out(
		`Removed ${removed} stored trait ${removed === 1 ? "value" : "values"}.`,
	);
}
