import { createHash } from "node:crypto";
import {
	cookieLifetimeSchema,
	DEFAULT_COOKIE_LIFETIME,
	draftNotice,
	emailDelivery,
	emailGrantRevision,
	errorBody,
	errorBodySchema,
	noticeEvidenceSchema as evidence,
	NOTICE_TEMPLATE_VERSION,
	retentionMonthsSchema,
	noticeSettingsSchema as settings,
	siteSlugSchema,
	NOTICE_TOPICS as topics,
} from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { AppEnv } from "../app.js";
import { sendError } from "../errors.js";
import type { EventStore } from "../store/event-store.js";
import type { PrivacyEvidence } from "../store/privacy-evidence.js";
import type { Site, SiteStore } from "../store/site-store.js";

export type Policy = z.infer<typeof settings>;
function policy(site: Site, data: PrivacyEvidence | null): Policy {
	const s = site.settings;
	return settings.parse({
		analytics_mode: s.analytics_mode,
		email_delivery: emailDelivery(s.email),
		require_consent: s.require_consent,
		respect_gpc: s.respect_gpc,
		identity_mode: s.identity_mode,
		cookie_lifetime: s.cookie_lifetime,
		has_exclusions: s.excluded_paths.length > 0,
		extra_params: s.allowed_params.length > 0,
		strict: s.strict,
		plan_events: data?.plan_events,
		plan_properties: data?.plan_properties,
		search_console: s.search_console
			? (s.search_console.schedule ?? "manual")
			: "off",
		search_domain: s.search_console?.coverage === "domain_and_children",
		traits: s.trait_keys.length > 0,
		traits_allow_email: s.traits_allow_email,
		traffic_rules: s.traffic_rules.length > 0,
		bots: s.bots,
		declared_bots: s.declared_bots,
		polar: s.polar
			? s.polar.trust_external_customer_id
				? "account"
				: "payments"
			: "off",
		stripe_account_from: s.stripe.account_id_from,
		retention_months: s.retention_months,
		stale_after_minutes: s.stale_after_minutes,
		attribution_lookback_days: s.attribution_lookback_days,
	});
}

export type Evidence = z.infer<typeof evidence>;
function observations(
	data: PrivacyEvidence | null,
	now: Date,
	minutes: number,
	complete: boolean,
): Evidence {
	const seen = (value?: boolean) =>
		value === undefined ? "unknown" : value ? "seen" : "not_seen";
	const recent = (at?: Date | null) =>
		at === undefined
			? "unknown"
			: at === null
				? "not_seen"
				: now.getTime() - at.getTime() <= minutes * 60000
					? "recent"
					: "stale";
	return {
		browser: recent(data?.browser),
		page_requests: recent(data?.page_requests),
		backend_events: recent(data?.backend_events),
		account_links: seen(data?.account_links),
		payments: seen(data?.payments),
		payment_links: seen(data?.payment_links),
		stripe_configured: seen(data?.stripe_configured),
		identify_configured: seen(data?.identify_configured),
		polar_configured: seen(data?.polar_configured),
		search_configured: seen(data?.search_configured),
		cookie_issued: seen(data?.cookie_issued),
		consent_missing: seen(
			data?.consent_missing || complete ? data?.consent_missing : undefined,
		),
		stored_import: seen(data?.stored_import),
		import_selected: !data
			? "unknown"
			: data.import_selected === null
				? "not_seen"
				: data.import_selected
					? "selected"
					: "stale",
		daily_sales: seen(data?.daily_sales),
		stored_traits: seen(data?.stored_traits),
	};
}
const draft = z
	.object({
		settings,
		capabilities: z.object({
			tracker: z.boolean(),
			page_requests: z.boolean(),
			backend_events: z.boolean(),
			identify: z.boolean(),
			payment_links: z.boolean(),
			imports: z.boolean(),
			daily_sales: z.boolean(),
			purge: z
				.boolean()
				.describe(
					"This draft has a retention window for the daily purge. A configured window does not verify that a job has run.",
				),
			objection: z.boolean(),
			delivery: z.boolean(),
			country_lookup: z.boolean(),
		}),
		cookie: z
			.object({
				name: z.string(),
				lifetime: cookieLifetimeSchema,
				party: z.literal("first_party"),
				purpose: z.literal("return_visits"),
			})
			.nullable(),
		short: z.string(),
		long: z.string(),
		review: z.array(z.string()),
	})
	.openapi("PrivacyDraft");
export type Draft = z.infer<typeof draft>;
const revision = z.string().regex(/^[0-9a-f]{64}$/);
const reviewSchema = z
	.object({
		state: z.enum(["never", "changed", "current", "unavailable"]),
		reviewed_at: z.iso.datetime().nullable(),
		revision: revision.nullable(),
		changes: z.array(z.enum(Object.values(topics))),
	})
	.openapi("PrivacyReview");

