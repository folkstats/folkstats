import { randomUUID } from "node:crypto";
import type { components } from "@folkstats/api-client";
import { HOSTILE_TERMINAL } from "./hostile.js";
import { fakeApiKey } from "./secrets.js";

/**
 * Answers in the shapes of the OpenAPI document, typed by the generated
 * client, so a fixture that drifts from the document is a type error.
 */
type Site = components["schemas"]["Site"];
type ApiKey = components["schemas"]["ApiKey"];
type CreatedApiKey = components["schemas"]["CreatedApiKey"];
type RevokedApiKey = components["schemas"]["RevokedApiKey"];
type ErrorResponse = components["schemas"]["ErrorResponse"];
type Drops = components["schemas"]["Drops"];
type Bots = components["schemas"]["Bots"];
type TrafficRules = components["schemas"]["TrafficRules"];
type TrackingPlan = components["schemas"]["TrackingPlan"];
type Jobs = components["schemas"]["Jobs"];
type JobHealth = components["schemas"]["JobHealth"];
type ActorList = components["schemas"]["ActorList"];
type Journey = components["schemas"]["Journey"];
type RevenueRows = components["schemas"]["RevenueRows"];

export function siteFixture(overrides: Partial<Site> = {}): Site {
	return {
		id: randomUUID(),
		slug: "shop",
		name: "Shop",
		hostnames: ["shop.example", "www.shop.example"],
		site_key: "sk_public_example",
		time_zone: "Europe/Oslo",
		base_currency: "NOK",
		settings: {
			analytics_mode: "extended",
			identity_mode: "cookieless",
			cookie_lifetime: "P13M",
			marker_automation: false,
			excluded_paths: ["/admin/*"],
			allowed_params: [],
			stale_after_minutes: 2880,
			attribution_lookback_days: 30,
			retention_months: 24,
			attribution_settle_days: 7,
			site_events_per_minute: 6000,
			site_event_burst: 3000,
			address_events_per_minute: 600,
			address_event_burst: 300,
			max_event_names: 500,
			max_property_keys: 1000,
			require_consent: null,
			respect_gpc: true,
			strict: false,
			trait_keys: [],
			traits_allow_email: false,
			bots: "keep",
			bot_thresholds: {},
			default_kinds: ["person"],
			declared_bots: "count",
			stripe: {
				account_id_from: "none",
				account_id_key: null,
				require_site_tag: false,
				products: [],
			},
			traffic_rules: [],
		},
		archived_at: null,
		pinned: false,
		demo: false,
		created_at: "2026-12-01T10:00:00.000Z",
		updated_at: "2026-12-02T10:00:00.000Z",
		...overrides,
	};
}

export function keyFixture(overrides: Partial<ApiKey> = {}): ApiKey {
	return {
		id: "abcdefghij12",
		name: "Backend",
		scopes: ["read", "manage"],
		site_id: null,
		created_by_key_id: null,
		created_at: "2026-12-01T10:00:00.000Z",
		last_used_at: null,
		revoked_at: null,
		...overrides,
	};
}

export function createdKeyFixture(
	overrides: Partial<CreatedApiKey> = {},
): CreatedApiKey {
	const key = fakeApiKey();
	return {
		id: key.slice(4, 16),
		name: "Agent",
		key,
		scopes: ["read"],
		site_id: null,
		created_at: "2026-12-08T10:00:00.000Z",
		...overrides,
	};
}

export function revokedKeyFixture(
	overrides: Partial<RevokedApiKey> = {},
): RevokedApiKey {
	return {
		...keyFixture({ revoked_at: "2026-12-08T11:00:00.000Z" }),
		revoked_count: 2,
		...overrides,
	};
}

export function errorFixture(
	code: ErrorResponse["error"]["code"],
	message: string,
	fields?: string[],
): ErrorResponse {
	return {
		error: {
			code,
			message,
			request_id: "req-fixture",
			...(fields ? { fields } : {}),
		},
	};
}

