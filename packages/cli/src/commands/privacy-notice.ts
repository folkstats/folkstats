import type { components } from "@folkstats/api-client";
import {
	type ConfigFile,
	configFileSchema,
	emailDelivery,
	emailGrantRevision,
	parseConfigText,
} from "@folkstats/core";
import { answer, Failure } from "../client.js";
import { type CommandContext, UsageError } from "../command.js";
import { readConfig } from "../config-file.js";
import { printJson, text } from "../output.js";
import { findSite } from "./sites.js";

type Schema = components["schemas"];
// Do not send the file or interpolate any free text. Lists contribute
// only presence or a site-specific recipient digest. Omission keeps live values.
function preview(
	file: ConfigFile,
	siteId: string,
): NonNullable<Schema["PrivacyNoticeInput"]["preview"]> {
	const { site, privacy, tracking_plan, traffic, stripe } = file;
	const s = site.settings;
	const presence = (list: readonly unknown[] | undefined) =>
		list === undefined ? undefined : list.length > 0;
	return {
		slug: site.slug,
		delivery_revision: emailGrantRevision(siteId, file.email),
		settings: {
			// An older file may omit the mode. If it contains a plan or
			// settings that cannot apply to Privacy, require an Extended target.
			analytics_mode:
				privacy.mode ??
				(configFileSchema.safeParse({
					...file,
					privacy: { ...privacy, mode: "privacy" },
				}).success
					? undefined
					: "extended"),
			require_consent: privacy.require_consent,
			email_delivery:
				file.email === undefined ? undefined : emailDelivery(file.email),
			respect_gpc: privacy.respect_gpc,
			has_exclusions: presence(s?.excluded_paths),
			identity_mode: s?.identity_mode,
			cookie_lifetime: s?.cookie_lifetime,
			strict: tracking_plan?.strict,
			plan_events: tracking_plan
				? Object.keys(tracking_plan.events ?? {}).length > 0
				: undefined,
			plan_properties: tracking_plan
				? Object.keys(tracking_plan.page_properties ?? {}).length > 0 ||
					Object.values(tracking_plan.events ?? {}).some(
						(e) => Object.keys(e.properties ?? {}).length > 0,
					)
				: undefined,
			search_console:
				s?.search_console === undefined
					? undefined
					: s.search_console
						? (s.search_console.schedule ?? "manual")
						: "off",
			search_domain:
				s?.search_console === undefined
					? undefined
					: s.search_console?.coverage === "domain_and_children",
			extra_params: presence(s?.allowed_params),
			traffic_rules: presence(traffic?.rules),
			bots: traffic?.bots,
			declared_bots: traffic?.declared_bots,
			traits: presence(s?.trait_keys),
			traits_allow_email: s?.traits_allow_email,
			polar:
				file.polar === undefined
					? undefined
					: file.polar === null
						? "off"
						: file.polar.trust_external_customer_id
							? "account"
							: "payments",
			stripe_account_from: stripe
				? (stripe.account_id_from ?? "none")
				: undefined,
			attribution_lookback_days: s?.attribution_lookback_days,
			retention_months: s?.retention_months,
			stale_after_minutes: s?.stale_after_minutes,
		},
	};
}
export async function privacyNotice(ctx: CommandContext) {
	const path = ctx.values.preview;
	let proposal: ConfigFile | undefined;
	if (typeof path === "string") {
		const result = parseConfigText(await readConfig(path));
		if (!result.ok)
			throw new Failure(
				"Invalid notice preview. Check the file with validate.",
			);
		proposal = result.config;
	}
	const api = ctx.api();
	const { id } = await findSite(api, ctx.positionals[0] ?? "", "The site");
	const body: Schema["PrivacyNoticeInput"] = proposal
		? { preview: preview(proposal, id) }
		: {};
	const data = await answer(
		api.POST("/v1/sites/{id}/privacy-notice", {
			params: { path: { id } },
			body,
		}),
	);
	if (data.version !== 1 || data.draft !== true)
		throw new Failure(
			"Unsupported notice version. Check the server and CLI versions.",
		);
	if (ctx.json) return printJson(ctx.io, data);
	const line = (s: string) => ctx.io.out(text(s));
	const facts = (title: string, record: object) => {
		line(title);
		for (const [k, v] of Object.entries(record)) {
			const value =
				k === "retention_months" && v === null
					? "pending owner decision (automatic purge off)"
					: String(v);
			line(`  ${k}    ${value}`);
		}
	};
	const section = (d: Schema["PrivacyDraft"]) => {
		facts("Settings", d.settings);
		facts("Available features", d.capabilities);
		if (d.cookie) facts("Configured visitor cookie", d.cookie);
		else line("No visitor cookie configured.");
		line("Short draft");
		line(d.short);
		line("Detailed draft");
		for (const paragraph of d.long.split("\n\n")) line(paragraph);
		line("Review before use");
		for (const question of d.review) line(`- ${question}`);
	};
	line("Draft v1 for review. Nothing published.");
	line(
		{
			never: "Never reviewed.",
			current: "Reviewed against current facts.",
			changed: "Changed since review.",
			unavailable: "Unable to check the review.",
		}[data.review?.state ?? "unavailable"],
	);
	if (data.review?.reviewed_at)
		line(`Last reviewed ${data.review.reviewed_at}`);
	if (data.review?.revision) line(`Live revision ${data.review.revision}`);
	for (const change of data.review?.changes ?? []) line(`- ${change}`);
	facts("Live evidence only", data.evidence);
	line("Live policy");
	section(data.live);
	if (data.proposal) {
		line("Proposed policy only. No settings have changed.");
		line(`Changed facts    ${data.proposal.changed.join(", ") || "none"}`);
		for (const change of data.proposal.changes ?? []) line(`- ${change}`);
		section(data.proposal.draft);
	}
}

export async function privacyReview(ctx: CommandContext) {
	const revision = ctx.positionals[1] ?? "";
	if (!/^[a-f0-9]{64}$/.test(revision))
		throw new UsageError(
			"Supply the live revision from privacy notice after reviewing both drafts.",
		);
	const api = ctx.api();
	const { id } = await findSite(api, ctx.positionals[0] ?? "", "The site");
	const data = await answer(
		api.POST("/v1/sites/{id}/privacy-review", {
			params: { path: { id } },
			body: { revision },
		}),
	);
	if (ctx.json) return printJson(ctx.io, data);
	ctx.io.out(
		text(`Review recorded at ${data.reviewed_at}. Nothing published.`),
	);
}
