import { isDeepStrictEqual } from "node:util";
import type { components } from "@folkstats/api-client";
import {
	ANALYTICS_MODE_LOCKED,
	CONFIG_FILE_NAME,
	type ConfigFile,
	type ConfigProblem,
	configFileSchema,
	DEFAULT_ANALYTICS_MODE,
	normalizeFunnel,
	normalizeHostname,
	normalizeTrackingPlan,
	normalizeTrafficRules,
	parseConfigText,
	privacyFunnelAllowed,
	renderConfigJsonSchema,
	resolveStripeSettings,
	samePolarSettings,
	sameTrackingPlan,
	type TrackingPlan,
	type TrafficRule,
} from "@folkstats/core";
import { answer, Failure } from "../client.js";
import { type CommandContext, UsageError } from "../command.js";
import { readConfig } from "../config-file.js";
import { listFunnels } from "../funnel-pages.js";
import { printJson, text } from "../output.js";
import { siteBySlug, siteMode } from "./sites.js";

/**
 * The config file's commands (#82). `validate` and `schema` never build a
 * client, so they need no server, no credentials and no network. Plan and
 * apply compare the same declared resources with the same fresh reads.
 * Only apply writes, after all reads and ownership checks have succeeded.
 */

/** Said on standard error by `apply`, every run, for a file that asks for it. */
export const STRICT_WITH_NO_EVENTS_WARNING =
	"Strict mode is on and the plan declares no events, so every custom event the site sends will be dropped.";

type Site = components["schemas"]["Site"];
type UpdateSite = components["schemas"]["UpdateSite"];
type CreateSite = components["schemas"]["CreateSite"];

function printProblems(
	context: CommandContext,
	problems: readonly ConfigProblem[],
): void {
	if (context.json) {
		printJson(context.io, { valid: problems.length === 0, problems });
		return;
	}
	for (const problem of problems) {
		context.io.out(
			`${text(problem.path === "" ? "(the file)" : problem.path)}  ${text(problem.message)}`,
		);
	}
}

/**
 * The file, read and checked. Its problems are printed and the command fails
 * when it has any, so nothing is sent for a file with a problem.
 */
async function loadConfig(context: CommandContext): Promise<ConfigFile> {
	const path = context.positionals[0] ?? CONFIG_FILE_NAME;
	const result = parseConfigText(await readConfig(path));
	if (result.ok) return result.config;
	printProblems(context, result.problems);
	const count = result.problems.length;
	throw new Failure(
		`The file has ${count} ${count === 1 ? "problem" : "problems"}.`,
	);
}

export async function validate(context: CommandContext): Promise<void> {
	await loadConfig(context);
	if (context.json) printProblems(context, []);
	else context.io.out("The file is valid.");
}

export async function schema(context: CommandContext): Promise<void> {
	context.io.out(renderConfigJsonSchema().trimEnd());
}

/** A list without repeats, in the order first given, as the server keeps it. */
const unique = (list: readonly string[]): string[] => [...new Set(list)];

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
	a.length === b.length && a.every((item, i) => item === b[i]);

/** The host names as the server stores them, so a spelling it folds is no change. */
function normalHostnames(list: readonly string[]): string[] {
	return unique(
		list.map((hostname) => normalizeHostname(hostname) ?? hostname),
	);
}

const SETTING_LISTS = [
	"excluded_paths",
	"allowed_params",
	"trait_keys",
] as const;
const SETTING_NUMBERS = [
	"retention_months",
	"stale_after_minutes",
	"attribution_lookback_days",
	"attribution_settle_days",
	"site_events_per_minute",
	"site_event_burst",
	"address_events_per_minute",
	"address_event_burst",
	"max_event_names",
	"max_property_keys",
] as const;

/**
 * What must change on the site for it to match the file, and the name of each
 * field that changes. Only fields the file declares are looked at. A field
 * left out of the file is left alone, and a list the file declares is the
 * whole list.
 */