export function dropsFixture(overrides: Partial<Drops> = {}): Drops {
	return {
		site_id: randomUUID(),
		from: "2026-11-10",
		to: "2026-12-09",
		total: 12,
		reasons: [
			{ reason: "hostname_not_allowed", count: 9 },
			{ reason: "site_rate", count: 3 },
		],
		days: [
			{ day: "2026-12-08", reason: "hostname_not_allowed", count: 9 },
			{ day: "2026-12-09", reason: "site_rate", count: 3 },
		],
		counter: {
			since: "2026-12-09T08:00:00.000Z",
			complete: true,
			failing: false,
			failed_writes: 0,
			last_failed_at: null,
			lost: 0,
		},
		...overrides,
	};
}

export function trackingPlanFixture(
	overrides: Partial<TrackingPlan> = {},
): TrackingPlan {
	return {
		site_id: randomUUID(),
		strict: true,
		page_properties: {
			section: { type: "string", description: "The part of the site." },
		},
		events: {
			signup: {
				description: "A person finished signing up.",
				properties: {
					plan: { type: "string", description: "The plan they chose." },
				},
			},
		},
		...overrides,
	};
}

export function actorsFixture(overrides: Partial<ActorList> = {}): ActorList {
	return {
		site_id: randomUUID(),
		range: {
			from: "2026-11-10T00:00:00.000Z",
			to: "2026-11-13T00:00:00.000Z",
			from_date: "2026-11-10",
			to_date: "2026-11-12",
			time_zone: "UTC",
		},
		as_of: "2026-11-20T11:59:55.000Z",
		rows: [
			{
				actor: "u-alice",
				type: "user",
				kind: "person",
				first_seen: "2026-11-10T09:00:00.000Z",
				last_seen: "2026-11-12T08:00:00.000Z",
				sessions: 2,
				first_source: { channel: "search", source: "google" },
				shared: false,
			},
			{
				actor: "05050505050505050505050505050505",
				type: "visitor",
				kind: "crawler",
				first_seen: "2026-11-12T11:00:00.000Z",
				last_seen: "2026-11-12T11:01:00.000Z",
				sessions: 1,
				first_source: { channel: "direct", source: null },
				shared: true,
			},
			{
				actor: "u-bob",
				type: "user",
				kind: "agent",
				first_seen: "2026-11-10T12:00:00.000Z",
				last_seen: "2026-11-11T18:00:00.000Z",
				sessions: 0,
				first_source: null,
				shared: false,
			},
		],
		limit: 25,
		next_cursor: null,
		freshness: {
			state: "fresh",
			as_of: "2026-11-20T12:00:00.000Z",
			stale_after_minutes: 2880,
			last_event_at: "2026-11-12T08:00:00.000Z",
			last_test_event_at: null,
			kinds: {
				browser: { state: "fresh", last_event_at: "2026-11-12T08:00:00.000Z" },
				server: { state: "fresh", last_event_at: "2026-11-12T08:00:00.000Z" },
				request: { state: "never", last_event_at: null },
			},
		},
		...overrides,
	};
}

/**
 * A user's journey (#74): two traits (#178), one session with a page view
 * and a declared event, and a server event with an undeclared name. Every
 * text a visitor could write is a distinct word, so a test can look for each.
 */
