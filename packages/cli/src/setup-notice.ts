import type { ApiClient, components } from "@folkstats/api-client";
import {
	type AnalyticsMode,
	DEFAULT_ATTRIBUTION_LOOKBACK_DAYS,
	DEFAULT_COOKIE_LIFETIME,
	DEFAULT_DECLARED_BOTS,
	DEFAULT_IDENTITY_MODE,
	DEFAULT_RESPECT_GPC,
	DEFAULT_RETENTION_MONTHS,
	DEFAULT_STALE_AFTER_MINUTES,
	DEFAULT_STRICT,
	DEFAULT_TRAITS_ALLOW_EMAIL,
	draftNotice,
	noticeEvidenceSchema,
	noticeSettingsSchema,
} from "@folkstats/core";
import { answer, Failure } from "./client.js";
import { type Io, text } from "./output.js";

// Before there is a site, use the same generator as the live notice with
// proposed creation defaults and no claims of observed activity.
export function proposedNotice(
	mode: AnalyticsMode,
	consent: boolean | undefined,
) {
	const settings = {
		analytics_mode: mode,
		require_consent: consent ?? null,
		respect_gpc: DEFAULT_RESPECT_GPC,
		identity_mode: DEFAULT_IDENTITY_MODE,
		cookie_lifetime: DEFAULT_COOKIE_LIFETIME,
		strict: DEFAULT_STRICT,
		has_exclusions: false,
		extra_params: false,
		traits: false,
		traits_allow_email: DEFAULT_TRAITS_ALLOW_EMAIL,
		traffic_rules: false,
		bots: "keep",
		declared_bots: DEFAULT_DECLARED_BOTS,
		stripe_account_from: "none",
		retention_months: DEFAULT_RETENTION_MONTHS,
		stale_after_minutes: DEFAULT_STALE_AFTER_MINUTES,
		attribution_lookback_days: DEFAULT_ATTRIBUTION_LOOKBACK_DAYS,
	} as const;
	const unknown = noticeEvidenceSchema.parse(
		Object.fromEntries(
			noticeEvidenceSchema.keyof().options.map((k) => [k, "unknown"]),
		),
	);
	const draft = draftNotice(settings, unknown, "", false, "offline");
	return { source: "proposal", draft: true, version: 1, ...draft };
}

// Setup can run as the owner. Never copy a response string into the
// handoff. Rebuild both drafts and the review questions from validated
// closed facts, using the checked site's public key only for its cookie.
export async function liveNotice(
	api: ApiClient,
	site: components["schemas"]["Site"],
) {
	const data = await answer(
		api.POST("/v1/sites/{id}/privacy-notice", {
			params: { path: { id: site.id } },
			body: {},
		}),
	);
	const policy = noticeSettingsSchema.safeParse(data?.live?.settings);
	const evidence = noticeEvidenceSchema.safeParse(data?.evidence);
	const country = data?.live?.capabilities?.country_lookup;
	if (
		data?.version !== 1 ||
		data.draft !== true ||
		data.proposal !== null ||
		!policy.success ||
		!evidence.success ||
		typeof country !== "boolean" ||
		policy.data.retention_months !== site.settings.retention_months ||
		data.live.capabilities.purge !== (policy.data.retention_months !== null) ||
		policy.data.analytics_mode !== site.settings.analytics_mode ||
		data.live.capabilities.objection !==
			(policy.data.analytics_mode === "extended") ||
		policy.data.require_consent !== site.settings.require_consent ||
		policy.data.identity_mode !== site.settings.identity_mode ||
		policy.data.cookie_lifetime !== site.settings.cookie_lifetime ||
		policy.data.respect_gpc !== site.settings.respect_gpc
	)
		throw new Failure(
			"Cannot verify the live settings for this notice. Check the site and server version before repeating setup.",
		);
	return {
		source: "live",
		draft: true,
		version: 1,
		...draftNotice(policy.data, evidence.data, site.site_key, country),
	};
}
export type SetupNotice = Awaited<ReturnType<typeof liveNotice>>;
export function printNotice(io: Io, notice: SetupNotice) {
	const { analytics_mode, require_consent, respect_gpc } = notice.settings;
	const line = (s: string) => io.out(text(s));
	line(
		notice.source === "proposal"
			? "Proposal only. No live evidence. Confirm defaults after setup."
			: "Drafts for live settings. Verify actual use.",
	);
	line(`Mode  ${analytics_mode} (fixed at creation)`);
	line(
		analytics_mode === "privacy"
			? "Grouped reports and separate daily sales. No account or payment links."
			: "Individual journeys, identification and payment links are possible. Gate each purpose separately.",
	);
	line(
		`Consent  ${require_consent === null ? "Undecided" : require_consent ? "Grant required" : "Can count before a choice"}`,
	);
	line(
		`Global Privacy Control  ${respect_gpc ? "Respected" : "Off on server"}`,
	);
	line(
		notice.cookie
			? `Persistent visitor cookie  ${notice.cookie.lifetime}`
			: "No persistent visitor cookie.",
	);
	line("Short draft");
	line(notice.short);
	line("Detailed draft");
	for (const paragraph of notice.long.split("\n\n")) line(paragraph);
	line("Review before use");
	for (const q of notice.review) line(`- ${q}`);
}