const digest = (value: unknown) =>
	createHash("sha256").update(JSON.stringify(value)).digest("hex");
// Hash only fixed, typed facts. Exclude text, freshness, ordinary activity,
// refusals, counts and cookie issuance. Keep the order independent of input.
export function noticeFacts(
	live: Draft,
	e: Evidence,
	version: number,
	deliveryRevision?: string,
) {
	const p: Policy = live.settings;
	const c = live.capabilities;
	return {
		template: digest(version),
		mode: digest(p.analytics_mode),
		consent: digest(p.require_consent),
		gpc: digest(p.respect_gpc),
		tracking: digest([
			p.has_exclusions,
			p.extra_params,
			p.strict,
			p.traffic_rules,
			p.bots,
			p.declared_bots,
			c.country_lookup,
			c.tracker,
			c.page_requests,
		]),
		plan: digest([p.plan_events, p.plan_properties]),
		storage: digest([
			p.identity_mode,
			p.identity_mode === "persistent" ? p.cookie_lifetime : null,
		]),
		accounts: digest([
			c.identify,
			c.backend_events,
			p.traits,
			p.traits_allow_email,
			e.identify_configured,
			e.account_links,
			e.stored_traits,
			e.backend_events === "recent" || e.backend_events === "stale",
		]),
		payments: digest([
			c.daily_sales,
			c.payment_links,
			e.payments,
			e.payment_links,
			e.daily_sales,
			p.analytics_mode === "extended" ? p.attribution_lookback_days : null,
		]),
		stripe: digest([p.stripe_account_from, e.stripe_configured]),
		polar: digest([p.polar, e.polar_configured]),
		search: digest([p.search_console, p.search_domain, e.search_configured]),
		imports: digest([c.imports, e.stored_import]),
		retention: digest([c.purge, p.retention_months]),
		delivery: digest(
			c.delivery && deliveryRevision ? [true, deliveryRevision] : c.delivery,
		),
	};
}
type Facts = ReturnType<typeof noticeFacts>;
function differences(before: Record<string, string>, after: Facts) {
	return (Object.keys(topics) as (keyof Facts)[])
		.filter((key) => before[key] !== after[key])
		.map((key) => topics[key]);
}
function comparison(
	id: string,
	raw: PrivacyEvidence | null,
	facts: Facts,
): z.infer<typeof reviewSchema> {
	const reviewed_at = raw?.reviewed_at?.toISOString() ?? null;
	if (
		!raw ||
		(raw.facts &&
			!z
				.record(z.enum(Object.keys(topics) as (keyof Facts)[]), revision)
				.safeParse(raw.facts).success)
	)
		return { state: "unavailable", reviewed_at, changes: [], revision: null };
	const changes = raw.facts ? differences(raw.facts, facts) : [];
	return {
		state: !raw.facts ? "never" : changes.length ? "changed" : "current",
		reviewed_at,
		changes,
		revision: digest([id, facts]),
	};
}
export const noticeSchema = z
	.object({
		version: z.literal(1),
		draft: z.literal(true),
		live: draft,
		review: reviewSchema,
		evidence,
		proposal: z
			.object({
				changed: z.array(settings.keyof()),
				changes: z.array(z.enum(Object.values(topics))),
				draft,
			})
			.nullable(),
	})
	.openapi("PrivacyNotice");
const input = z
	.object({
		preview: z
			.object({
				slug: siteSlugSchema,
				delivery_revision: revision
					.optional()
					.describe(
						"Site-bound SHA-256 comparison of active recipient IDs and enabled reports from a config preview. Never supply addresses. Omission retains live recipients.",
					),
				settings: settings
					.extend({ retention_months: retentionMonthsSchema })
					.partial(),
			})
			.strict()
			.optional(),
	})
	.strict()
	.openapi("PrivacyNoticeInput");
const headers = z.object({ "x-request-id": z.string() });
const error = (description: string) => ({
	description,
	headers,
	content: { "application/json": { schema: errorBodySchema } },
});
const route = createRoute({
	path: "/sites/{id}/privacy-notice",
	method: "post",
	summary: "Draft a site-specific analytics notice for review",
	description:
		"Read only. Send {} for the live policy. An optional preview contains the validated config slug and selected settings only. Omitted values keep their live settings. Evidence is always live, never a forecast. Recent and stale use the live site threshold. Seen denotes a retained record, not current activity or consent. Unknown means the observation could not be verified. No auto-publication. Needs read on this site or the owner session and CSRF token.",
	request: {
		params: z.object({ id: z.uuid() }),
		body: {
			required: true,
			content: { "application/json": { schema: input } },
		},
	},
	responses: {
		200: {
			description:
				"Versioned facts, two editable drafts and a review checklist.",
			headers,
			content: { "application/json": { schema: noticeSchema } },
		},
		400: error("Invalid preview."),
		401: error("Sign in."),
		403: error("Read scope required."),
		404: error("No such accessible active site."),
	},
});

