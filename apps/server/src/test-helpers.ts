import { randomBytes, randomUUID } from "node:crypto";
import {
	createServer,
	type IncomingHttpHeaders,
	type IncomingMessage,
	request,
	type Server,
	type ServerResponse,
} from "node:http";
import { type AddressInfo, connect } from "node:net";
import {
	type AnalyticsMode,
	DEFAULT_ANALYTICS_MODE,
	DEFAULT_ATTRIBUTION_LOOKBACK_DAYS,
	DEFAULT_ATTRIBUTION_SETTLE_DAYS,
	DEFAULT_COOKIE_LIFETIME,
	DEFAULT_IDENTITY_MODE,
	DEFAULT_RETENTION_MONTHS,
	DEFAULT_STRIPE_SETTINGS,
	IDENTIFY_PREVIOUS_SECRET_MS,
	normalizeTrackingPlan,
	type TrackingPlan,
} from "@folkstats/core";
import type { AppOptions, createApp } from "./app.js";
import { hashApiKey, newApiKey, type Scope } from "./auth/keys.js";
import { hashPassword } from "./auth/password.js";
import type { Sealed } from "./auth/secret-box.js";
import { hashToken, newToken, SESSION_COOKIE } from "./auth/tokens.js";
import type { EventSink } from "./event-buffer.js";
import { DEFAULT_STALE_AFTER_MINUTES } from "./freshness.js";
import { readEventLimits } from "./ingest-limits.js";
import { createHttpServer } from "./listener.js";
import { createLogger, type Logger } from "./log.js";
import { readNameCaps } from "./name-register.js";
import {
	HOLD_REASONS,
	holdReason,
	type ScaledType,
	scaleKey,
	scaleRefunds,
} from "./refund-scale.js";
import { generateSiteKey } from "./sites/site-key.js";
import type { DropRow, DropStore } from "./store/drop-store.js";
import {
	type EventStore,
	IDEMPOTENCY_KEY_TTL_MS,
	type NewEvent,
	type SessionRecord,
	type TraitWrite,
} from "./store/event-store.js";
import {
	type ApiKey,
	KeyCreatorRevokedError,
	KeyIdTakenError,
	type KeyStore,
	type StoredApiKey,
	type StoredIdentifySecret,
} from "./store/key-store.js";
import type { Owner, OwnerSession, OwnerStore } from "./store/owner-store.js";
import {
	decideRepeat,
	type HeldCount,
	type NewRevenueEvent,
	type PaymentKey,
	type RevenueRow,
	type RevenueStore,
	type RevenueWrite,
} from "./store/revenue-store.js";
import {
	checkMode,
	identityGeneration,
	type Site,
	SiteConflictError,
	type SiteStore,
} from "./store/site-store.js";
import type {
	StripeLinkStore,
	SubscriptionCheckout,
} from "./store/stripe-link-store.js";
import {
	type StoredStripeSecret,
	type StripeSecretStore,
	VERIFIED_WRITE_EVERY_MS,
} from "./store/stripe-secret-store.js";
import type {
	PlanRules,
	TrackingPlanStore,
} from "./store/tracking-plan-store.js";
import { createVisitorResolver } from "./visitors.js";

/** The script text a test app serves. The real one is built by packages/web. */
export const TEST_SCRIPT = "/* test script */\n";

/**
 * A browser's user agent, for a test that sends an event as a person. An
 * event with no user agent, or one that names a declared bot, is never stored
 * as an event (#57), so a test about anything else sends this.
 */
export const BROWSER_USER_AGENT =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

/** No event of either kind. */
const NO_EVENTS = { browser: null, server: null, request: null } as const;

