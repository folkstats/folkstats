import {
	botThresholdsSchema,
	cookieLifetimeSchema,
	DECLARED_BOT_MODES,
	DEFAULT_ANALYTICS_MODE,
	DEFAULT_ATTRIBUTION_LOOKBACK_DAYS,
	DEFAULT_ATTRIBUTION_SETTLE_DAYS,
	DEFAULT_COOKIE_LIFETIME,
	DEFAULT_DECLARED_BOTS,
	DEFAULT_IDENTITY_MODE,
	DEFAULT_RESPECT_GPC,
	DEFAULT_RETENTION_MONTHS,
	DEFAULT_STRICT,
	DEFAULT_TRAITS_ALLOW_EMAIL,
	type DeclaredBotMode,
	defaultKindsSchema,
	emailSettingsSchema,
	funnelSlugSchema,
	MAX_ATTRIBUTION_LOOKBACK_DAYS,
	MAX_ATTRIBUTION_SETTLE_DAYS,
	MIN_ATTRIBUTION_LOOKBACK_DAYS,
	MIN_ATTRIBUTION_SETTLE_DAYS,
	polarResolvedSchema,
	readStripeSettings,
	retentionMonthsSchema,
	samePolarSettings,
	searchConsoleSchema,
	searchPropertyHost,
	type TrafficRule,
	trafficRuleSchema,
} from "@folkstats/core";
import { Kysely, PostgresDialect, sql, type Transaction } from "kysely";
import type pg from "pg";
import type { SiteDatabase } from "../db/site-tables.js";
import {
	DEFAULT_STALE_AFTER_MINUTES,
	MAX_STALE_AFTER_MINUTES,
	MIN_STALE_AFTER_MINUTES,
} from "../freshness.js";
import { EVENT_LIMIT_KEYS, readEventLimits } from "../ingest-limits.js";
import { NAME_CAP_KEYS, readNameCaps } from "../name-register.js";
import { generateSiteKey } from "../sites/site-key.js";
import { readPrivacyEvidence } from "./privacy-evidence.js";
import type { NewDemoSite, SeedSiteStore } from "./seed-store.js";
import {
	checkMode,
	identityGeneration,
	type NewSite,
	type Site,
	SiteConflictError,
	type SiteListQuery,
	type SitePatch,
	type SiteSettings,
	type SiteSortField,
	type SiteStore,
	SiteTimeZoneError,
} from "./site-store.js";

// Reserve the extension namespace on every ordinary update, including
// when the extension itself is absent. Reads and creates use allowlists.
function reserved(key: string) {
	return key.startsWith("cloud_");
}

/** The constraint names in `db/migrations/0002_sites.sql`. */
const SLUG_CONSTRAINT = "sites_slug_key";
const KEY_CONSTRAINT = "sites_site_key_key";
const HOSTNAME_CONSTRAINT = "site_hostnames_pkey";
const UNIQUE_VIOLATION = "23505";
const KEY_ATTEMPTS = 5;

/**
 * The sort fields and the SQL each one stands for. The input only chooses a
 * key of this object. It never becomes SQL.
 */
const SORT_SQL: Record<SiteSortField, ReturnType<typeof sql>> = {
	name: sql`lower(sites.name)`,
	slug: sql`sites.slug`,
	created_at: sql`sites.created_at`,
	updated_at: sql`sites.updated_at`,
};

/** Makes `%`, `_` and the escape character itself plain text in a LIKE pattern. */
export function escapeLike(text: string): string {
	return text.replace(/[\\%_]/g, (character) => `\\${character}`);
}

function violation(error: unknown): { constraint: string | undefined } | null {
	if (
		typeof error === "object" &&
		error !== null &&
		(error as { code?: unknown }).code === UNIQUE_VIOLATION
	) {
		const constraint = (error as { constraint?: unknown }).constraint;
		return {
			constraint: typeof constraint === "string" ? constraint : undefined,
		};
	}
	return null;
}

