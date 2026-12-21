import { randomUUID } from "node:crypto";
import {
	type AnalyticsMode,
	type DeclaredBotMode,
	type IdentityMode,
	incompatiblePrivacySettings,
	type StripeSettings,
	type TrafficRule,
} from "@folkstats/core";

/**
 * Every read and write of sites goes through this interface. Sites are not
 * event data and live outside the EventStore.
 */

/**
 * What a site may set. Both lists are checked by the route before they get
 * here. `excluded_paths` are the patterns of "The event" in
 * `docs/architecture.md`, and `allowed_params` are extra query parameter
 * names. A site with nothing set has two empty lists.
 */
export interface SiteSettings {
	search_console?: import("@folkstats/core").SearchConsoleIntent | null;
	analytics_mode: AnalyticsMode;
	identity_mode: IdentityMode;
	cookie_lifetime: string;
	marker_automation: boolean;
	primary_funnel?: string | null;
	/** Null on read until a legacy site has an explicit retention window. */
	retention_months: number | null;
	excluded_paths: string[];
	allowed_params: string[];
	/**
	 * How many minutes without an event make the site read as stale (#38). A
	 * site that never set it follows the default, so the default can change
	 * for every site that did not choose.
	 */
	stale_after_minutes: number;
	/**
	 * How many days before a payment a session may start and still be its last
	 * touch (#18). A site that never set it follows the default.
	 */
	attribution_lookback_days: number;
	/**
	 * How many days after the server received money that is not attributed
	 * the scheduled pass resolves it again (#24). A site that never set it
	 * follows the default.
	 */
	attribution_settle_days: number;
	/**
	 * The limits on rate of the site's events (#66), see `ingest-limits.ts`.
	 * A site that never set one follows its default, so the default can change
	 * for every site that did not choose.
	 */
	site_events_per_minute: number;
	site_event_burst: number;
	address_events_per_minute: number;
	address_event_burst: number;
	/**
	 * The caps on distinct event names and property keys of the site's
	 * browser events (#180), see `name-register.ts`. A site that never set one
	 * follows its default, as the limits on rate do.
	 */
	max_event_names: number;
	max_property_keys: number;
	/**
	 * The operator's consent choice (#82), or null when nobody has made it.
	 * Ingest reads it (#93). True drops a browser event without the mark of
	 * consent, and null takes events as false does.
	 */
	require_consent: boolean | null;
	/**
	 * Whether Global Privacy Control counts as a refusal (#82). Default true.
	 * Ingest reads it (#93).
	 */
	respect_gpc: boolean;
	/**
	 * Strict mode (#192). When true, ingest holds the site's browser events to
	 * its tracking plan. Default false, and then everything is stored.
	 */
	strict: boolean;
	/**
	 * The traits the site accepts on an identify (#178), at most 20 keys.
	 * Empty by default, so nothing is accepted until the site names its
	 * traits. A trait with another key is dropped and counted.
	 */
	trait_keys: string[];
	/**
	 * Whether a trait value that holds an email address is stored (#178).
	 * Default false, and then such a value is dropped and counted.
	 */
	traits_allow_email: boolean;
	/**
	 * What ingest does with a browser event from a declared bot (#57), `count`
	 * or `drop`, or `keep` (#213). Default `count`.
	 */
	declared_bots: DeclaredBotMode;
	bots: "keep" | "stop";
	default_kinds: import("@folkstats/core").ActorKind[];
	bot_thresholds: import("@folkstats/core").BotThresholds;
	/**
	 * How Stripe money is read for the site (#36): where the account id is
	 * read, and whether a checkout must name the site in its metadata. The
	 * defaults read no account id and need no tag.
	 */
	stripe: StripeSettings;
	email?: import("@folkstats/core").EmailSettings | null;
	polar?: import("@folkstats/core").PolarSettings | null;
	/**
	 * The traffic rules (#114), in order, each checked by the schema in
	 * `packages/core/src/site.ts` and stored in its normalised form. Empty by
	 * default.
	 */
	traffic_rules: TrafficRule[];
}

export interface Site {
	/** Private per-site token generation. Never in API responses. */
	identityGeneration: string | null;
	id: string;
	slug: string;
	name: string;
	/** In the order the owner gave. Lower case, ASCII form, no repeats. */
	hostnames: string[];
	/** The public key the script names its site with. Not a secret. */
	siteKey: string;
	timeZone: string;
	baseCurrency: string;
	settings: SiteSettings;
	archivedAt: Date | null;
	/**
	 * True for a site that the demo data commands made (#19). Read only. A
	 * client can never set it, and no route changes it.
	 */
	isDemo: boolean;
	/** The latest synthetic test event (#38), or null. Never fresh data. */
	lastTestEventAt: Date | null;
	/**
	 * When the owner pinned the site to the top of the Sites page, or null.
	 * A preference of the install and not a setting. Read only here, and only
	 * `setPinned` changes it.
	 */
	pinnedAt: Date | null;
	createdAt: Date;
	updatedAt: Date;
}