/** An EventStore in memory. It keeps what it is given, and can be made to fail. */
export function fakeStore(options: { failWith?: Error } = {}): EventStore & {
	events: NewEvent[];
	sessions: Map<string, SessionRecord>;
	salts: Map<string, Buffer>;
	/** The user each linked session is linked to (#79), by session id. */
	links: Map<string, string>;
	/** Calls that read a session or a salt, so a test can count round trips. */
	reads: {
		findOpenSession: number;
		findSalt: number;
		getOrCreateSalt: number;
		deleteSaltsBefore: number;
	};
	/** Every write of traits (#178), in order. The rules of the rows are tested on Postgres. */
	traitWrites: TraitWrite[];
} {
	const events: NewEvent[] = [];
	const sessions = new Map<string, SessionRecord>();
	const salts = new Map<string, Buffer>();
	const links = new Map<string, string>();
	const reads = {
		findOpenSession: 0,
		findSalt: 0,
		getOrCreateSalt: 0,
		deleteSaltsBefore: 0,
	};
	const traitWrites: TraitWrite[] = [];
	/** The idempotency keys of server events, by site and key, with when each was stored. */
	const serverKeys = new Map<string, Date>();
	const notBuilt = () => Promise.reject(new Error("not built"));
	return {
		events,
		sessions,
		salts,
		links,
		reads,
		traitWrites,
		writeTraits: async (input) => {
			if (options.failWith) throw options.failWith;
			traitWrites.push(input);
			return { notAllowed: 0, email: 0 };
		},
		pruneTraits: async () => {
			throw new Error("Missing trait store.");
		},
		insertBatch: async (batch) => {
			if (options.failWith) throw options.failWith;
			for (const event of batch) {
				// A matched report of the server writes no row (#89).
				if (event.latestOnly === true) continue;
				// As the database's store does (#89): the script's page view takes
				// the place of the request row of its session at the same time.
				const replaced =
					event.replacesRequest === true
						? events.findIndex(
								(row) =>
									row.origin === "request" &&
									row.siteId === event.siteId &&
									row.sessionId === event.sessionId &&
									row.receivedAt.getTime() === event.receivedAt.getTime() &&
									row.path === event.path,
							)
						: -1;
				const { replacesRequest: _replaces, ...row } = event;
				if (replaced !== -1)
					events[replaced] = {
						...events[replaced],
						origin: "browser",
					} as NewEvent;
				else events.push(event.replacesRequest === true ? row : event);
			}
			for (const event of batch) {
				if (event.session) sessions.set(event.session.id, event.session);
			}
			return { inserted: batch.length };
		},
		insertServerEvents: async (batch, now, judge) => {
			if (options.failWith) throw options.failWith;
			let inserted = 0;
			let refused = 0;
			const written: number[] = [];
			for (const [place, event] of batch.entries()) {
				const key = `${event.siteId}\n${event.idempotencyKey}`;
				const stored = serverKeys.get(key);
				if (
					stored !== undefined &&
					now.getTime() - stored.getTime() < IDEMPOTENCY_KEY_TTL_MS
				) {
					continue;
				}
				// Judged as the database's store judges it (#196). A refused event
				// keeps no key.
				const judged = judge === undefined ? event : judge(event);
				if (judged === null) {
					refused++;
					continue;
				}
				serverKeys.set(key, now);
				const { idempotencyKey: _key, ...rest } = judged;
				events.push({
					...rest,
					origin: "server",
					visitorId: null,
					sessionId: null,
					session: null,
				});
				inserted++;
				written.push(place);
			}
			return {
				inserted,
				duplicates: batch.length - inserted - refused,
				refused,
				written,
			};
		},
		// The register of #180 is what the stored events carry, as the
		// database's is. It never fails, so `failWith` fails the writes only.
		readRegister: async (siteId) => {
			const names = new Set<string>();
			const keys = new Set<string>();
			for (const event of events) {
				if (event.siteId !== siteId) continue;
				if (event.name !== null) names.add(event.name);
				for (const key of Object.keys(event.properties)) keys.add(key);
			}
			return { names: [...names], keys: [...keys] };
		},
		deleteServerEventKeysBefore: async (before) => {
			let n = 0;
			for (const [key, at] of [...serverKeys]) {
				if (at < before) {
					serverKeys.delete(key);
					n++;
				}
			}
			return n;
		},
		getOrCreateSalt: async (day, fresh) => {
			reads.getOrCreateSalt++;
			if (!salts.has(day)) salts.set(day, fresh);
			return salts.get(day) as Buffer;
		},
		findSalt: async (day) => {
			reads.findSalt++;
			return salts.get(day) ?? null;
		},
		deleteSaltsBefore: async (day) => {
			reads.deleteSaltsBefore++;
			let n = 0;
			for (const key of [...salts.keys()]) {
				if (key < day) {
					salts.delete(key);
					n++;
				}
			}
			return n;
		},
		traffic: notBuilt,
		readOverride: notBuilt,
		writeOverride: notBuilt,
		isScoredBot: async () => false,
		findOpenSession: async (siteId, visitorIds, notBefore) => {
			reads.findOpenSession++;
			const open = [...sessions.values()]
				.filter(
					(session) =>
						session.siteId === siteId &&
						visitorIds.some((id) => id.equals(session.visitorId)) &&
						session.lastActivityAt >= notBefore,
				)
				.sort(
					(a, b) => b.lastActivityAt.getTime() - a.lastActivityAt.getTime(),
				);
			const found = open[0];
			return found === undefined
				? null
				: { ...found, linked: links.has(found.id) };
		},
		// The query routes' forms answer with nothing. Tests that need numbers
		// replace these, or run on a database.
		timeSeries: async () => ({
			from: new Date(0),
			to: new Date(0),
			points: [],
			lastEventAt: null,
			lastEventAtByKind: NO_EVENTS,
		}),
		timeSeriesMany: async (queries) =>
			queries.map(() => ({
				from: new Date(0),
				to: new Date(0),
				points: [],
				lastEventAt: null,
				lastEventAtByKind: NO_EVENTS,
			})),
		breakdown: async () => ({
			from: new Date(0),
			to: new Date(0),
			rows: [],
			hasMore: false,
			lastEventAt: null,
			lastEventAtByKind: NO_EVENTS,
		}),
		// The revenue reports (#65) answer no money here. Their figures are
		// tested on Postgres, against the hand-worked fixture.
		revenueTotals: async () => ({
			paymentWarnings: [],
			from: new Date(0),
			to: new Date(0),
			visitors: 0,
			figures: { purchases: 0, newCustomers: 0, money: [] },
			lastEventAt: null,
			lastEventAtByKind: NO_EVENTS,
		}),
		revenueSeries: async () => ({
			paymentWarnings: [],
			from: new Date(0),
			to: new Date(0),
			points: [],
			lastEventAt: null,
			lastEventAtByKind: NO_EVENTS,
		}),
		revenueBreakdown: async () => ({
			paymentWarnings: [],
			from: new Date(0),
			to: new Date(0),
			rows: [],
			unexplained: [],
			hasMore: false,
			lastEventAt: null,
			lastEventAtByKind: NO_EVENTS,
		}),
		reconciliationRows: async () => [],
		listRevenueRows: async () => ({
			from: new Date(0),
			to: new Date(0),
			rows: [],
			hasMore: false,
			lastEventAt: null,
			lastEventAtByKind: NO_EVENTS,
		}),
		siteActivity: async (query) => ({
			since: new Date(query.now.getTime() - 86_400_000),
			until: query.now,
			previousSince: new Date(query.now.getTime() - 2 * 86_400_000),
			activities: [],
		}),
		// Every origin but `server`, as on Postgres (#114), and the browser's
		// own beside it (#273).
		countJudgedEvents: async (query) => {
			const rows = events.filter(
				(event) =>
					event.siteId === query.siteId &&
					event.receivedAt >= query.from &&
					event.receivedAt < query.to,
			);
			const origins = rows
				.map((event) => (event as { origin?: string }).origin ?? "browser")
				.filter((origin) => origin !== "server");
			return {
				judged: origins.length,
				declared: rows.filter((r) => r.declaredBot !== undefined).length,
				browser: origins.filter((origin) => origin === "browser").length,
			};
		},
		listActors: async () => ({
			from: new Date(0),
			to: new Date(0),
			rows: [],
			hasMore: false,
			lastEventAt: null,
			lastEventAtByKind: NO_EVENTS,
		}),
		purchaseTime: async () => ({
			from: new Date(0),
			to: new Date(0),
			buyers: 0,
			eligible: 0,
			without_session: 0,
			unlinked_payments: 0,
			median_seconds: null,
			buckets: {
				under_hour: 0,
				hour_to_day: 0,
				day_to_week: 0,
				week_or_more: 0,
			},
		}),
		buyerPaths: async () => ({
			from: new Date(0),
			to: new Date(0),
			buyers: 0,
			withoutPages: 0,
			rows: [],
			hasMore: false,
		}),
		journey: async () => ({
			shared: false,
			traits: [],
			items: [],
			next: null,
			lastEventAt: null,
			lastEventAtByKind: NO_EVENTS,
		}),
		liveVisitors: async () => ({
			visitors: 0,
			lastEventAt: null,
			lastEventAtByKind: NO_EVENTS,
		}),
		hostnameActivity: async (query) =>
			query.hostnames.map((hostname) => ({
				hostname,
				lastBrowserEventAt: null,
			})),
		sessionInvariants: async () => ({
			sessions: 0,
			eventVisitorMismatch: 0,
			eventOutsideSession: 0,
			eventWithoutSession: 0,
			sessionWithoutEvents: 0,
		}),
		checkPartitions: async () => ({
			missingMonths: [],
			defaultPartitionRows: 0,
		}),
		// The links of #79 are tested on Postgres, where the rules hold in one
		// transaction. A test that needs a linked session sets `links`.
		linkSession: notBuilt,
		eventActors: notBuilt,
		markerComparison: async () => "not_found",
		funnel: async ({ funnel }) => ({
			from: new Date(0),
			to: new Date(0),
			rows: [],
			hasMore: false,
			actors: funnel.steps.map(() => 0),
			medians: funnel.steps.slice(1).map(() => null),
			lastEventAtByKind: NO_EVENTS,
		}),
		delete: notBuilt,
	};
}

/**
 * A SiteStore in memory, for tests that need sites without a database. It
 * refuses a repeated slug or hostname the way the database does. Searching
 * and sorting are not built here. The request-level tests for those run on
 * Postgres.
 */