function difference(
	config: ConfigFile,
	site: Site,
): { body: UpdateSite; changed: string[] } {
	const declared = config.site;
	const changed: string[] = [];
	const body: UpdateSite = {};
	if (declared.name !== undefined && declared.name !== site.name) {
		body.name = declared.name;
		changed.push("name");
	}
	if (declared.hostnames !== undefined) {
		const wanted = normalHostnames(declared.hostnames);
		if (!sameList(wanted, site.hostnames)) {
			body.hostnames = wanted;
			changed.push("hostnames");
		}
	}
	if (
		declared.time_zone !== undefined &&
		declared.time_zone !== site.time_zone
	) {
		body.time_zone = declared.time_zone;
		changed.push("time_zone");
	}
	if (
		declared.base_currency !== undefined &&
		declared.base_currency !== site.base_currency
	) {
		body.base_currency = declared.base_currency;
		changed.push("base_currency");
	}
	const settings: NonNullable<UpdateSite["settings"]> = {};
	for (const key of SETTING_LISTS) {
		const list = declared.settings?.[key];
		if (list === undefined) continue;
		const wanted = unique(list);
		if (!sameList(wanted, site.settings[key])) {
			settings[key] = wanted;
			changed.push(`settings.${key}`);
		}
	}
	for (const key of SETTING_NUMBERS) {
		const value = declared.settings?.[key];
		if (value !== undefined && value !== site.settings[key]) {
			settings[key] = value;
			changed.push(`settings.${key}`);
		}
	}
	const search = declared.settings?.search_console;
	if (
		search !== undefined &&
		(search?.property !== site.settings.search_console?.property ||
			(search?.schedule ?? "manual") !==
				(site.settings.search_console?.schedule ?? "manual") ||
			(search?.refresh_days ?? 5) !==
				(site.settings.search_console?.refresh_days ?? 5))
	) {
		settings.search_console = search;
		changed.push("settings.search_console");
	}
	const identity = declared.settings?.identity_mode;
	if (identity !== undefined && identity !== site.settings.identity_mode) {
		settings.identity_mode = identity;
		changed.push("settings.identity_mode");
	}
	const primary = declared.settings?.primary_funnel;
	if (
		primary !== undefined &&
		primary !== (site.settings.primary_funnel ?? null)
	) {
		settings.primary_funnel = primary;
		changed.push("settings.primary_funnel");
	}
	const enabled = declared.settings?.marker_automation;
	if (enabled !== undefined && enabled !== site.settings.marker_automation) {
		settings.marker_automation = enabled;
		changed.push("settings.marker_automation");
	}
	const lifetime = declared.settings?.cookie_lifetime;
	if (lifetime !== undefined && lifetime !== site.settings.cookie_lifetime) {
		settings.cookie_lifetime = lifetime;
		changed.push("settings.cookie_lifetime");
	}
	const allowEmail = declared.settings?.traits_allow_email;
	if (
		allowEmail !== undefined &&
		allowEmail !== site.settings.traits_allow_email
	) {
		settings.traits_allow_email = allowEmail;
		changed.push("settings.traits_allow_email");
	}
	const privacy = config.privacy;
	if (privacy.require_consent !== site.settings.require_consent) {
		settings.require_consent = privacy.require_consent;
		changed.push("privacy.require_consent");
	}
	if (
		privacy.respect_gpc !== undefined &&
		privacy.respect_gpc !== site.settings.respect_gpc
	) {
		settings.respect_gpc = privacy.respect_gpc;
		changed.push("privacy.respect_gpc");
	}
	const strict = config.tracking_plan?.strict;
	if (strict !== undefined && strict !== site.settings.strict) {
		settings.strict = strict;
		changed.push("tracking_plan.strict");
	}
	const mode = config.traffic?.bots;
	if (mode !== undefined && mode !== site.settings.bots) {
		settings.bots = mode;
		changed.push("traffic.bots");
	}
	const kinds = config.traffic?.default_kinds;
	if (
		kinds &&
		JSON.stringify(kinds) !== JSON.stringify(site.settings.default_kinds)
	) {
		settings.default_kinds = kinds;
		changed.push("traffic.default_kinds");
	}
	const thresholds = config.traffic?.bot_thresholds;
	if (
		thresholds !== undefined &&
		!isDeepStrictEqual(thresholds, site.settings.bot_thresholds)
	) {
		settings.bot_thresholds = thresholds;
		changed.push("traffic.bot_thresholds");
	}
	const declaredBots = config.traffic?.declared_bots;
	if (
		declaredBots !== undefined &&
		declaredBots !== site.settings.declared_bots
	) {
		settings.declared_bots = declaredBots;
		changed.push("traffic.declared_bots");
	}
	if (
		config.email !== undefined &&
		!isDeepStrictEqual(config.email, site.settings.email ?? null)
	) {
		settings.email = config.email;
		changed.push("email");
	}
	if (
		config.polar !== undefined &&
		!samePolarSettings(config.polar, site.settings.polar)
	) {
		settings.polar = config.polar;
		changed.push("polar");
	}
	// The stripe section (#36) is the whole setting, so a key it leaves out
	// is the default, as the API takes it.
	if (config.stripe !== undefined) {
		const wanted = resolveStripeSettings(config.stripe);
		const held = site.settings.stripe;
		if (
			wanted.account_id_from !== held.account_id_from ||
			wanted.account_id_key !== held.account_id_key ||
			wanted.require_site_tag !== held.require_site_tag ||
			!sameList(wanted.products, held.products)
		) {
			settings.stripe = wanted;
			changed.push("stripe");
		}
	}
	// The file owns the whole list when it declares one. An address is
	// compared in the one spelling the server stores.
	const rules = config.traffic?.rules;
	if (rules !== undefined) {
		const wanted = normalizeTrafficRules(rules);
		if (!sameRules(wanted, site.settings.traffic_rules)) {
			settings.traffic_rules = wanted;
			changed.push("traffic.rules");
		}
	}
	if (Object.keys(settings).length > 0) body.settings = settings;
	return { body, changed };
}