export function journeyFixture(overrides: Partial<Journey> = {}): Journey {
	return {
		site_id: randomUUID(),
		type: "user",
		actor: "u-alice",
		shared: false,
		as_of: "2026-11-20T11:59:55.000Z",
		mode: "live",
		traits: [
			{
				key: "company",
				value: "trait-browser-word",
				source: "browser",
				updated_at: "2026-11-10T09:10:00.000Z",
			},
			{
				key: "plan",
				value: "trait-backend-word",
				source: "backend",
				updated_at: "2026-11-09T08:00:00.000Z",
			},
		],
		items: [
			{
				kind: "session",
				actor_kind: "person",
				device: "desktop",
				browser: "Firefox",
				browser_major: 134,
				os: "Linux",
				os_major: null,
				bot_rules_version: null,
				bot_reasons: [],
				automation: [],
				session_id: "00000000-0000-4000-8000-000000000001",
				continued: false,
				started_at: "2026-11-10T09:00:00.000Z",
				ended_at: "2026-11-10T09:20:00.000Z",
				pageviews: 1,
				events: 2,
				channel: "search",
				source: "src-word",
				referrer_host: "referrer-word.example",
				utm_source: "utm-source-word",
				utm_medium: "utm-medium-word",
				utm_campaign: "utm-campaign-word",
				utm_term: "utm-term-word",
				utm_content: "utm-content-word",
				landing_page: "/landing-word",
				link: {
					user: "u-alice",
					linked_at: "2026-11-10T09:10:00.000Z",
					proof: "backend",
				},
				steps: [
					{
						type: "pageview",
						event_id: "11",
						at: "2026-11-10T09:00:00.000Z",
						name: null,
						declared: null,
						path: "/path-word",
						hostname: "host-word.example",
						properties: [
							{ key: "theme", value: "page-value-word", declared: false },
							{ key: "width", value: 1280, declared: true },
						],
					},
					{
						type: "event",
						event_id: "12",
						at: "2026-11-10T09:10:00.000Z",
						name: "signup",
						declared: true,
						path: "/event-path-word",
						hostname: "event-host-word.example",
						properties: [
							{ key: "secret-key-word", value: 1, declared: false },
							{ key: "plan", value: "string-value-word", declared: true },
							{ key: "seats", value: 3, declared: true },
							{ key: "trial", value: true, declared: true },
						],
					},
				],
			},
			{
				kind: "server_event",
				actor_kind: "person",
				event_id: "13",
				at: "2026-11-10T12:00:00.000Z",
				name: "undeclared-name-word",
				declared: false,
				path: null,
				hostname: null,
				properties: [],
			},
		],
		limit: 50,
		next_cursor: null,
		freshness: {
			state: "fresh",
			as_of: "2026-11-20T12:00:00.000Z",
			stale_after_minutes: 2880,
			last_event_at: "2026-11-12T08:00:00.000Z",
			last_test_event_at: null,
			kinds: {
				browser: { state: "fresh", last_event_at: "2026-11-12T08:00:00.000Z" },
				server: { state: "fresh", last_event_at: "2026-11-12T08:00:00.000Z" },
				request: { state: "never", last_event_at: null },
			},
		},
		...overrides,
	};
}

/** Every word of `journeyFixture` that is text a visitor could write. */
export const JOURNEY_UNTRUSTED_WORDS = [
	"src-word",
	"referrer-word",
	"utm-source-word",
	"utm-medium-word",
	"utm-campaign-word",
	"utm-term-word",
	"utm-content-word",
	"landing-word",
	"path-word",
	"host-word",
	"page-value-word",
	"theme",
	"event-path-word",
	"event-host-word",
	"secret-key-word",
	"string-value-word",
	"undeclared-name-word",
	"trait-browser-word",
	"trait-backend-word",
] as const;

/** One job of `GET /v1/jobs` (#63), healthy unless told otherwise. */
export function jobFixture(overrides: Partial<JobHealth> = {}): JobHealth {
	return {
		name: "old_salts",
		summary: "Deletes the visitor salts of the days before yesterday.",
		every_seconds: 3600,
		state: "ok",
		overdue: false,
		running: false,
		attempts: 0,
		next_run_at: "2026-12-09T12:30:00.000Z",
		last_started_at: "2026-12-09T11:30:00.000Z",
		last_success_at: "2026-12-09T11:30:00.000Z",
		last_failure_at: null,
		last_error_class: null,
		last_error_code: null,
		...overrides,
	};
}

export function jobsFixture(overrides: Partial<Jobs> = {}): Jobs {
	return {
		as_of: "2026-12-09T12:00:00.000Z",
		this_server_runs_jobs: true,
		email_outbox: [],
		runner: {
			state: "seen",
			last_seen_at: "2026-12-09T11:59:00.000Z",
			stale_after_seconds: 180,
		},
		jobs: [
			jobFixture({
				name: "partitions_ahead",
				summary: "Makes the monthly partitions of the events table.",
				every_seconds: 86400,
			}),
			jobFixture(),
		],
		...overrides,
	};
}