interface SiteRow {
	id: string;
	slug: string;
	name: string;
	site_key: string;
	time_zone: string;
	base_currency: string;
	analytics_mode: SiteSettings["analytics_mode"];
	settings: Record<string, unknown>;
	archived_at: Date | null;
	is_demo: boolean;
	last_test_event_at: Date | null;
	pinned_at: Date | null;
	created_at: Date;
	updated_at: Date;
	hostnames: string[];
}

/** A stored whole number inside the bounds, or the default for anything else. */
function wholeIn(
	value: unknown,
	min: number,
	max: number,
	fallback: number,
): number {
	return typeof value === "number" &&
		Number.isInteger(value) &&
		value >= min &&
		value <= max
		? value
		: fallback;
}

/** Invalid or incomplete settings must never enable persistence. */
function storedGeneration(
	stored: Record<string, unknown>,
	mode: SiteSettings["analytics_mode"],
) {
	const value = stored.identity_generation;
	return mode === "extended" &&
		stored.identity_mode === "persistent" &&
		typeof value === "string" &&
		/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
			value,
		) &&
		cookieLifetimeSchema.safeParse(
			stored.cookie_lifetime === undefined
				? DEFAULT_COOKIE_LIFETIME
				: stored.cookie_lifetime,
		).success
		? value
		: null;
}

function readSettings(
	stored: Record<string, unknown>,
	siteId: string,
	mode: SiteSettings["analytics_mode"],
	ruleCache: RuleCache,
): Omit<SiteSettings, "analytics_mode"> {
	const list = (value: unknown): string[] =>
		Array.isArray(value)
			? value.filter((item): item is string => typeof item === "string")
			: [];
	const minutes = stored.stale_after_minutes;
	const retention = retentionMonthsSchema.safeParse(stored.retention_months);
	return {
		identity_mode: storedGeneration(stored, mode)
			? "persistent"
			: DEFAULT_IDENTITY_MODE,
		cookie_lifetime:
			mode === "extended" &&
			typeof stored.cookie_lifetime === "string" &&
			cookieLifetimeSchema.safeParse(stored.cookie_lifetime).success
				? stored.cookie_lifetime
				: DEFAULT_COOKIE_LIFETIME,
		excluded_paths: list(stored.excluded_paths),
		allowed_params: list(stored.allowed_params),
		// The route keeps it a whole number inside the bounds. A stored value
		// that is not one reads as the default.
		stale_after_minutes:
			typeof minutes === "number" &&
			Number.isInteger(minutes) &&
			minutes >= MIN_STALE_AFTER_MINUTES &&
			minutes <= MAX_STALE_AFTER_MINUTES
				? minutes
				: DEFAULT_STALE_AFTER_MINUTES,
		attribution_lookback_days: wholeIn(
			stored.attribution_lookback_days,
			MIN_ATTRIBUTION_LOOKBACK_DAYS,
			MAX_ATTRIBUTION_LOOKBACK_DAYS,
			DEFAULT_ATTRIBUTION_LOOKBACK_DAYS,
		),
		attribution_settle_days: wholeIn(
			stored.attribution_settle_days,
			MIN_ATTRIBUTION_SETTLE_DAYS,
			MAX_ATTRIBUTION_SETTLE_DAYS,
			DEFAULT_ATTRIBUTION_SETTLE_DAYS,
		),
		...readEventLimits(stored),
		...readNameCaps(stored),
		// A site made before #82, or without the choice, has not decided.
		require_consent:
			typeof stored.require_consent === "boolean"
				? stored.require_consent
				: null,
		marker_automation: stored.marker_automation === true,
		...(stored.primary_funnel !== undefined && {
			primary_funnel:
				funnelSlugSchema.safeParse(stored.primary_funnel).data ?? null,
		}),
		retention_months: retention.success ? retention.data : null,
		respect_gpc:
			typeof stored.respect_gpc === "boolean"
				? stored.respect_gpc
				: DEFAULT_RESPECT_GPC,
		// The tracking plans read the stored key with `@> '{"strict": true}'`
		// (#192), so only a stored true is strict here too.
		strict: typeof stored.strict === "boolean" ? stored.strict : DEFAULT_STRICT,
		// A site made before #178 named no traits, so it accepts none.
		trait_keys: list(stored.trait_keys),
		traits_allow_email:
			typeof stored.traits_allow_email === "boolean"
				? stored.traits_allow_email
				: DEFAULT_TRAITS_ALLOW_EMAIL,
		// A value the code does not know, such as one from a newer version,
		// reads as the default.
		bots: stored.bots === "stop" ? "stop" : "keep",
		bot_thresholds:
			botThresholdsSchema.safeParse(stored.bot_thresholds).data ?? {},
		default_kinds: defaultKindsSchema.safeParse(stored.default_kinds).data ?? [
			"person",
		],
		declared_bots: (DECLARED_BOT_MODES as readonly unknown[]).includes(
			stored.declared_bots,
		)
			? (stored.declared_bots as DeclaredBotMode)
			: DEFAULT_DECLARED_BOTS,
		// A site made before #36, or a stored value this version does not
		// know, reads no account id and needs no tag.
		...(stored.search_console === undefined
			? {}
			: {
					search_console:
						searchConsoleSchema.safeParse(stored.search_console).data ?? null,
				}),
		stripe: readStripeSettings(stored.stripe),
		...(stored.email === undefined
			? {}
			: { email: emailSettingsSchema.safeParse(stored.email).data ?? null }),
		...(mode === "extended" && stored.polar !== undefined
			? { polar: polarResolvedSchema.safeParse(stored.polar).data ?? null }
			: {}),
		// A site made before #114 has no rules. A stored rule the schema refuses,
		// such as one with an action from a newer version, is left out and the
		// others hold.
		traffic_rules: readTrafficRules(siteId, stored.traffic_rules, ruleCache),
	};
}