/** Two lists of traffic rules with the same rules in the same order. */
function sameRules(
	a: readonly TrafficRule[],
	b: readonly {
		name: string;
		action: string;
		user_agent?: string;
		address?: string;
		marker?: string;
		server_marker?: string;
	}[],
): boolean {
	const key = (rule: (typeof b)[number]) =>
		JSON.stringify([
			rule.name,
			rule.action,
			rule.user_agent ?? null,
			rule.address ?? null,
			rule.marker ?? null,
			rule.server_marker ?? null,
		]);
	return (
		a.length === b.length &&
		a.every((rule, i) => key(rule) === key(b[i] as (typeof b)[number]))
	);
}

/** The plan the file declares, in the form the server answers, or null for none. */
function declaredPlan(config: ConfigFile): TrackingPlan | null {
	const declared = config.tracking_plan;
	if (declared === undefined) return null;
	return normalizeTrackingPlan({
		page_properties: declared.page_properties,
		events: declared.events,
	});
}

/** The body that creates the site the file declares. */
function creation(config: ConfigFile): CreateSite {
	const declared = config.site;
	if (declared.hostnames === undefined) {
		throw new Failure(
			"No site has the slug the file names, and the file must list hostnames to create it.",
		);
	}
	const body = {
		slug: declared.slug,
		// A decision of #82. A site needs a name, and its slug is one.
		name: declared.name ?? declared.slug,
		hostnames: normalHostnames(declared.hostnames),
		...(declared.time_zone === undefined
			? {}
			: { time_zone: declared.time_zone }),
		...(declared.base_currency === undefined
			? {}
			: { base_currency: declared.base_currency }),
		settings: {
			...declared.settings,
			analytics_mode: config.privacy.mode ?? DEFAULT_ANALYTICS_MODE,
			require_consent: config.privacy.require_consent,
			...(config.privacy.respect_gpc === undefined
				? {}
				: { respect_gpc: config.privacy.respect_gpc }),
			...(config.tracking_plan === undefined
				? {}
				: { strict: config.tracking_plan.strict }),
			...(config.traffic?.bots && { bots: config.traffic.bots }),
			...(config.traffic?.default_kinds && {
				default_kinds: config.traffic.default_kinds,
			}),
			...(config.traffic?.bot_thresholds && {
				bot_thresholds: config.traffic.bot_thresholds,
			}),
			...(config.traffic?.declared_bots === undefined
				? {}
				: { declared_bots: config.traffic.declared_bots }),
			...(config.email === undefined ? {} : { email: config.email }),
			...(config.polar === undefined ? {} : { polar: config.polar }),
			...(config.stripe === undefined
				? {}
				: { stripe: resolveStripeSettings(config.stripe) }),
			...(config.traffic?.rules === undefined
				? {}
				: { traffic_rules: normalizeTrafficRules(config.traffic.rules) }),
		},
	};
	// The generated type marks the fields that have a default in the document
	// as required. The server fills them when they are left out.
	return body as CreateSite;
}