export function fakeSiteStore(
	defaultMode: AnalyticsMode = DEFAULT_ANALYTICS_MODE,
): SiteStore & { sites: Site[] } {
	const sites: Site[] = [];
	const clash = (
		slug: string | undefined,
		hostnames: string[] | undefined,
		except?: string,
	) => {
		for (const site of sites) {
			if (site.id === except) continue;
			if (slug !== undefined && site.slug === slug) return "slug" as const;
			if (hostnames?.some((h) => site.hostnames.includes(h))) {
				return "hostnames" as const;
			}
		}
		return null;
	};
	return {
		sites,
		create: async (input) => {
			const analytics_mode = input.settings.analytics_mode ?? defaultMode;
			checkMode(analytics_mode, input.settings);
			const field = clash(input.slug, input.hostnames);
			if (field !== null) throw new SiteConflictError(field);
			const now = new Date();
			const site: Site = {
				identityGeneration: identityGeneration(null, input.settings),
				id: randomUUID(),
				slug: input.slug,
				name: input.name,
				hostnames: input.hostnames,
				siteKey: generateSiteKey(),
				timeZone: input.timeZone,
				baseCurrency: input.baseCurrency,
				settings: {
					identity_mode: input.settings.identity_mode ?? DEFAULT_IDENTITY_MODE,
					cookie_lifetime:
						input.settings.cookie_lifetime ?? DEFAULT_COOKIE_LIFETIME,
					excluded_paths: input.settings.excluded_paths ?? [],
					allowed_params: input.settings.allowed_params ?? [],
					retention_months:
						input.settings.retention_months ?? DEFAULT_RETENTION_MONTHS,
					stale_after_minutes:
						input.settings.stale_after_minutes ?? DEFAULT_STALE_AFTER_MINUTES,
					attribution_lookback_days:
						input.settings.attribution_lookback_days ??
						DEFAULT_ATTRIBUTION_LOOKBACK_DAYS,
					attribution_settle_days:
						input.settings.attribution_settle_days ??
						DEFAULT_ATTRIBUTION_SETTLE_DAYS,
					...readEventLimits(input.settings),
					...readNameCaps(input.settings),
					analytics_mode,
					require_consent: input.settings.require_consent ?? null,
					respect_gpc: input.settings.respect_gpc ?? true,
					marker_automation: input.settings.marker_automation ?? false,
					...(input.settings.primary_funnel !== undefined && {
						primary_funnel: input.settings.primary_funnel,
					}),
					strict: input.settings.strict ?? false,
					trait_keys: input.settings.trait_keys ?? [],
					traits_allow_email: input.settings.traits_allow_email ?? false,
					bots: input.settings.bots ?? "keep",
					bot_thresholds: input.settings.bot_thresholds ?? {},
					default_kinds: input.settings.default_kinds ?? ["person"],
					declared_bots: input.settings.declared_bots ?? "count",
					...(input.settings.email === undefined
						? {}
						: { email: input.settings.email }),
					...(input.settings.polar === undefined
						? {}
						: { polar: input.settings.polar }),
					stripe: input.settings.stripe ?? { ...DEFAULT_STRIPE_SETTINGS },
					traffic_rules: input.settings.traffic_rules ?? [],
				},
				archivedAt: null,
				isDemo: false,
				lastTestEventAt: null,
				pinnedAt: null,
				createdAt: now,
				updatedAt: now,
			};
			sites.push(site);
			return site;
		},
		list: async (query) =>
			sites.filter(
				(site) =>
					(query.onlyId === undefined || site.id === query.onlyId) &&
					(query.includeArchived || site.archivedAt === null) &&
					(query.search === undefined ||
						query.search === "" ||
						[site.name, site.slug, ...site.hostnames].some((text) =>
							text.toLowerCase().includes((query.search ?? "").toLowerCase()),
						)),
			),
		setPinned: async (id, pinned) => {
			const site = sites.find((entry) => entry.id === id);
			if (site === undefined) return null;
			site.pinnedAt = pinned ? (site.pinnedAt ?? new Date()) : null;
			return site;
		},
		findBySiteKey: async (key) =>
			sites.find((site) => site.siteKey === key) ?? null,
		findByHostname: async (hostname) =>
			sites.find((site) => site.hostnames.includes(hostname)) ?? null,
		get: async (id) => sites.find((site) => site.id === id) ?? null,
		recordTestEvents: async (marks) => {
			for (const mark of marks) {
				const site = sites.find((entry) => entry.id === mark.siteId);
				if (
					site !== undefined &&
					(site.lastTestEventAt === null || mark.at > site.lastTestEventAt)
				) {
					site.lastTestEventAt = mark.at;
				}
			}
		},
		update: async (id, patch) => {
			const site = sites.find((entry) => entry.id === id);
			if (site === undefined) return null;
			checkMode(site.settings.analytics_mode, patch.settings ?? {});
			const field = clash(patch.slug, patch.hostnames, id);
			if (field !== null) throw new SiteConflictError(field);
			Object.assign(site, {
				identityGeneration: identityGeneration(
					{ generation: site.identityGeneration, settings: site.settings },
					patch.settings ?? {},
				),
				...(patch.slug === undefined ? {} : { slug: patch.slug }),
				...(patch.name === undefined ? {} : { name: patch.name }),
				...(patch.hostnames === undefined
					? {}
					: { hostnames: patch.hostnames }),
				...(patch.settings === undefined
					? {}
					: { settings: { ...site.settings, ...patch.settings } }),
				...(patch.archived === undefined
					? {}
					: { archivedAt: patch.archived ? new Date() : null }),
				updatedAt: new Date(),
			});
			return site;
		},
	};
}

/**
 * A TrackingPlanStore in memory (#192), on a site store in memory, whose
 * `strict` setting it reads as the database does. It counts its reads of the
 * rules, so a test can see when ingest's plans were reloaded.
 */
export function fakeTrackingPlanStore(
	sites: SiteStore & { sites: Site[] },
): TrackingPlanStore & {
	plans: Map<string, TrackingPlan>;
	ruleReads: (string | undefined)[];
} {
	const plans = new Map<string, TrackingPlan>();
	const hasDeclarations = (plan: TrackingPlan) =>
		Object.keys(plan.events).length > 0 ||
		Object.keys(plan.page_properties).length > 0;
	const ruleReads: (string | undefined)[] = [];
	const rulesOf = (plan: TrackingPlan | undefined): PlanRules => ({
		pageProperties: new Map(
			Object.entries(plan?.page_properties ?? {}).map(([key, property]) => [
				key,
				property.type,
			]),
		),
		events: new Map(
			Object.entries(plan?.events ?? {}).map(([name, event]) => [
				name,
				new Map(
					Object.entries(event.properties).map(([key, property]) => [
						key,
						property.type,
					]),
				),
			]),
		),
	});
	return {
		plans,
		ruleReads,
		get: async (siteId) =>
			normalizeTrackingPlan(plans.get(siteId) ?? { events: {} }),
		replace: async (siteId, plan, onlyIfEmpty) => {
			if (!sites.sites.some((site) => site.id === siteId)) return false;
			const current = plans.get(siteId);
			if (onlyIfEmpty && current && hasDeclarations(current)) return "conflict";
			plans.set(siteId, normalizeTrackingPlan(plan));
			return true;
		},
		declaredNames: async (siteId) =>
			new Map(
				[...plans]
					.filter(([id]) => siteId === undefined || id === siteId)
					.filter(([, plan]) => hasDeclarations(plan))
					.map(([id, plan]) => [
						id,
						{
							names: new Set(Object.keys(plan.events)),
							keys: new Set([
								...Object.keys(plan.page_properties),
								...Object.values(plan.events).flatMap((event) =>
									Object.keys(event.properties),
								),
							]),
						},
					]),
			),
		strictRules: async (siteId) => {
			ruleReads.push(siteId);
			return new Map(
				sites.sites
					.filter(
						(site) =>
							site.settings.strict &&
							(siteId === undefined || site.id === siteId),
					)
					.map((site) => [site.id, rulesOf(plans.get(site.id))]),
			);
		},
	};
}