/** The fields of a stored rule, as text, to tell a change from none. */
const RULE_FIELDS = [
	"name",
	"action",
	"user_agent",
	"address",
	"marker",
	"server_marker",
] as const;

/**
 * The rules read for each site, with the stored values they were read from
 * (review of #114). A site is read for every event, so the schema runs only
 * when a site's stored rules differ from the last read, which a comparison of
 * a few strings for each rule tells. At most `MAX_CACHED_SITES` sites, the
 * oldest forgotten first.
 */
const MAX_CACHED_SITES = 10_000;
type RuleCache = Map<
	string,
	{ stored: readonly (readonly unknown[])[]; rules: TrafficRule[] }
>;

/** The fields of each stored item, in a fixed order, for the comparison. */
function storedFields(value: readonly unknown[]): (readonly unknown[])[] {
	return value.map((item) =>
		item !== null && typeof item === "object"
			? RULE_FIELDS.map((key) => (item as Record<string, unknown>)[key])
			: [item],
	);
}

function sameStored(
	a: readonly (readonly unknown[])[],
	b: readonly (readonly unknown[])[],
): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const x = a[i] as readonly unknown[];
		const y = b[i] as readonly unknown[];
		if (x.length !== y.length) return false;
		for (let j = 0; j < x.length; j++) if (x[j] !== y[j]) return false;
	}
	return true;
}

/** How many times stored rules went through the schema, for a test. */
export const ruleReadStats = { parses: 0 };

export function readTrafficRules(
	siteId: string,
	value: unknown,
	readRules: RuleCache = new Map(),
): TrafficRule[] {
	if (!Array.isArray(value) || value.length === 0) return [];
	const stored = storedFields(value);
	const cached = readRules.get(siteId);
	if (cached !== undefined && sameStored(cached.stored, stored)) {
		return cached.rules;
	}
	ruleReadStats.parses++;
	const rules: TrafficRule[] = [];
	for (const item of value) {
		const parsed = trafficRuleSchema.safeParse(item);
		if (parsed.success) rules.push(parsed.data);
	}
	readRules.delete(siteId);
	if (readRules.size >= MAX_CACHED_SITES) {
		const oldest = readRules.keys().next().value;
		if (oldest !== undefined) readRules.delete(oldest);
	}
	readRules.set(siteId, { stored, rules });
	return rules;
}