type Funnel = components["schemas"]["Funnel"];
type Api = ReturnType<CommandContext["api"]>;
type Named = Pick<Funnel, "slug" | "name">;

/** Only a dashboard row explicitly marked by pull can be adopted.
 * Never send file-only markers in the normal create and replace bodies. */
async function compareFunnels(
	api: Api,
	site: Site | null,
	config: ConfigFile,
	prune: boolean,
) {
	const creates: Funnel[] = [];
	const updates: Funnel[] = [];
	const adoptions: { body: Funnel; revision: string }[] = [];
	const deletes: Named[] = [];
	if (config.funnels !== undefined) {
		const wanted = new Map(
			config.funnels.map(({ adopt_revision, ...item }) => [
				item.slug,
				{
					declared: normalizeFunnel({ ...item, managed_by: "config" }),
					adopt_revision,
				},
			]),
		);
		if (site && (prune || wanted.size)) {
			const revisions = config.funnels.some((item) => item.adopt_revision);
			for await (const { revision, ...stored } of listFunnels(
				api,
				site.id,
				revisions,
			)) {
				const match = wanted.get(stored.slug);
				if (!match) {
					if (prune && stored.managed_by === "config")
						deletes.push({ slug: stored.slug, name: stored.name });
					continue;
				}
				const { declared, adopt_revision } = match;
				if (stored.managed_by !== "config") {
					if (!adopt_revision)
						throw new Failure(
							`The funnel ${declared.slug} is managed outside this file. Choose a different slug.`,
						);
					if (
						stored.managed_by !== "dashboard" ||
						revision !== adopt_revision ||
						!isDeepStrictEqual(stored, { ...declared, managed_by: "dashboard" })
					)
						throw new Failure(
							"The dashboard funnel or its definition changed. Pull again before adopting.",
						);
					adoptions.push({ body: declared, revision });
				} else if (!isDeepStrictEqual(stored, declared)) updates.push(declared);
				wanted.delete(stored.slug);
			}
		}
		for (const { declared, adopt_revision } of wanted.values()) {
			if (adopt_revision)
				throw new Failure(
					"The dashboard funnel to adopt no longer exists. Review the file.",
				);
			creates.push(declared);
		}
	}
	return { creates, updates, deletes, adoptions };
}