/** The fields a client may give. The key and the id are never among them. */
export interface NewSite {
	slug: string;
	name: string;
	hostnames: string[];
	timeZone: string;
	baseCurrency: string;
	/** A key left out is an empty list. */
	settings: Partial<SiteSettings>;
}

export interface SitePatch {
	slug?: string;
	name?: string;
	hostnames?: string[];
	timeZone?: string;
	baseCurrency?: string;
	/** The keys given replace those keys. The keys left out are kept. */
	settings?: Partial<SiteSettings>;
	archived?: boolean;
}

export const SITE_SORT_FIELDS = [
	"name",
	"slug",
	"created_at",
	"updated_at",
] as const;
export type SiteSortField = (typeof SITE_SORT_FIELDS)[number];

export interface SiteListQuery {
	/** Plain text. Matched against the name, the slug and every hostname. */
	search?: string;
	sort: SiteSortField;
	direction: "asc" | "desc";
	includeArchived: boolean;
	limit: number;
	/**
	 * Only this site, for a key restricted to it (#55). Left out, every site
	 * that matches.
	 */
	onlyId?: string;
}

export class ModeLockedError extends Error {}
/** Rotate under the site lock. An earlier cookie cannot come back after
 * an off/on cycle, a changed consent policy or a shorter lifetime. */
export function identityGeneration(
	previous: {
		generation: string | null;
		settings: Omit<SiteSettings, "analytics_mode">;
	} | null,
	settings: Partial<SiteSettings>,
) {
	if (
		(settings.identity_mode ?? previous?.settings.identity_mode) !==
		"persistent"
	)
		return null;
	const fields = [
		"identity_mode",
		"cookie_lifetime",
		"require_consent",
		"respect_gpc",
	] as const;
	if (
		!previous?.generation ||
		fields.some(
			(key) =>
				settings[key] !== undefined && settings[key] !== previous.settings[key],
		)
	)
		return randomUUID();
	return previous.generation;
}

export class PrivacySettingsError extends Error {
	constructor(readonly fields: string[]) {
		super();
	}
}

/** Mode is fixed from the moment we issue a site key. An empty site can
 * already have queued traffic, a credential or a tracker in circulation. */
export function checkMode(
	mode: AnalyticsMode,
	settings: Partial<SiteSettings>,
) {
	if (settings.analytics_mode !== undefined && settings.analytics_mode !== mode)
		throw new ModeLockedError();
	if (mode !== "extended") {
		const incompatible = incompatiblePrivacySettings(settings);
		if (incompatible.length)
			throw new PrivacySettingsError(
				incompatible.map((key) => `settings.${key}`),
			);
	}
}

/** A slug or a hostname that another site already holds. Names the field only. */
export class SiteConflictError extends Error {
	override name = "SiteConflictError";
	constructor(
		readonly field:
			| "slug"
			| "hostnames"
			| "settings.search_console"
			| "settings.polar",
	) {
		super(`A site already holds this ${field}.`);
	}
}

/** A time zone the database does not know. It holds no value, so nothing of it can leak. */
export class SiteTimeZoneError extends Error {
	override name = "SiteTimeZoneError";
	constructor() {
		super("The database does not know this time zone.");
	}
}

export interface SiteStore {
	/** Recompute the review from locked settings and fresh evidence before recording it. */
	recordPrivacyReview?(
		id: string,
		now: Date,
		compare: (
			site: Site,
			evidence: import("./privacy-evidence.js").PrivacyEvidence,
		) => Record<string, string> | null,
	): Promise<Date | "conflict" | null>;
	create(input: NewSite): Promise<Site>;
	list(query: SiteListQuery): Promise<Site[]>;
	get(id: string): Promise<Site | null>;
	/** Changes the one site it names. Null when there is no such site. */
	update(id: string, patch: SitePatch): Promise<Site | null>;
	/**
	 * The site a public key names, archived or not, or null. The caller
	 * decides what an archived site may do. Ingest uses it.
	 */
	findBySiteKey(siteKey: string): Promise<Site | null>;
	/**
	 * The site whose host name list holds this host name, archived or not, or
	 * null. The host name must already be in its stored form. A host name
	 * belongs to one site only. CORS uses it.
	 */
	findByHostname(hostname: string): Promise<Site | null>;
	/**
	 * Pins or unpins one site, archived or not, and answers the site as it is
	 * now, or null when there is no such site. Idempotent: pinning a pinned
	 * site keeps its first pin time and unpinning a site that is not pinned
	 * changes nothing. It never touches `updated_at`.
	 */
	setPinned(id: string, pinned: boolean): Promise<Site | null>;
	/**
	 * Moves the time of each site's latest test event forward (#38). A time
	 * that is not later than the stored one changes nothing, and it never
	 * touches `updated_at` or any other field. One statement for the batch.
	 */
	recordTestEvents(marks: { siteId: string; at: Date }[]): Promise<void>;
}