/**
 * A DropStore in memory (#66). It adds counts as the database does, skips
 * none, and lists them by day and then by reason.
 */
export function fakeDropStore(): DropStore & { rows: DropRow[] } {
	const rows: DropRow[] = [];
	return {
		rows,
		addDrops: async (added) => {
			for (const row of added) {
				const held = rows.find(
					(entry) =>
						entry.siteId === row.siteId &&
						entry.day === row.day &&
						entry.reason === row.reason,
				);
				if (held === undefined) rows.push({ ...row });
				else held.count += row.count;
			}
		},
		listDrops: async (query) =>
			rows
				.filter(
					(row) =>
						row.siteId === query.siteId &&
						row.day >= query.from &&
						row.day <= query.to,
				)
				.sort(
					(a, b) =>
						a.day.localeCompare(b.day) || a.reason.localeCompare(b.reason),
				)
				.map(({ day, reason, count }) => ({ day, reason, count })),
	};
}

/**
 * A RevenueStore in memory (#14). Unique on the site, provider, livemode,
 * money object and movement as the table is, decides a repeat with the same
 * `decideRepeat` as the database store, and works out whether a
 * refund's payment is known when it is read, as the database store does.
 * It resolves nothing: every row it stores is unattributed with no basis.
 */
export function fakeRevenueStore(): RevenueStore & {
	rows: RevenueRow[];
	held: NewRevenueEvent[];
} {
	const rows: RevenueRow[] = [];
	/** Scaled refunds that wait for their payment's figures (#265). */
	const held: NewRevenueEvent[] = [];
	const movement = (type: string) => (type === "renewal" ? "payment" : type);
	const sameKey = (a: NewRevenueEvent, b: NewRevenueEvent) =>
		a.siteId === b.siteId &&
		a.provider === b.provider &&
		a.livemode === b.livemode &&
		a.providerObjectId === b.providerObjectId &&
		movement(a.type) === movement(b.type);
	const paymentOf = (row: NewRevenueEvent): RevenueRow | undefined =>
		row.paymentObjectId === null
			? undefined
			: rows.find(
					(other) =>
						other.siteId === row.siteId &&
						other.provider === row.provider &&
						other.livemode === row.livemode &&
						movement(other.type) === "payment" &&
						other.providerObjectId === row.paymentObjectId,
				);
	const known = (row: NewRevenueEvent): boolean | null =>
		row.paymentObjectId === null ? null : paymentOf(row) !== undefined;
	const links = new Map<string, Set<string>>();
	const original = new Map<RevenueRow, NewRevenueEvent>();
	const keyOf = (key: PaymentKey) =>
		JSON.stringify([
			key.siteId,
			key.provider,
			key.livemode,
			key.paymentObjectId,
		]);
	const paymentTarget = (key: PaymentKey) => {
		const targets = links.get(keyOf(key));
		if (
			!targets ||
			rows.some(
				(row) =>
					row.siteId === key.siteId &&
					row.provider === key.provider &&
					row.livemode === key.livemode &&
					movement(row.type) === "payment" &&
					row.providerObjectId === key.paymentObjectId,
			)
		)
			return key.paymentObjectId;
		return targets.size === 1 ? ([...targets][0] ?? null) : null;
	};
	const targetOf = (event: NewRevenueEvent) =>
		event.paymentObjectId === null
			? null
			: paymentTarget({ ...event, paymentObjectId: event.paymentObjectId });
	const reasonOf = (event: NewRevenueEvent) => {
		const target = targetOf(event);
		return target === null
			? "several_payments"
			: holdReason(paymentOf({ ...event, paymentObjectId: target }) ?? null, {
					amountWithTaxMinor: event.amountWithTaxMinor ?? 0,
					currency: event.currency,
				});
	};
	/** Works out the scaled refunds of a payment again, as the database store does. */
	const rescale = (payment: RevenueRow) => {
		if (payment.amountWithTaxMinor === null) return;
		const refunds = rows.filter(
			(row) =>
				row.amountScaled &&
				row.siteId === payment.siteId &&
				row.provider === payment.provider &&
				row.livemode === payment.livemode &&
				row.paymentObjectId === payment.providerObjectId,
		);
		const scaled = scaleRefunds(
			{
				amountMinor: payment.amountMinor,
				amountWithTaxMinor: payment.amountWithTaxMinor,
			},
			refunds.map((row) => ({
				providerObjectId: row.providerObjectId,
				type: row.type as ScaledType,
				occurredAt: row.occurredAt,
				amountWithTaxMinor: row.amountWithTaxMinor ?? 0,
			})),
		);
		for (const row of refunds) {
			const amount = scaled.get(
				scaleKey({
					providerObjectId: row.providerObjectId,
					type: row.type as ScaledType,
				}),
			);
			if (amount === undefined) continue;
			row.amountMinor = amount.amountMinor;
			row.amountEstimated = amount.estimated;
		}
	};
	// Attribution needs the sessions, so money here is never resolved. The
	// database store and its tests own the rules (#18).
	const unattributed = () => ({
		state: "unattributed" as const,
		basis: null,
		firstTouch: null,
		lastTouch: null,
	});
	const insert = (event: NewRevenueEvent): RevenueRow => {
		const input = event;
		if (event.scaled) event = { ...event, paymentObjectId: targetOf(event) };
		const { scaled, reverseRefund: _reverseRefund, ...rest } = event;
		const row: RevenueRow = {
			...rest,
			amountWithTaxMinor: event.amountWithTaxMinor ?? null,
			amountScaled: scaled === true,
			amountEstimated: false,
			id: randomUUID(),
			sessionId: null,
			attribution: unattributed(),
			paymentKnown: null,
		};
		rows.push(row);
		if (input.paymentObjectId !== row.paymentObjectId) original.set(row, input);
		return row;
	};
	const reconsider = (key: PaymentKey) => {
		for (const [row, input] of original) {
			if (
				keyOf({ ...input, paymentObjectId: input.paymentObjectId ?? "" }) !==
					keyOf(key) ||
				row.paymentObjectId === paymentTarget(key)
			)
				continue;
			const payment = paymentOf(row);
			original.delete(row);
			rows.splice(rows.indexOf(row), 1);
			held.push(input);
			if (payment) rescale(payment);
		}
	};
	/**
	 * Stores the waiting refunds of a payment whose figures are now known, and
	 * gives how many left the wait because the same refund was stored already.
	 */
	const release = (payment: RevenueRow): number => {
		let left = 0;
		for (const event of [...held]) {
			if (
				event.siteId !== payment.siteId ||
				event.provider !== payment.provider ||
				event.livemode !== payment.livemode ||
				targetOf(event) !== payment.providerObjectId ||
				reasonOf(event) !== null
			) {
				continue;
			}
			held.splice(held.indexOf(event), 1);
			if (rows.some((row) => sameKey(row, event))) left += 1;
			// Stored with its payment's time received, as the database store
			// does, so the hourly pass's window holds it with its payment.
			else insert({ ...event, receivedAt: payment.receivedAt });
		}
		rescale(payment);
		return left;
	};
	const writeMovement = (event: NewRevenueEvent): RevenueWrite => {
		const stored = rows.find((row) => sameKey(row, event));
		if (stored !== undefined) {
			// Ids stand in for the checkout session they would name, so a
			// repeat that brings them fills a row that lacks them, as the
			// database store does when they name a stored session.
			const sessionId = event.explicitIds?.sessionId ?? null;
			const decision = decideRepeat(
				{
					...stored,
					paymentObjectId:
						original.get(stored)?.paymentObjectId ?? stored.paymentObjectId,
					sessionId: stored.explicitIds?.sessionId ?? null,
				},
				{ ...event, sessionId },
			);
			let heldStored = 0;
			if (decision.kind === "updated") {
				const { sessionId: filled, ...fill } = decision.fill;
				Object.assign(stored, fill);
				if (filled !== undefined && filled !== null) {
					stored.explicitIds = event.explicitIds ?? null;
				}
				if (fill.amountWithTaxMinor !== undefined) {
					heldStored = release(stored);
				}
			}
			return {
				heldStored,
				outcome: decision.kind,
				paymentKnown: known(stored),
				attribution: decision.kind === "conflict" ? null : stored.attribution,
				checkout: null,
			};
		}
		if (event.scaled === true) {
			const waiting = held.find((other) => sameKey(other, event));
			const reason = reasonOf(event);
			if (waiting !== undefined || reason !== null) {
				if (
					waiting !== undefined &&
					(waiting.amountWithTaxMinor !== event.amountWithTaxMinor ||
						waiting.currency !== event.currency ||
						(event.reverseRefund &&
							waiting.occurredAt.getTime() !== event.occurredAt.getTime()) ||
						waiting.paymentObjectId !== event.paymentObjectId)
				) {
					return {
						outcome: "conflict",
						paymentKnown: known(event),
						attribution: null,
						checkout: null,
					};
				}
				if (waiting === undefined) held.push(event);
				return {
					outcome: "held",
					paymentKnown: known(event),
					attribution: null,
					checkout: null,
				};
			}
		}
		const row = insert(event);
		if (movement(event.type) === "payment")
			reconsider({ ...event, paymentObjectId: event.providerObjectId });
		const payment = paymentOf(row);
		if (event.scaled === true && payment !== undefined) rescale(payment);
		let heldStored = movement(event.type) === "payment" ? release(row) : 0;
		// A refund stored through another door ends the wait of one held
		// under its id (review of #265).
		const waiting = held.find((other) => sameKey(other, event));
		if (event.scaled !== true && waiting !== undefined) {
			held.splice(held.indexOf(waiting), 1);
			heldStored += 1;
		}
		return {
			heldStored,
			outcome: "stored",
			paymentKnown: known(event),
			attribution: row.attribution,
			checkout: null,
		};
	};
	return {
		rows,
		held,
		paymentTarget: async (key) => paymentTarget(key),
		linkPayment: async (key) => {
			const set = links.get(keyOf(key)) ?? new Set<string>();
			if (set.has(key.invoice)) return 0;
			set.add(key.invoice);
			links.set(keyOf(key), set);
			reconsider(key);
			const payment = rows.find(
				(row) =>
					row.siteId === key.siteId &&
					row.provider === key.provider &&
					row.livemode === key.livemode &&
					movement(row.type) === "payment" &&
					row.providerObjectId === key.invoice,
			);
			return payment ? release({ ...payment, receivedAt: key.receivedAt }) : 0;
		},
		record: async (event) => {
			const reversal: NewRevenueEvent = { ...event, type: "refund_reversed" };
			if (
				(event.type === "refund" || event.type === "refund_reversed") &&
				!event.scaled &&
				held.some((row) => sameKey(row, reversal))
			) {
				return {
					outcome: "conflict",
					paymentKnown: known(event),
					attribution: null,
					checkout: null,
				};
			}
			if (!event.reverseRefund) return writeMovement(event);
			// Check the credit before the debit so a manual row conflicts
			// without any change, like rollback in the database.
			const credit = rows.find((row) => sameKey(row, reversal));
			if (
				credit &&
				decideRepeat(
					{
						...credit,
						paymentObjectId:
							original.get(credit)?.paymentObjectId ?? credit.paymentObjectId,
					},
					{ ...reversal, sessionId: null },
				).kind === "conflict"
			)
				return {
					outcome: "conflict",
					paymentKnown: known(event),
					attribution: null,
					checkout: null,
				};
			const debit = writeMovement(event);
			return debit.outcome === "conflict" ? debit : writeMovement(reversal);
		},
		list: async (siteId, options = {}) =>
			rows
				.filter(
					(row) =>
						row.siteId === siteId &&
						row.livemode === (options.livemode ?? true),
				)
				.sort((x, y) => x.occurredAt.getTime() - y.occurredAt.getTime())
				.map((row) => ({ ...row, paymentKnown: known(row) })),
		findSubscriptionPayment: async (siteId, provider, livemode, ref) =>
			rows
				.filter(
					(row) =>
						row.siteId === siteId &&
						row.provider === provider &&
						row.livemode === livemode &&
						row.subscriptionRef === ref &&
						row.type === "payment",
				)
				.sort((x, y) => x.occurredAt.getTime() - y.occurredAt.getTime())
				.map((row) => ({ ...row, paymentKnown: known(row) }))[0] ?? null,
		countHeld: async (siteId, livemode) => {
			const out: HeldCount[] = [];
			for (const reason of HOLD_REASONS) {
				const waiting = held.filter(
					(event) =>
						event.siteId === siteId &&
						event.livemode === livemode &&
						reasonOf(event) === reason,
				);
				if (waiting.length === 0) continue;
				out.push({
					reason,
					rows: waiting.length,
					oldestReceivedAt: new Date(
						Math.min(...waiting.map((event) => event.receivedAt.getTime())),
					),
				});
			}
			return out;
		},
		paymentStored: async (input) =>
			rows.some(
				(row) =>
					row.siteId === input.siteId &&
					row.provider === input.provider &&
					row.livemode === input.livemode &&
					movement(row.type) === "payment" &&
					row.providerObjectId === input.paymentObjectId,
			),
		dropHeld: async (input) => {
			const gone = held.filter(
				(event) =>
					event.siteId === input.siteId &&
					event.provider === input.provider &&
					event.livemode === input.livemode &&
					targetOf(event) !== null &&
					(event.paymentObjectId === input.paymentObjectId ||
						targetOf(event) === input.paymentObjectId) &&
					(input.providerObjectId === undefined ||
						event.providerObjectId === input.providerObjectId) &&
					(input.types === undefined || input.types.includes(event.type)),
			);
			for (const event of gone) held.splice(held.indexOf(event), 1);
			return new Set(
				gone.map((row) =>
					scaleKey({
						providerObjectId: row.providerObjectId,
						type:
							row.type === "refund_reversed"
								? "refund"
								: (row.type as ScaledType),
					}),
				),
			).size;
		},
	};
}