async function compare(api: Api, config: ConfigFile, prune: boolean) {
	const site = await siteBySlug(api, config.site.slug);
	if (site && site.archived_at !== null)
		throw new Failure(
			`The site ${config.site.slug} is archived, and apply never restores a site, so restore it first with folkstats sites restore ${config.site.slug}.`,
		);
	const mode = site
		? siteMode(site)
		: (config.privacy.mode ?? DEFAULT_ANALYTICS_MODE);
	if (config.privacy.mode !== undefined && config.privacy.mode !== mode)
		throw new Failure(ANALYTICS_MODE_LOCKED);
	// Omission in old files preserves an existing site's mode. Only now
	// can the file be checked against the effective choice, before any write.
	if (config.privacy.mode === undefined && mode === "privacy") {
		const checked = configFileSchema.safeParse({
			...config,
			privacy: { ...config.privacy, mode },
		});
		if (!checked.success)
			throw new Failure(
				checked.error.issues[0]?.message ?? "Check the Privacy settings.",
			);
	}
	const create = site ? null : creation(config);
	const { body, changed } = site
		? difference(config, site)
		: { body: {}, changed: [] as string[] };
	const declared = declaredPlan(config);
	let tracking: TrackingPlan | null = null;
	const privateFunnels = mode === "privacy" ? config.funnels : undefined;
	if (declared || privateFunnels?.length) {
		const current = site
			? await answer(
					api.GET("/v1/sites/{id}/tracking-plan", {
						params: { path: { id: site.id } },
					}),
				)
			: {};
		if (
			privateFunnels?.some(
				(funnel) => !privacyFunnelAllowed(funnel, declared ?? current),
			)
		)
			throw new Failure(
				"Privacy funnels require public paths and events and properties declared in the tracking plan.",
			);
		if (declared && !sameTrackingPlan(declared, current)) tracking = declared;
	}
	const funnels = await compareFunnels(api, site, config, prune);
	return { site, create, body, changed, tracking, funnels };
}

interface Entry {
	resource: "site" | "tracking_plan" | "funnel";
	slug: string;
	name?: string;
	fields?: string[];
}

/** Print the operator's display name as terminal-safe text only. Keep
 * machine output to structural changes, never step names or values. */
export async function plan(
	context: CommandContext,
): Promise<"pending" | "unchanged"> {
	const config = await loadConfig(context);
	const { create, site, changed, tracking, funnels } = await compare(
		context.api(),
		config,
		true,
	);
	const { slug } = config.site;
	const creates: Entry[] = [];
	const updates: Entry[] = [];
	if (create) creates.push({ resource: "site", slug, name: create.name });
	if (site && changed.length)
		updates.push({
			resource: "site",
			slug,
			name: config.site.name ?? site.name,
			fields: changed,
		});
	if (tracking)
		(site ? updates : creates).push({ resource: "tracking_plan", slug });
	const entry = ({ name, slug }: Named): Entry => ({
		resource: "funnel",
		slug,
		name,
	});
	creates.push(...funnels.creates.map(entry));
	updates.push(...funnels.updates.map(entry));
	const deletes = funnels.deletes.map(entry);
	const adoptions = funnels.adoptions.map(({ body }) => body.slug);
	const pending = creates.length + updates.length + deletes.length > 0;
	if (context.json) {
		const describe = ({ resource, slug, fields }: Entry) => ({
			resource,
			slug,
			fields,
		});
		printJson(context.io, {
			site: slug,
			creates: creates.map(describe),
			updates: updates.map(describe),
			deletes: deletes.map(describe),
			...(adoptions.length ? { adoptions } : {}),
		});
	} else if (!pending) {
		context.io.out(
			`Nothing to change. The site ${text(slug)} matches the file.`,
		);
	} else {
		context.io.out(`Changes for ${text(slug)}`);
		if (deletes.length)
			context.io.out("Deletions require apply --prune --confirm.");
		for (const [verb, entries] of [
			["Create", creates],
			["Update", updates],
			["Delete", deletes],
		] as const) {
			for (const item of entries) {
				const who = item.name ? ` (${text(item.name)})` : "";
				const fields = item.fields ? `  ${item.fields.join(", ")}` : "";
				context.io.out(
					`${verb} ${item.resource} ${text(item.slug)}${who}${fields}`,
				);
			}
		}
	}
	if (!context.json)
		for (const slug of adoptions)
			context.io.out(`Apply will adopt dashboard funnel ${text(slug)}.`);
	return pending ? "pending" : "unchanged";
}