export function botsFixture(overrides: Partial<Bots> = {}): Bots {
	return {
		site_id: randomUUID(),
		from: "2026-11-11",
		to: "2026-12-10",
		declared_bots: "count",
		rules_version: 2,
		path_cap: 200,
		total: 9,
		bots: [
			{ bot: "GPTBot", group: "ai", count: 6 },
			{ bot: "Googlebot", group: "search", count: 3 },
		],
		days: [{ day: "2026-12-10", bot: "GPTBot", count: 6 }],
		paths: [
			{ bot: "GPTBot", path: "/pricing", count: 4 },
			{ bot: "GPTBot", path: HOSTILE_TERMINAL.clear_screen, count: 1 },
			{ bot: "GPTBot", path: null, count: 1 },
		],
		paths_complete: false,
		counter: {
			since: "2026-12-10T00:00:00.000Z",
			complete: true,
			failing: false,
			failed_writes: 0,
			last_failed_at: null,
			lost: 0,
		},
		...overrides,
	};
}

export function trafficRulesFixture(
	overrides: Partial<TrafficRules> = {},
): TrafficRules {
	return {
		site_id: randomUUID(),
		from: "2026-11-11",
		to: "2026-12-10",
		total: 9,
		stored_events: 91,
		stored_declared_bots: 0,
		stored_browser_events: 80,
		total_share: 0.09,
		rules: [
			{
				name: "uptime",
				action: "internal",
				user_agent: "molted-pinger",
				count: 6,
				share: 0.06,
			},
			{
				name: "office",
				action: "internal",
				address: "203.0.113.0/24",
				count: 0,
				share: 0,
			},
			{
				name: "e2e",
				action: "internal",
				marker: HOSTILE_TERMINAL.clear_screen,
				count: 2,
				share: 0.02,
			},
		],
		retired: [{ rule: "old-office", count: 1, share: 0.01 }],
		days: [{ day: "2026-12-10", rule: "uptime", count: 6 }],
		trusts_proxies: false,
		counter: {
			since: "2026-12-10T00:00:00.000Z",
			complete: true,
			failing: false,
			failed_writes: 0,
			last_failed_at: null,
			lost: 0,
		},
		...overrides,
	};
}

/** A page of a site's revenue rows (#310): a payment, a refund and money no visit explains. */
export function revenueRowsFixture(
	overrides: Partial<RevenueRows> = {},
): RevenueRows {
	return {
		site_id: randomUUID(),
		range: {
			from: "2026-10-01T00:00:00.000Z",
			to: "2026-11-01T00:00:00.000Z",
			from_date: "2026-10-01",
			to_date: "2026-10-31",
			time_zone: "UTC",
		},
		as_of: "2026-12-01T12:00:00.000Z",
		livemode: true,
		touch: "first",
		rows: [
			{
				id: "4a3f0d6e-5f43-4a4b-9a0a-6b1f1d0c2e11",
				occurred_at: "2026-10-21T10:00:00.000Z",
				type: "refund",
				amount_minor: 300,
				currency: "EUR",
				minor_unit_digits: 2,
				attribution_state: "attributed",
				attribution_basis: "payment",
				credited_to: { channel: "search", source: "google" },
				actor: null,
				settled_in_base_currency: false,
				amount_with_tax_minor: 357,
				payment_issues: [],
				amount_estimated: true,
			},
			{
				id: "5b4f0d6e-5f43-4a4b-9a0a-6b1f1d0c2e12",
				occurred_at: "2026-10-20T10:00:00.000Z",
				type: "payment",
				amount_minor: 4900,
				currency: "EUR",
				minor_unit_digits: 2,
				attribution_state: "attributed",
				attribution_basis: "user",
				credited_to: { channel: "email", source: null },
				actor: { type: "user", id: "u-alice" },
				settled_in_base_currency: false,
				amount_with_tax_minor: null,
				payment_issues: [],
				amount_estimated: false,
			},
			{
				id: "6c5f0d6e-5f43-4a4b-9a0a-6b1f1d0c2e13",
				occurred_at: "2026-10-19T10:00:00.000Z",
				type: "payment",
				amount_minor: 123456,
				currency: "HUF",
				minor_unit_digits: 2,
				attribution_state: "no_web_session",
				attribution_basis: null,
				credited_to: null,
				actor: { type: "visitor", id: "05050505050505050505050505050505" },
				settled_in_base_currency: true,
				amount_with_tax_minor: null,
				payment_issues: [],
				amount_estimated: false,
			},
		],
		limit: 25,
		next_cursor: null,
		freshness: {
			state: "fresh",
			as_of: "2026-12-01T12:00:00.000Z",
			stale_after_minutes: 2880,
			last_event_at: "2026-12-01T11:00:00.000Z",
			last_test_event_at: null,
			kinds: {
				browser: { state: "fresh", last_event_at: "2026-12-01T11:00:00.000Z" },
				server: { state: "never", last_event_at: null },
				request: { state: "never", last_event_at: null },
			},
		},
		...overrides,
	};
}