/** The links of subscriptions to their checkouts (#264) in memory. The first is kept. */
export function fakeStripeLinkStore(): StripeLinkStore & {
	links: {
		siteId: string;
		livemode: boolean;
		subscriptionRef: string;
		checkout: SubscriptionCheckout;
	}[];
} {
	const links: {
		siteId: string;
		livemode: boolean;
		subscriptionRef: string;
		checkout: SubscriptionCheckout;
	}[] = [];
	/** Payments counted as another site's (#265), by site, mode and id. */
	const otherPayments: string[] = [];
	const find = (siteId: string, livemode: boolean, ref: string) =>
		links.find(
			(link) =>
				link.siteId === siteId &&
				link.livemode === livemode &&
				link.subscriptionRef === ref,
		);
	return {
		links,
		putSubscriptionCheckout: async (siteId, livemode, ref, checkout) => {
			if (find(siteId, livemode, ref) === undefined) {
				links.push({ siteId, livemode, subscriptionRef: ref, checkout });
			}
		},
		getSubscriptionCheckout: async (siteId, livemode, ref) =>
			find(siteId, livemode, ref)?.checkout ?? null,
		deleteSubscriptionCheckout: async (siteId, livemode, ref) => {
			const held = find(siteId, livemode, ref);
			if (held !== undefined) links.splice(links.indexOf(held), 1);
		},
		deleteSubscriptionCheckoutsBefore: async () => 0,
		putOtherPayment: async (siteId, livemode, ref) => {
			const key = JSON.stringify([siteId, livemode, ref]);
			if (!otherPayments.includes(key)) otherPayments.push(key);
		},
		isOtherPayment: async (siteId, livemode, ref) =>
			otherPayments.includes(JSON.stringify([siteId, livemode, ref])),
		deleteOtherPayment: async (siteId, livemode, ref) => {
			const at = otherPayments.indexOf(JSON.stringify([siteId, livemode, ref]));
			if (at >= 0) otherPayments.splice(at, 1);
		},
		deleteOtherPaymentsBefore: async () => 0,
	};
}