function toSite(row: SiteRow, ruleCache: RuleCache): Site {
	return {
		id: row.id,
		slug: row.slug,
		name: row.name,
		hostnames: row.hostnames,
		siteKey: row.site_key,
		identityGeneration: storedGeneration(row.settings, row.analytics_mode),
		timeZone: row.time_zone,
		baseCurrency: row.base_currency,
		settings: {
			...readSettings(row.settings, row.id, row.analytics_mode, ruleCache),
			analytics_mode: row.analytics_mode,
		},
		archivedAt: row.archived_at,
		isDemo: row.is_demo,
		lastTestEventAt: row.last_test_event_at,
		pinnedAt: row.pinned_at,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

export class PgSiteStore implements SiteStore, SeedSiteStore {
	protected readonly db: Kysely<SiteDatabase>;
	// UUIDs can repeat in other workspace databases and generations.
	private readonly ruleCache: RuleCache = new Map();

	/**
	 * `makeKey` is for a test that needs a key to collide. The server never
	 * passes one.
	 */
	constructor(
		pool: pg.Pool,
		private readonly makeKey: () => string = generateSiteKey,
	) {
		// The pool belongs to the caller. Kysely is not destroyed here.
		this.db = new Kysely<SiteDatabase>({
			dialect: new PostgresDialect({ pool }),
		});
	}

	private selectSites(db: Kysely<SiteDatabase>) {
		return db
			.selectFrom("sites")
			.select([
				"sites.id",
				"sites.slug",
				"sites.name",
				"sites.site_key",
				"sites.time_zone",
				"sites.base_currency",
				"sites.analytics_mode",
				"sites.settings",
				"sites.archived_at",
				"sites.is_demo",
				"sites.last_test_event_at",
				"sites.pinned_at",
				"sites.created_at",
				"sites.updated_at",
			])
			.select(
				sql<
					string[]
				>`array(select h.hostname from site_hostnames h where h.site_id = sites.id order by h.position)`.as(
					"hostnames",
				),
			);
	}

	/**
	 * The database cuts days in the site's zone, so a name it does not list is
	 * never stored, whatever the runtime accepts. One bound parameter.
	 */
	private async requireTimeZone(
		trx: Transaction<SiteDatabase>,
		name: string,
	): Promise<void> {
		const found = await sql<{
			ok: boolean;
		}>`select exists (select 1 from pg_timezone_names where name = ${name}) as ok`.execute(
			trx,
		);
		if (found.rows[0]?.ok !== true) throw new SiteTimeZoneError();
	}

	create(input: NewSite): Promise<Site> {
		return this.insertSite(input);
	}

	/** Without the owning policy a write must discard reserved metadata. */
	protected keepReserved(_key: string, _patch: SitePatch): boolean {
		return false;
	}

	protected async insertSite(
		input: NewSite,
		metadata?: Record<`cloud_${string}`, unknown>,
	): Promise<Site> {
		const analytics_mode =
			input.settings.analytics_mode ?? DEFAULT_ANALYTICS_MODE;
		if (
			input.settings.search_console &&
			!input.hostnames.includes(
				searchPropertyHost(input.settings.search_console.property) ?? "",
			)
		)
			throw new SiteConflictError("settings.search_console");
		checkMode(analytics_mode, input.settings);
		// Supply a default only on creation. A missing stored key means
		// the upgraded site is still awaiting a decision.
		const retention_months =
			input.settings.retention_months === undefined
				? DEFAULT_RETENTION_MONTHS
				: retentionMonthsSchema.parse(input.settings.retention_months);
		for (let attempt = 1; ; attempt++) {
			try {
				return await this.db.transaction().execute(async (trx) => {
					await this.requireTimeZone(trx, input.timeZone);
					const inserted = await trx
						.insertInto("sites")
						.values({
							slug: input.slug,
							name: input.name,
							site_key: this.makeKey(),
							analytics_mode,
							time_zone: input.timeZone,
							base_currency: input.baseCurrency,
							settings: JSON.stringify({
								...metadata,
								search_console: input.settings.search_console,
								polar: input.settings.polar,
								email: input.settings.email,
								identity_mode: input.settings.identity_mode,
								cookie_lifetime: input.settings.cookie_lifetime,
								marker_automation: input.settings.marker_automation,
								primary_funnel: input.settings.primary_funnel,
								retention_months,
								identity_generation:
									identityGeneration(null, input.settings) ?? undefined,
								excluded_paths: input.settings.excluded_paths ?? [],
								allowed_params: input.settings.allowed_params ?? [],
								// Only a value the owner chose is stored. The default is
								// read, so changing it later moves every site that has
								// not chosen.
								...(input.settings.stale_after_minutes === undefined
									? {}
									: {
											stale_after_minutes: input.settings.stale_after_minutes,
										}),
								// The lookback window of #18 the same way.
								...(input.settings.attribution_lookback_days === undefined
									? {}
									: {
											attribution_lookback_days:
												input.settings.attribution_lookback_days,
										}),
								// The settle window of #24 the same way.
								...(input.settings.attribution_settle_days === undefined
									? {}
									: {
											attribution_settle_days:
												input.settings.attribution_settle_days,
										}),
								// The limits of #66 the same way.
								...Object.fromEntries(
									EVENT_LIMIT_KEYS.flatMap((key) =>
										input.settings[key] === undefined
											? []
											: [[key, input.settings[key]]],
									),
								),
								// The caps of #180 the same way.
								...Object.fromEntries(
									NAME_CAP_KEYS.flatMap((key) =>
										input.settings[key] === undefined
											? []
											: [[key, input.settings[key]]],
									),
								),
								// The privacy choices of #82 the same way.
								...(input.settings.require_consent === undefined
									? {}
									: { require_consent: input.settings.require_consent }),
								...(input.settings.respect_gpc === undefined
									? {}
									: { respect_gpc: input.settings.respect_gpc }),
								// Strict mode of #192 the same way.
								...(input.settings.strict === undefined
									? {}
									: { strict: input.settings.strict }),
								// The traits of #178 the same way.
								...(input.settings.trait_keys === undefined
									? {}
									: { trait_keys: input.settings.trait_keys }),
								...(input.settings.traits_allow_email === undefined
									? {}
									: {
											traits_allow_email: input.settings.traits_allow_email,
										}),
								// The declared bots of #57 the same way.
								...(input.settings.bots && { bots: input.settings.bots }),
								...(input.settings.default_kinds && {
									default_kinds: input.settings.default_kinds,
								}),
								...(input.settings.bot_thresholds && {
									bot_thresholds: input.settings.bot_thresholds,
								}),
								...(input.settings.declared_bots === undefined
									? {}
									: { declared_bots: input.settings.declared_bots }),
								// The Stripe setting of #36 the same way.
								...(input.settings.stripe === undefined
									? {}
									: { stripe: input.settings.stripe }),
								// The traffic rules of #114, when any were given.
								...(input.settings.traffic_rules === undefined
									? {}
									: { traffic_rules: input.settings.traffic_rules }),
							}),
							archived_at: null,
							updated_at: sql<Date>`now()`,
						})
						.returning("id")
						.executeTakeFirstOrThrow();
					await this.writeHostnames(trx, inserted.id, input.hostnames);
					const row = await this.selectSites(trx)
						.where("sites.id", "=", inserted.id)
						.executeTakeFirstOrThrow();
					return toSite(row, this.ruleCache);
				});
			} catch (error) {
				const found = violation(error);
				if (found?.constraint === KEY_CONSTRAINT && attempt < KEY_ATTEMPTS) {
					continue;
				}
				throw this.conflictOrSame(error);
			}
		}
	}

	async createDemo(input: NewDemoSite): Promise<Site> {
		try {
			return await this.db.transaction().execute(async (trx) => {
				await trx
					.insertInto("sites")
					.values({
						id: input.id,
						slug: input.slug,
						name: input.name,
						site_key: input.siteKey,
						analytics_mode: "extended",
						time_zone: input.timeZone,
						base_currency: input.baseCurrency,
						// The demo data's consent choice is made, so the consent
						// check of doctor passes on it (#93). Its events carry no
						// mark, so it is false.
						settings: JSON.stringify({
							excluded_paths: [],
							allowed_params: [],
							require_consent: false,
							retention_months: DEFAULT_RETENTION_MONTHS,
							...(input.trafficRules
								? { traffic_rules: input.trafficRules }
								: {}),
						}),
						archived_at: null,
						is_demo: true,
						created_at: input.createdAt,
						updated_at: input.createdAt,
					})
					.execute();
				await this.writeHostnames(trx, input.id, input.hostnames);
				const row = await this.selectSites(trx)
					.where("sites.id", "=", input.id)
					.executeTakeFirstOrThrow();
				return toSite(row, this.ruleCache);
			});
		} catch (error) {
			throw this.conflictOrSame(error);
		}
	}

	async findBySlug(slug: string): Promise<Site | null> {
		const row = await this.selectSites(this.db)
			.where("sites.slug", "=", slug)
			.executeTakeFirst();
		return row === undefined ? null : toSite(row, this.ruleCache);
	}

	async recordPrivacyReview(
		id: string,
		now: Date,
		compare: Parameters<NonNullable<SiteStore["recordPrivacyReview"]>>[2],
	) {
		return this.db.transaction().execute(async (trx) => {
			const row = await this.selectSites(trx)
				.where("sites.id", "=", id)
				.forUpdate()
				.executeTakeFirst();
			if (!row || row.archived_at) return null;
			// Read after any competing settings or plan writer has committed.
			const evidence = await readPrivacyEvidence(trx, id, now);
			const facts = evidence && compare(toSite(row, this.ruleCache), evidence);
			if (!facts) return "conflict" as const;
			const { rows } = await sql<{
				reviewed_at: Date;
			}>`insert into privacy_reviews(site_id,facts)
 values(${id},${JSON.stringify(facts)}::jsonb)
 on conflict (site_id) do update set facts=excluded.facts,reviewed_at=excluded.reviewed_at
 returning reviewed_at`.execute(trx);
			if (!rows[0]) throw Error("Missing review time");
			return rows[0].reviewed_at;
		});
	}
	async get(id: string): Promise<Site | null> {
		const row = await this.selectSites(this.db)
			.where("sites.id", "=", id)
			.executeTakeFirst();
		return row === undefined ? null : toSite(row, this.ruleCache);
	}

	async findBySiteKey(siteKey: string): Promise<Site | null> {
		const row = await this.selectSites(this.db)
			.where("sites.site_key", "=", siteKey)
			.executeTakeFirst();
		return row === undefined ? null : toSite(row, this.ruleCache);
	}

	async findByHostname(hostname: string): Promise<Site | null> {
		const row = await this.selectSites(this.db)
			.where((eb) =>
				eb.exists(
					eb
						.selectFrom("site_hostnames as sh")
						.select(sql.lit(1).as("one"))
						.whereRef("sh.site_id", "=", "sites.id")
						.where("sh.hostname", "=", hostname),
				),
			)
			.executeTakeFirst();
		return row === undefined ? null : toSite(row, this.ruleCache);
	}

	async setPinned(id: string, pinned: boolean): Promise<Site | null> {
		// One statement. `coalesce` keeps the first pin time when the site is
		// pinned twice, and `updated_at` is left alone, because no setting of
		// the site changed.
		const updated = await this.db
			.updateTable("sites")
			.set({
				pinned_at: pinned ? sql<Date>`coalesce(sites.pinned_at, now())` : null,
			})
			.where("id", "=", id)
			.returning("id")
			.executeTakeFirst();
		if (updated === undefined) return null;
		return await this.get(id);
	}

	async recordTestEvents(marks: { siteId: string; at: Date }[]): Promise<void> {
		if (marks.length === 0) return;
		// One statement. `greatest` only moves the time forward, and
		// `updated_at` is left alone, because no setting changed.
		await sql`
			update sites
			set last_test_event_at = greatest(sites.last_test_event_at, m.at)
			from unnest(${marks.map((mark) => mark.siteId)}::uuid[], ${marks.map((mark) => mark.at.toISOString())}::timestamptz[]) as m(site_id, at)
			where sites.id = m.site_id`.execute(this.db);
	}

	async list(query: SiteListQuery): Promise<Site[]> {
		let select = this.selectSites(this.db);
		if (!query.includeArchived) {
			select = select.where("sites.archived_at", "is", null);
		}
		if (query.onlyId !== undefined) {
			select = select.where("sites.id", "=", query.onlyId);
		}
		if (query.search !== undefined && query.search !== "") {
			// A bound parameter, with the pattern characters made plain text.
			const pattern = `%${escapeLike(query.search)}%`;
			select = select.where((eb) =>
				eb.or([
					eb(sql`sites.name`, "ilike", pattern),
					eb(sql`sites.slug`, "ilike", pattern),
					eb.exists(
						eb
							.selectFrom("site_hostnames as sh")
							.select(sql.lit(1).as("one"))
							.whereRef("sh.site_id", "=", "sites.id")
							.where("sh.hostname", "ilike", pattern),
					),
				]),
			);
		}
		const direction = query.direction === "desc" ? "desc" : "asc";
		const rows = await select
			.orderBy(SORT_SQL[query.sort], direction)
			.orderBy("sites.id")
			.limit(query.limit)
			.execute();
		return rows.map((row) => toSite(row, this.ruleCache));
	}

	async update(id: string, patch: SitePatch): Promise<Site | null> {
		try {
			return await this.db.transaction().execute(async (trx) => {
				// One update of a site at a time, and none of another site's row.
				const locked = await trx
					.selectFrom("sites")
					.select(["id", "analytics_mode", "settings"])
					.where("id", "=", id)
					.forUpdate()
					.executeTakeFirst();
				if (locked === undefined) return null;
				checkMode(locked.analytics_mode, patch.settings ?? {});
				if (Object.keys(patch.settings ?? {}).some(reserved))
					throw Error("Invalid settings.");
				const remove = Object.keys(locked.settings).filter(
					(key) => reserved(key) && !this.keepReserved(key, patch),
				);
				// Never duplicate the column in the settings JSON.
				const { analytics_mode: _mode, ...mutable } = patch.settings ?? {};
				if (mutable.retention_months !== undefined)
					retentionMonthsSchema.parse(mutable.retention_months);
				const previous = {
					generation: storedGeneration(locked.settings, locked.analytics_mode),
					settings: readSettings(
						locked.settings,
						id,
						locked.analytics_mode,
						this.ruleCache,
					),
				};
				// A settings write cannot replace or revoke a grant. Hold the site
				// lock shared with connect and require explicit, revision-bound disconnects.
				if (mutable.polar !== undefined) {
					if (samePolarSettings(mutable.polar, previous.settings.polar)) {
						delete mutable.polar;
					} else if (
						(
							await sql`select 1 from polar_connections where site_id=${id}::uuid limit 1`.execute(
								trx,
							)
						).rows.length
					) {
						throw new SiteConflictError("settings.polar");
					}
				}
				if (
					mutable.search_console !== undefined ||
					patch.hostnames !== undefined
				) {
					const intent =
						mutable.search_console === undefined
							? previous.settings.search_console
							: mutable.search_console;
					if (intent) {
						const hosts =
							patch.hostnames ??
							(
								await trx
									.selectFrom("site_hostnames")
									.select("hostname")
									.where("site_id", "=", id)
									.execute()
							).map((h) => h.hostname);
						if (!hosts.includes(searchPropertyHost(intent.property) ?? ""))
							throw new SiteConflictError("settings.search_console");
					}
					if (
						previous.settings.search_console &&
						(intent?.property !== previous.settings.search_console.property ||
							patch.hostnames !== undefined)
					) {
						const held = (
							await sql<{
								hostnames: string[];
							}>`select hostnames from search_console_connections where site_id=${id}`.execute(
								trx,
							)
						).rows[0];
						if (
							held &&
							(intent?.property !== previous.settings.search_console.property ||
								!patch.hostnames ||
								JSON.stringify([...patch.hostnames].sort()) !==
									JSON.stringify(held.hostnames))
						)
							throw new SiteConflictError("settings.search_console");
					}
				}
				const generation = identityGeneration(previous, mutable);
				const write =
					generation === (locked.settings.identity_generation ?? null)
						? mutable
						: { ...mutable, identity_generation: generation };
				if (patch.timeZone !== undefined) {
					await this.requireTimeZone(trx, patch.timeZone);
				}
				await trx
					.updateTable("sites")
					.set({
						...(patch.slug === undefined ? {} : { slug: patch.slug }),
						...(patch.name === undefined ? {} : { name: patch.name }),
						...(patch.timeZone === undefined
							? {}
							: { time_zone: patch.timeZone }),
						...(patch.baseCurrency === undefined
							? {}
							: { base_currency: patch.baseCurrency }),
						...(patch.settings === undefined && !remove.length
							? {}
							: {
									// Only the keys given are replaced.
									settings: remove.length
										? sql<string>`(sites.settings - ${remove}::text[]) || ${JSON.stringify(write)}::jsonb`
										: sql<string>`sites.settings || ${JSON.stringify(write)}::jsonb`,
								}),
						...(patch.archived === undefined
							? {}
							: {
									archived_at: patch.archived
										? sql<Date>`coalesce(sites.archived_at, now())`
										: null,
								}),
						updated_at: sql<Date>`now()`,
					})
					.where("id", "=", id)
					.execute();
				if (patch.hostnames !== undefined) {
					await trx
						.deleteFrom("site_hostnames")
						.where("site_id", "=", id)
						.execute();
					await this.writeHostnames(trx, id, patch.hostnames);
				}
				const row = await this.selectSites(trx)
					.where("sites.id", "=", id)
					.executeTakeFirstOrThrow();
				return toSite(row, this.ruleCache);
			});
		} catch (error) {
			throw this.conflictOrSame(error);
		}
	}

	/**
	 * Inserts in sorted order so that two requests that share host names
	 * always meet at the same one first and never wait on each other in a
	 * circle. The position keeps the order the owner gave.
	 */
	private async writeHostnames(
		trx: Kysely<SiteDatabase>,
		siteId: string,
		hostnames: string[],
	): Promise<void> {
		const rows = hostnames
			.map((hostname, position) => ({
				hostname,
				site_id: siteId,
				position,
			}))
			.sort((a, b) => (a.hostname < b.hostname ? -1 : 1));
		for (const row of rows) {
			await trx.insertInto("site_hostnames").values(row).execute();
		}
	}

	/** A duplicate slug or hostname becomes a SiteConflictError. Anything else is returned as it is. */
	private conflictOrSame(error: unknown): unknown {
		const found = violation(error);
		if (found?.constraint === SLUG_CONSTRAINT) {
			return new SiteConflictError("slug");
		}
		if (found?.constraint === HOSTNAME_CONSTRAINT) {
			return new SiteConflictError("hostnames");
		}
		return error;
	}
}