type StripeConnection = components["schemas"]["StripeConnection"];
type StripeModeConnection = components["schemas"]["StripeModeConnection"];

/** The event types the server answers in the fixtures (#42). */
export const STRIPE_EVENT_TYPES_FIXTURE = [
	"checkout.session.completed",
	"invoice.paid",
];

/** One mode of a site's connection to Stripe (#42), nothing held unless told otherwise. */
export function stripeModeFixture(
	overrides: Partial<StripeModeConnection> = {},
): StripeModeConnection {
	return {
		secret_held: false,
		secret_opens: false,
		endpoint_id: null,
		event_types: null,
		events_current: null,
		connected_at: null,
		last_verified_at: null,
		last_failed_at: null,
		...overrides,
	};
}

/** A site's connection to Stripe (#42), with no secret held in either mode unless told otherwise. */
export function stripeConnectionFixture(
	overrides: Partial<StripeConnection> = {},
): StripeConnection {
	const siteId = overrides.site_id ?? randomUUID();
	return {
		site_id: siteId,
		api_version: "2026-11-18.endive",
		event_types: STRIPE_EVENT_TYPES_FIXTURE,
		can_connect: true,
		webhook_url: `https://stats.example.com/v1/integrations/stripe/${siteId}`,
		modes: { test: stripeModeFixture(), live: stripeModeFixture() },
		...overrides,
	};
}
export function noticeFixture(
	secret: string,
	consent: boolean,
	retention: number | null = 24,
	mode: Site["settings"]["analytics_mode"] = "privacy",
) {
	return {
		version: 1,
		draft: true,
		proposal: null,
		live: {
			settings: {
				analytics_mode: mode,
				identity_mode: "cookieless",
				require_consent: consent,
				respect_gpc: true,
				cookie_lifetime: "P13M",
				has_exclusions: true,
				extra_params: false,
				strict: false,
				traits: false,
				traits_allow_email: false,
				traffic_rules: false,
				bots: "keep",
				declared_bots: "count",
				stripe_account_from: "none",
				stale_after_minutes: 2880,
				attribution_lookback_days: 30,
				retention_months: retention,
			},
			capabilities: {
				country_lookup: false,
				purge: retention !== null,
				objection: mode === "extended",
			},
			short: secret,
			long: secret,
			review: [secret],
		},
		evidence: {
			browser: "unknown",
			page_requests: "unknown",
			backend_events: "unknown",
			account_links: "unknown",
			payments: "unknown",
			payment_links: "unknown",
			stripe_configured: "unknown",
			polar_configured: "unknown",
			identify_configured: "unknown",
			search_configured: "unknown",
			cookie_issued: "unknown",
			consent_missing: "unknown",
			stored_import: "unknown",
			import_selected: "unknown",
			daily_sales: "seen",
			stored_traits: "unknown",
		},
	};
}