/**
 * An OwnerStore in memory, for tests that need no database. It holds one
 * owner at most and keeps sessions by the hash of their token, as the
 * database does.
 */
export function fakeOwnerStore(): OwnerStore & {
	owner: Owner | null;
	sessions: Map<string, OwnerSession & { lastSeenAt: Date }>;
} {
	const store = {
		owner: null as Owner | null,
		sessions: new Map<string, OwnerSession & { lastSeenAt: Date }>(),
		hasOwner: async () => store.owner !== null,
		getOwner: async () => store.owner,
		createOwner: async (input: { email: string; passwordHash: string }) => {
			if (store.owner !== null) return false;
			const now = new Date();
			store.owner = { ...input, createdAt: now, updatedAt: now };
			return true;
		},
		createSession: async (
			session: { tokenHash: Buffer; csrfToken: string; expiresAt: Date },
			now: Date,
		) => {
			if (store.owner === null) throw new Error("no owner");
			for (const [key, held] of store.sessions) {
				if (held.expiresAt <= now) store.sessions.delete(key);
			}
			store.sessions.set(session.tokenHash.toString("hex"), {
				...session,
				email: store.owner.email,
				lastSeenAt: now,
			});
		},
		findSession: async (tokenHash: Buffer, now: Date) => {
			const held = store.sessions.get(tokenHash.toString("hex"));
			if (held === undefined || held.expiresAt <= now) return null;
			held.lastSeenAt = now;
			return {
				tokenHash: held.tokenHash,
				csrfToken: held.csrfToken,
				email: held.email,
				expiresAt: held.expiresAt,
			};
		},
		deleteSession: async (tokenHash: Buffer) => {
			store.sessions.delete(tokenHash.toString("hex"));
		},
		resetPassword: async (passwordHash: string) => {
			if (store.owner === null) return null;
			store.owner = { ...store.owner, passwordHash, updatedAt: new Date() };
			const sessions = store.sessions.size;
			store.sessions.clear();
			return { sessions };
		},
	};
	return store;
}

/**
 * A KeyStore in memory, for tests that need no database. It keeps keys by id
 * with their hash, as the database does, and the identify secrets sealed.
 * Given the site store, it lists the secrets with their sites' slugs, as the
 * database's join does (#186).
 */
export function fakeKeyStore(
	options: { sites?: { sites: Site[] } } = {},
): KeyStore & {
	keys: Map<string, StoredApiKey>;
	secrets: Map<string, StoredIdentifySecret>;
	writes: number;
} {
	const keys = new Map<string, StoredApiKey>();
	const secrets = new Map<string, StoredIdentifySecret>();
	const plain = (key: StoredApiKey): ApiKey => ({
		id: key.id,
		name: key.name,
		scopes: [...key.scopes],
		siteId: key.siteId,
		createdByKeyId: key.createdByKeyId,
		createdAt: key.createdAt,
		lastUsedAt: key.lastUsedAt,
		revokedAt: key.revokedAt,
	});
	const store = {
		keys,
		secrets,
		/** How many times a last-used time was written. */
		writes: 0,
		createKey: async (
			input: Parameters<KeyStore["createKey"]>[0],
			now: Date,
		) => {
			if (keys.has(input.id)) throw new KeyIdTakenError();
			if (input.createdByKeyId !== null) {
				const maker = keys.get(input.createdByKeyId);
				if (maker === undefined || maker.revokedAt !== null) {
					throw new KeyCreatorRevokedError();
				}
			}
			const key: StoredApiKey = {
				...input,
				scopes: [...input.scopes],
				createdAt: now,
				lastUsedAt: null,
				revokedAt: null,
			};
			keys.set(key.id, key);
			return plain(key);
		},
		findKey: async (id: string) => {
			const key = keys.get(id);
			return key === undefined ? null : { ...key, scopes: [...key.scopes] };
		},
		markKeyUsed: async (id: string, now: Date) => {
			const key = keys.get(id);
			if (key === undefined) return;
			if (
				key.lastUsedAt === null ||
				now.getTime() - key.lastUsedAt.getTime() >= 60_000
			) {
				key.lastUsedAt = now;
				store.writes += 1;
			}
		},
		listKeys: async (onlySite: string | null) =>
			[...keys.values()]
				.filter((key) => onlySite === null || key.siteId === onlySite)
				.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
				.map(plain),
		revokeKey: async (id: string, now: Date) => {
			const key = keys.get(id);
			if (key === undefined) return null;
			// The key, then every key made by one already in the set.
			const tree = new Set([id]);
			for (let grew = true; grew; ) {
				grew = false;
				for (const other of keys.values()) {
					if (
						other.createdByKeyId !== null &&
						tree.has(other.createdByKeyId) &&
						!tree.has(other.id)
					) {
						tree.add(other.id);
						grew = true;
					}
				}
			}
			let revoked = 0;
			for (const member of tree) {
				const held = keys.get(member);
				if (held !== undefined && held.revokedAt === null) {
					held.revokedAt = now;
					revoked += 1;
				}
			}
			return { key: plain(key), revoked };
		},
		setIdentifySecret: async (
			siteId: string,
			sealed: Sealed,
			now: Date,
			options?: { previous?: "keep" | "drop" },
		) => {
			const earlier = secrets.get(siteId);
			// The secret a rotation replaces checks a proof for 24 hours (#83),
			// unless the rotation drops it.
			const previous =
				earlier === undefined || options?.previous === "drop"
					? null
					: {
							ciphertext: earlier.ciphertext,
							nonce: earlier.nonce,
							tag: earlier.tag,
							keyVersion: earlier.keyVersion,
							until: new Date(now.getTime() + IDENTIFY_PREVIOUS_SECRET_MS),
						};
			secrets.set(siteId, { ...sealed, rotatedAt: now, previous });
			return {
				rotatedAt: now,
				replaced: earlier !== undefined,
				previousUntil: previous?.until ?? null,
			};
		},
		getIdentifySecret: async (siteId: string, now?: Date) => {
			const stored = secrets.get(siteId);
			if (stored === undefined) return null;
			if (stored.previous !== null && now !== undefined) {
				if (now >= stored.previous.until) {
					const cleared = { ...stored, previous: null };
					secrets.set(siteId, cleared);
					return cleared;
				}
			}
			return stored;
		},
		listIdentifySecrets: async (now: Date) => {
			const out = [];
			for (const [siteId, stored] of secrets) {
				const site = options.sites?.sites.find((one) => one.id === siteId);
				if (site === undefined) {
					throw new Error("The fake key store lists secrets of known sites.");
				}
				const { ciphertext, nonce, tag, keyVersion, previous } = stored;
				out.push({
					siteId,
					slug: site.slug,
					current: { ciphertext, nonce, tag, keyVersion },
					// A previous secret past its time is left out and kept, as in
					// the database.
					previous:
						previous === null || now >= previous.until
							? null
							: {
									ciphertext: previous.ciphertext,
									nonce: previous.nonce,
									tag: previous.tag,
									keyVersion: previous.keyVersion,
								},
				});
			}
			return out.sort((a, b) => (a.slug < b.slug ? -1 : 1));
		},
	};
	return store;
}