function report(
	context: CommandContext,
	created: boolean,
	changed: string[],
	deleted: string[],
	site: Site,
) {
	const action = created
		? "created"
		: changed.length || deleted.length
			? "changed"
			: "unchanged";
	if (context.json) {
		printJson(context.io, {
			action,
			changed,
			...(deleted.length ? { deleted } : {}),
			site,
		});
		return;
	}
	const slug = text(site.slug);
	if (created)
		context.io.out(`Created the site ${slug} with id ${text(site.id)}.`);
	else if (action === "unchanged")
		context.io.out(`Nothing to change. The site ${slug} matches the file.`);
	else if (changed.length) {
		context.io.out(
			`Changed ${changed.length} ${changed.length === 1 ? "field" : "fields"} of the site ${slug}.`,
		);
		for (const field of changed) context.io.out(`  ${text(field)}`);
	}
	for (const field of deleted)
		context.io.out(`Deleted ${text(field)} from ${slug}.`);
}

export async function apply(context: CommandContext): Promise<void> {
	const prune = context.values.prune === true;
	if (prune !== (context.values.confirm === true))
		throw new UsageError(
			"Use --prune --confirm together to delete omitted config funnels.",
		);
	const config = await loadConfig(context);
	const api = context.api();
	const { site, create, body, changed, tracking, funnels } = await compare(
		api,
		config,
		prune,
	);
	if (
		config.tracking_plan?.strict === true &&
		!Object.keys(config.tracking_plan.events ?? {}).length
	)
		context.io.err(STRICT_WITH_NO_EVENTS_WARNING);

	let current = site;
	if (create) {
		current = await answer(api.POST("/v1/sites", { body: create }));
		siteMode(current, config.privacy.mode ?? DEFAULT_ANALYTICS_MODE);
	}
	if (!current) throw new Failure("The site could not be resolved.");
	const id = current.id;
	// Declarations must be current before any Privacy funnel write,
	// including adoption, and before enabling strict mode.
	if (tracking)
		await answer(
			api.PUT("/v1/sites/{id}/tracking-plan", {
				params: { path: { id } },
				body: tracking,
			}),
		);
	for (const { body, revision } of funnels.adoptions) {
		await answer(
			api.PUT("/v1/sites/{id}/funnels/{slug}", {
				params: {
					path: { id, slug: body.slug },
					query: { adopt_revision: revision },
				},
				body,
			}),
		);
		changed.push(`funnels.${body.slug}`);
	}
	for (const body of funnels.creates) {
		await answer(
			api.POST("/v1/sites/{id}/funnels", { params: { path: { id } }, body }),
		);
		changed.push(`funnels.${body.slug}`);
	}
	for (const body of funnels.updates) {
		await answer(
			api.PUT("/v1/sites/{id}/funnels/{slug}", {
				params: { path: { id, slug: body.slug } },
				body,
			}),
		);
		changed.push(`funnels.${body.slug}`);
	}
	if (site && tracking) changed.push("tracking_plan");
	if (site && Object.keys(body).length)
		current = await answer(
			api.PATCH("/v1/sites/{id}", { params: { path: { id } }, body }),
		);
	// Prune last. The API checks the editor again at delete time in case a
	// manual definition took the same slug during this apply.
	const deleted: string[] = [];
	for (const { slug } of funnels.deletes) {
		await answer(
			api.DELETE("/v1/sites/{id}/funnels/{slug}", {
				params: {
					path: { id, slug },
					query: { managed_by: "config", confirm: "true" },
				},
			}),
		);
		deleted.push(`funnels.${slug}`);
	}
	report(context, !site, changed, deleted, current);
}
