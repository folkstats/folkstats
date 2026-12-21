import type { components } from "@folkstats/api-client";
import {
	CONFIG_FILE_NAME,
	CONFIG_VERSION,
	type ConfigFile,
	siteSlugSchema,
	validateConfig,
} from "@folkstats/core";
import { answer, Failure } from "../client.js";
import { type CommandContext, UsageError } from "../command.js";
import {
	inspectDestination,
	MAX_FILE_BYTES,
	publishConfig,
} from "../config-file.js";
import { escapeText } from "../escape.js";
import { listFunnels } from "../funnel-pages.js";
import { printJson, text } from "../output.js";
import { siteBySlug, siteMode } from "./sites.js";

type Site = components["schemas"]["Site"];

/** Select only writable site fields. Private credentials and metadata
 * such as the public site key have no destination in this file. */
function siteFields(site: Site) {
	const mode = siteMode(site);
	const { name, slug, hostnames, time_zone, base_currency, settings: s } = site;
	if (typeof s.require_consent !== "boolean")
		throw new Failure(
			"A person must set require_consent to true or false on this site before pull.",
		);
	return {
		version: CONFIG_VERSION,
		site: {
			name,
			slug,
			hostnames,
			time_zone,
			base_currency,
			settings: {
				...(s.search_console ? { search_console: s.search_console } : {}),
				identity_mode: s.identity_mode,
				cookie_lifetime: s.cookie_lifetime,
				marker_automation: s.marker_automation,
				...(s.primary_funnel !== undefined && {
					primary_funnel: s.primary_funnel,
				}),
				excluded_paths: s.excluded_paths,
				allowed_params: s.allowed_params,
				// Pending is a read state. A number, even 24, would enable deletion.
				...(s.retention_months === null
					? {}
					: { retention_months: s.retention_months }),
				stale_after_minutes: s.stale_after_minutes,
				attribution_lookback_days: s.attribution_lookback_days,
				attribution_settle_days: s.attribution_settle_days,
				site_events_per_minute: s.site_events_per_minute,
				site_event_burst: s.site_event_burst,
				address_events_per_minute: s.address_events_per_minute,
				address_event_burst: s.address_event_burst,
				max_event_names: s.max_event_names,
				max_property_keys: s.max_property_keys,
				trait_keys: s.trait_keys,
				traits_allow_email: s.traits_allow_email,
			},
		},
		privacy: {
			mode,
			require_consent: s.require_consent,
			respect_gpc: s.respect_gpc,
		},
		traffic: {
			bots: s.bots,
			bot_thresholds: s.bot_thresholds,
			declared_bots: s.declared_bots,
			default_kinds: s.default_kinds,
			rules: s.traffic_rules,
		},
		...(mode === "extended" ? { stripe: s.stripe } : {}),
		...(s.email ? { email: s.email } : {}),
		...(mode === "extended" && s.polar ? { polar: s.polar } : {}),
	};
}

function guardSize(bytes: number) {
	if (bytes > MAX_FILE_BYTES)
		throw new Failure("This site's config exceeds 1 MiB. No file was written.");
}

export async function pull(context: CommandContext): Promise<void> {
	const slug = context.values.site;
	if (typeof slug !== "string" || !siteSlugSchema.safeParse(slug).success)
		throw new UsageError("Use --site with the exact slug of one site.");
	const path = context.positionals[0] ?? CONFIG_FILE_NAME;
	const existing = await inspectDestination(path);
	const api = context.api();
	const site = await siteBySlug(api, slug);
	if (!site || site.archived_at !== null)
		throw new Failure("No active site has that slug.");
	const fields = siteFields(site);
	const { site_id, strict, events, page_properties } = await answer(
		api.GET("/v1/sites/{id}/tracking-plan", {
			params: { path: { id: site.id } },
		}),
	);
	if (
		site_id !== site.id ||
		strict !== site.settings.strict ||
		!events ||
		!page_properties
	)
		throw new Failure(
			"The tracking plan does not match the site. Try pull again.",
		);
	const funnels: NonNullable<ConfigFile["funnels"]> = [];
	let bytes = 0;
	for await (const row of listFunnels(api, site.id, true)) {
		const { slug, name, steps, window_days, managed_by, revision } = row;
		if (
			(managed_by !== "dashboard" && managed_by !== "config") ||
			(managed_by === "dashboard" && !revision)
		)
			throw new Failure(
				"The server did not identify a funnel's editor or revision.",
			);
		const item = {
			slug,
			name,
			...(row.purpose !== undefined && { purpose: row.purpose }),
			steps,
			window_days,
			...(managed_by === "dashboard" ? { adopt_revision: revision } : {}),
		};
		bytes += Buffer.byteLength(JSON.stringify(item));
		guardSize(bytes);
		funnels.push(item);
	}
	const checked = validateConfig({
		...fields,
		tracking_plan: { strict, events, page_properties },
		funnels,
	});
	if (!checked.ok)
		throw new Failure(
			"The site contains an invalid setting or a possible secret. No file was written.",
		);
	const data = `${escapeText(JSON.stringify(checked.config, null, 2), "json")}\n`;
	guardSize(Buffer.byteLength(data));
	// In addition to the config schema's key and token checks, reject a
	// site key or long hex digest embedded inside a free-text label.
	if (data.includes(site.site_key) || /[a-f0-9]{32,}/i.test(data))
		throw new Failure(
			"The site contains a possible key or digest. No file was written.",
		);
	const replacing = existing !== null;
	const preview = replacing && context.values.confirm !== true;
	if (!preview) await publishConfig(path, data, existing);
	const adoptions = funnels.filter((item) => item.adopt_revision).length;
	if (context.json) {
		printJson(context.io, {
			path,
			site: slug,
			action: preview ? "would_replace" : replacing ? "replaced" : "created",
			...(existing ? { previous_bytes: Number(existing.size) } : {}),
			funnels: funnels.length,
			adoptions,
		});
	} else {
		const action = preview
			? "Would replace"
			: replacing
				? "Replaced"
				: "Created";
		const old = existing ? ` (${existing.size} bytes before replacement)` : "";
		context.io.out(
			`${action} ${text(path)}${old} with the config for ${text(slug)} (${text(checked.config.site.name ?? slug)}).`,
		);
		context.io.out(
			`Includes site settings, privacy, traffic, Stripe, the tracking plan and ${funnels.length} funnels. Apply will adopt ${adoptions} dashboard funnels.`,
		);
		if (preview) context.io.out("Use --confirm to replace the entire file.");
	}
	if (preview)
		throw new Failure(
			"The file already exists. Review the preview before using --confirm.",
		);
}