/**
 * A test-only helper. It stores a key through the store, the way
 * `POST /v1/keys` would, and gives back the key and the header that carries
 * it. It does not switch any check off. The gate still parses the key, finds
 * its row by the id and compares the hash. The key is made at run time.
 */
export async function testKey(
	keys: KeyStore,
	options: {
		scopes: Scope[];
		siteId?: string | null;
		name?: string;
		createdByKeyId?: string | null;
	},
	now: Date = new Date(),
): Promise<{ id: string; key: string; headers: { authorization: string } }> {
	const made = newApiKey();
	await keys.createKey(
		{
			id: made.id,
			name: options.name ?? "test key",
			keyHash: hashApiKey(made.key),
			scopes: options.scopes,
			siteId: options.siteId ?? null,
			createdByKeyId: options.createdByKeyId ?? null,
		},
		now,
	);
	return {
		id: made.id,
		key: made.key,
		headers: { authorization: `Bearer ${made.key}` },
	};
}

/**
 * A StripeSecretStore in memory (#29). One secret for each site and mode, as
 * the table holds, and a put replaces the one there.
 */
export function fakeStripeSecretStore(): StripeSecretStore & {
	rows: (StoredStripeSecret & { siteId: string })[];
} {
	const rows: (StoredStripeSecret & { siteId: string })[] = [];
	return {
		rows,
		put: async (siteId, livemode, sealed, now, endpoint) => {
			const at = rows.findIndex(
				(row) =>
					row.siteId.toLowerCase() === siteId.toLowerCase() &&
					row.livemode === livemode,
			);
			if (at !== -1) rows.splice(at, 1);
			rows.push({
				siteId,
				livemode,
				sealed,
				createdAt: now,
				endpointId: endpoint?.endpointId ?? null,
				eventTypes: endpoint === undefined ? null : [...endpoint.eventTypes],
				lastVerifiedAt: null,
				lastFailedAt: null,
			});
		},
		list: async (siteId) =>
			rows
				.filter((row) => row.siteId.toLowerCase() === siteId.toLowerCase())
				.sort((x, y) => Number(x.livemode) - Number(y.livemode))
				.map(({ siteId: _site, ...row }) => ({
					...row,
					eventTypes: row.eventTypes === null ? null : [...row.eventTypes],
				})),
		setEventTypes: async (siteId, livemode, endpointId, eventTypes) => {
			const row = rows.find(
				(r) =>
					r.siteId.toLowerCase() === siteId.toLowerCase() &&
					r.livemode === livemode &&
					r.endpointId === endpointId,
			);
			if (row === undefined) return false;
			row.eventTypes = [...eventTypes];
			return true;
		},
		markVerified: async (siteId, livemode, endpointId, at) => {
			const row = rows.find(
				(r) =>
					r.siteId.toLowerCase() === siteId.toLowerCase() &&
					r.livemode === livemode &&
					r.endpointId === endpointId,
			);
			if (row === undefined) return;
			if (
				row.lastVerifiedAt === null ||
				at.getTime() - row.lastVerifiedAt.getTime() >=
					VERIFIED_WRITE_EVERY_MS ||
				(row.lastFailedAt !== null && row.lastVerifiedAt < row.lastFailedAt)
			) {
				row.lastVerifiedAt = at;
			}
		},
		markFailed: async (siteId, at) => {
			for (const row of rows) {
				if (row.siteId.toLowerCase() !== siteId.toLowerCase()) continue;
				if (
					row.lastFailedAt === null ||
					at.getTime() - row.lastFailedAt.getTime() >=
						VERIFIED_WRITE_EVERY_MS ||
					(row.lastVerifiedAt !== null && row.lastFailedAt < row.lastVerifiedAt)
				) {
					row.lastFailedAt = at;
				}
			}
		},
	};
}

/** A value for METRICS_ENCRYPTION_KEY, made at run time. */
export function testEncryptionKey(): string {
	return randomBytes(32).toString("hex");
}

/** What a request needs to pass the owner's gate, as a test helper makes it. */
export interface TestSession {
	/** `mm_session=<token>`, for the Cookie header. */
	cookie: string;
	csrf: string;
	/** The Cookie header and the CSRF header together. */
	headers: { cookie: string; "x-csrf-token": string };
	email: string;
	/** The password, when this helper made the owner. Null when one existed. */
	password: string | null;
}

/**
 * A test-only helper. It writes an owner, when there is none, and one live
 * session through the store, the way the claim and the sign-in would, and
 * gives back what a signed-in request carries. It does not switch any check
 * off. The gate still hashes the cookie and finds the session in the store.
 * The password is made at run time and is never a literal.
 */
export async function ownerSession(
	owners: OwnerStore,
	now: Date = new Date(),
): Promise<TestSession> {
	const email = `owner-${randomUUID().slice(0, 8)}@example.test`;
	let password: string | null = null;
	if (!(await owners.hasOwner())) {
		password = newToken();
		await owners.createOwner({
			email,
			passwordHash: await hashPassword(password),
		});
	}
	const token = newToken();
	const csrf = newToken();
	await owners.createSession(
		{
			tokenHash: hashToken(token),
			csrfToken: csrf,
			expiresAt: new Date(now.getTime() + 30 * 86_400_000),
		},
		now,
	);
	const cookie = `${SESSION_COOKIE}=${token}`;
	return {
		cookie,
		csrf,
		headers: { cookie, "x-csrf-token": csrf },
		email: (await owners.getOwner())?.email ?? email,
		password,
	};
}