const acknowledge = createRoute({
	path: "/sites/{id}/privacy-review",
	method: "post",
	summary: "Mark the current live privacy drafts reviewed",
	description:
		"Explicit operator action. Supply the revision from the live privacy notice. Requires the owner session with CSRF or both read and manage for this site. No publication or verification of deployed wording.",
	request: {
		params: z.object({ id: z.uuid() }),
		body: {
			required: true,
			content: {
				"application/json": { schema: z.object({ revision }).strict() },
			},
		},
	},
	responses: {
		200: {
			description: "Recorded review time.",
			headers,
			content: {
				"application/json": {
					schema: z.object({ reviewed_at: z.iso.datetime() }),
				},
			},
		},
		400: error("Invalid revision."),
		401: error("Sign in."),
		403: error("Read and manage required."),
		404: error("No such accessible active site."),
		409: error("Live facts changed or unavailable. Read the notice again."),
		500: error("Review unavailable."),
	},
});
export function mountPrivacyNotice(
	v1: OpenAPIHono<AppEnv>,
	sites: SiteStore,
	store: Pick<EventStore, "privacyEvidence">,
	clock: () => Date,
	complete: () => boolean,
	country: boolean,
) {
	v1.openapi(acknowledge, async (c) => {
		c.header("cache-control", "private, no-store");
		if (!sites.recordPrivacyReview) return sendError(c, "internal_error");
		const id = c.req.valid("param").id;
		const now = clock();
		const when = await sites.recordPrivacyReview(id, now, (site, raw) => {
			const p = policy(site, raw);
			const seen = observations(raw, now, p.stale_after_minutes, complete());
			const facts = noticeFacts(
				draftNotice(p, seen, site.siteKey, country),
				seen,
				NOTICE_TEMPLATE_VERSION,
				emailGrantRevision(site.id, site.settings.email),
			);
			return comparison(site.id, raw, facts).revision ===
				c.req.valid("json").revision
				? facts
				: null;
		});
		if (!when) return sendError(c, "not_found");
		if (when === "conflict")
			return c.json(
				errorBody(
					"conflict",
					"Live facts changed or are unavailable. Read the drafts again.",
					c.get("requestId"),
				),
				409,
			);
		return c.json({ reviewed_at: when.toISOString() }, 200);
	});
	v1.openapi(route, async (c) => {
		const site = await sites.get(c.req.valid("param").id);
		if (!site || site.archivedAt) return sendError(c, "not_found");
		const now = clock();
		const raw =
			(await store.privacyEvidence?.(site.id, now).catch(() => null)) ?? null;
		const live = policy(site, raw);
		const { preview } = c.req.valid("json");
		const proposed = preview
			? settings.parse({ ...live, ...preview.settings })
			: null;
		if (
			preview &&
			proposed &&
			(preview.slug !== site.slug ||
				(preview.delivery_revision !== undefined &&
					preview.settings.email_delivery !== true) ||
				proposed.analytics_mode !== live.analytics_mode ||
				(live.analytics_mode === "privacy" &&
					(proposed.identity_mode !== "cookieless" ||
						proposed.cookie_lifetime !== DEFAULT_COOKIE_LIFETIME ||
						proposed.traits ||
						proposed.traits_allow_email ||
						proposed.extra_params ||
						preview.settings.polar !== undefined ||
						preview.settings.stripe_account_from !== undefined)))
		) {
			return sendError(c, "validation_failed", ["preview"]);
		}

		const seen = observations(
			raw ?? null,
			now,
			live.stale_after_minutes,
			complete(),
		);
		const render = (p: Policy) => draftNotice(p, seen, site.siteKey, country);
		const current = render(live);
		const deliveryRevision = emailGrantRevision(site.id, site.settings.email);
		const facts = noticeFacts(
			current,
			seen,
			NOTICE_TEMPLATE_VERSION,
			deliveryRevision,
		);
		const proposedDraft = proposed ? render(proposed) : null;
		const proposedFacts = proposedDraft
			? noticeFacts(
					proposedDraft,
					seen,
					NOTICE_TEMPLATE_VERSION,
					preview?.delivery_revision ?? deliveryRevision,
				)
			: null;
		c.header("cache-control", "private, no-store");
		return c.json(
			{
				version: 1 as const,
				draft: true as const,
				live: current,
				review: comparison(site.id, raw, facts),
				evidence: seen,
				proposal:
					proposed && proposedDraft && proposedFacts
						? {
								changed: settings
									.keyof()
									.options.filter(
										(k) =>
											live[k] !== proposed[k] ||
											(k === "email_delivery" &&
												facts.delivery !== proposedFacts.delivery),
									),
								draft: proposedDraft,
								changes: differences(facts, proposedFacts),
							}
						: null,
			},
			200,
		);
	});
}