/** A logger that keeps each line it would have written to stderr. */
export function captureLogger(): { logger: Logger; lines: string[] } {
	const lines: string[] = [];
	const logger = createLogger((line) => {
		lines.push(line.replace(/\n$/, ""));
	});
	return { logger, lines };
}

/** A sink that writes through, and can be waited for (#231). */
export type WriteThroughSink = EventSink & {
	/** Waits for every write started so far, and throws the first that failed. */
	settled(): Promise<void>;
};

/**
 * A sink that starts a write of each event to the store at once, with no
 * buffer. The answer of ingest does not wait for the write, so a test that
 * reads a store on Postgres back calls `settled()` first (#231). A write that
 * fails is never swallowed. `settled()` throws it in the test that waits, and
 * it is also left an unhandled rejection, which fails the run of a test that
 * does not wait.
 */
export function writeThrough(store: EventStore): WriteThroughSink {
	const pending = new Set<Promise<unknown>>();
	const failures: unknown[] = [];
	return {
		add(event) {
			const insert = store.insertBatch([event]);
			insert.catch((error: unknown) => failures.push(error));
			const write: Promise<unknown> = insert.finally(() =>
				pending.delete(write),
			);
			pending.add(write);
			return true;
		},
		async settled() {
			while (pending.size > 0) {
				await Promise.allSettled([...pending]);
			}
			const [first] = failures.splice(0);
			if (first !== undefined) throw first;
		},
	};
}

/** App options for a test. Pass what the test cares about. */
export function testOptions(
	overrides: Partial<AppOptions> & { dashboardOrigin: string },
): AppOptions {
	const store = overrides.store ?? fakeStore();
	return {
		probes: { database: async () => true, dashboard: async () => true },
		version: "0.0.0",
		commit: "unknown",
		startedAt: new Date(),
		logger: captureLogger().logger,
		store,
		sink: writeThrough(store),
		sites: fakeSiteStore(),
		visitors: createVisitorResolver({ store }),
		owners: fakeOwnerStore(),
		keys: fakeKeyStore(),
		migrations: { carried: [1], applied: async () => [1] },
		encryptionKey: testEncryptionKey(),
		script: TEST_SCRIPT,
		...overrides,
	};
}

/** Tests bind to loopback on an ephemeral port. They never leave the machine. */
export async function listen(
	handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; port: number }> {
	const server = createServer(handler);
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve()),
	);
	return { server, port: (server.address() as AddressInfo).port };
}

export async function serveApp(
	app: ReturnType<typeof createApp>,
	logger: Logger = captureLogger().logger,
): Promise<{ close: () => Promise<void>; port: number }> {
	const server = createHttpServer(app, logger);
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve()),
	);
	return {
		port: (server.address() as AddressInfo).port,
		close: () => closeServer(server),
	};
}

export function closeServer(server: Server): Promise<void> {
	return new Promise((done) => {
		server.closeAllConnections();
		server.close(() => done());
	});
}

export interface RawResponse {
	status: number;
	headers: IncomingHttpHeaders;
	rawHeaders: string[];
	body: Buffer;
	chunks: { at: number; size: number }[];
}

/** Node's client does not decode compressed bodies, so bytes arrive as sent. */
export function get(
	port: number,
	path: string,
	options: {
		method?: string;
		headers?: Record<string, string>;
		body?: string;
	} = {},
): Promise<RawResponse> {
	return new Promise((resolve, reject) => {
		const started = Date.now();
		const req = request(
			{
				host: "127.0.0.1",
				port,
				path,
				method: options.method ?? "GET",
				headers: options.headers,
				agent: false,
			},
			(res) => {
				const parts: Buffer[] = [];
				const chunks: { at: number; size: number }[] = [];
				res.on("data", (part: Buffer) => {
					parts.push(part);
					chunks.push({ at: Date.now() - started, size: part.length });
				});
				res.on("end", () =>
					resolve({
						status: res.statusCode ?? 0,
						headers: res.headers,
						rawHeaders: res.rawHeaders,
						body: Buffer.concat(parts),
						chunks,
					}),
				);
				res.on("error", reject);
			},
		);
		req.on("error", reject);
		req.end(options.body);
	});
}

/** Writes bytes as given and reads until the server closes the socket. */
export function rawSend(port: number, text: string): Promise<RawReply> {
	return new Promise((resolve, reject) => {
		const socket = connect(port, "127.0.0.1");
		let data = "";
		socket.setEncoding("utf8");
		socket.on("data", (part: string) => {
			data += part;
		});
		// The server may reset a socket it refused. What arrived is the answer.
		socket.on("error", () => {});
		socket.on("close", () => resolve(parseRaw(data)));
		socket.setTimeout(3_000, () => reject(new Error("no close")));
		socket.write(text);
	});
}

function parseRaw(data: string): RawReply {
	const [head = "", ...rest] = data.split("\r\n\r\n");
	const [statusLine = "", ...headerLines] = head.split("\r\n");
	const headers: Record<string, string> = {};
	for (const line of headerLines) {
		const at = line.indexOf(":");
		if (at > 0) {
			headers[line.slice(0, at).toLowerCase()] = line.slice(at + 1).trim();
		}
	}
	return {
		status: Number(statusLine.split(" ")[1]),
		headers,
		body: rest.join("\r\n\r\n"),
	};
}

export interface RawReply {
	status: number;
	headers: Record<string, string>;
	body: string;
}

/** Sends a request line as written, so a target the HTTP client would repair reaches the server as is. */
export function rawTarget(
	port: number,
	target: string,
	extraHeaders: string[] = [],
): Promise<RawReply> {
	return new Promise((resolve, reject) => {
		const socket = connect(port, "127.0.0.1");
		let data = "";
		socket.setEncoding("utf8");
		socket.on("data", (part: string) => {
			data += part;
		});
		socket.on("error", reject);
		socket.on("close", () => {
			const [head = "", ...rest] = data.split("\r\n\r\n");
			const [statusLine = "", ...headerLines] = head.split("\r\n");
			const headers: Record<string, string> = {};
			for (const line of headerLines) {
				const at = line.indexOf(":");
				if (at > 0) {
					headers[line.slice(0, at).toLowerCase()] = line.slice(at + 1).trim();
				}
			}
			resolve({
				status: Number(statusLine.split(" ")[1]),
				headers,
				body: rest.join("\r\n\r\n"),
			});
		});
		socket.write(
			[
				`GET ${target} HTTP/1.1`,
				"Host: 127.0.0.1",
				"Connection: close",
				...extraHeaders,
				"",
				"",
			].join("\r\n"),
		);
	});
}

/**
 * Calls the app in process with a socket address a test chooses. The real
 * listener always has the loopback address of the test client, so this is how
 * a test plants a peer address. Only what the app reads from the connection
 * is filled in.
 */
export function requestFromPeer(
	app: ReturnType<typeof createApp>,
	socketAddress: string,
	path: string,
	init: RequestInit,
): Promise<Response> {
	return Promise.resolve(
		app.request(
			path,
			{
				...init,
				// A listener always has a Host. The in-process request gets the
				// loopback one unless the test names another.
				headers: {
					host: "127.0.0.1",
					...(init.headers as Record<string, string>),
				},
			},
			{
				incoming: { url: path, socket: { remoteAddress: socketAddress } },
				outgoing: {},
			},
		),
	);
}
