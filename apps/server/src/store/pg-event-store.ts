import {
	holdsEmailAddress,
	judgeTraits,
	MAX_RECONCILE_ROWS,
	type Movement,
	traitKeysSchema,
} from "@folkstats/core";
import {
	Kysely,
	PostgresDialect,
	type QueryExecutorProvider,
	sql,
	type Transaction,
} from "kysely";
import type pg from "pg";
import { judge, RULES, sentences, VERSION } from "../bots/scoring.js";
import type { EventDatabase } from "../db/event-tables.js";
import { isPoolWaitTimeout } from "../db/pool.js";
import { LIMITS } from "../query/definitions.js";
import type { Channel } from "../sources/channels.js";
import { SESSION_GAP_MS } from "../visitors.js";
import {
	type ActorListQuery,
	type ActorListResult,
	type ActorOverride,
	type ActorQuery,
	AUTOMATION_BITS,
	type BreakdownQuery,
	type BreakdownResult,
	type BuyerPathsQuery,
	type BuyerPathsResult,
	DataRefusedError,
	type EventActor,
	type EventOrigin,
	type EventStore,
	type FirstPaymentQuery,
	type FoundSession,
	type FunnelQuery,
	type FunnelResult,
	type HostnameActivity,
	type HostnameActivityQuery,
	IDEMPOTENCY_KEY_TTL_MS,
	isBounce,
	type JourneyQuery,
	type JourneyResult,
	type LiveQuery,
	type LiveResult,
	MAX_ACTOR_ROWS,
	type NewEvent,
	type NewServerEvent,
	NotImplementedError,
	type OverrideActor,
	type PartitionCheck,
	type PersistentStore,
	type PurchaseTimeResult,
	QueryBusyError,
	QueryTimeoutError,
	type RevenueBreakdownQuery,
	type RevenueBreakdownResult,
	type RevenueQuery,
	type RevenueRowsQuery,
	type RevenueRowsResult,
	type RevenueSeriesQuery,
	type RevenueSeriesResult,
	type RevenueTotalsResult,
	type SeriesQuery,
	type SeriesResult,
	type ServerEventJudge,
	type ServerWriteResult,
	type SessionInvariants,
	type SessionInvariantsQuery,
	type SessionLinkInput,
	type SessionRecord,
	type SilenceEvidence,
	type SilenceQuery,
	type SiteActivityQuery,
	type SiteActivityResult,
	type StoredRegister,
	type StoreLinkOutcome,
	sessionDurationSeconds,
	type TimeRange,
	type TrafficQuery,
	type TraitWrite,
} from "./event-store.js";
import {
	monthBounds,
	monthLabel,
	monthsBetween,
	monthsFrom,
	partitionName,
} from "./partitions.js";
import { historyBreakdown, historySeries } from "./pg-history-query.js";
import {
	actorUserSql,
	applyLink,
	changeSessionKind,
	linkedSessionIdsSql,
	type RevenueActorFields,
	revenueRowActors,
	sessionLinkedSql,
} from "./pg-identity.js";
import { compareMarker } from "./pg-marker-comparison.js";
import { type ActorHasher, blocked, guardWrites } from "./pg-objections.js";
import {
	actorKey,
	applyDecision,
	batchOverrides,
	lockActors,
	readDecision,
	serverKey,
	visitorKey,
} from "./pg-override.js";
import { pgPersistence } from "./pg-persistence.js";
import {
	latestOfSite,
	resolveRange,
	revenueVisitors,
	runActors,
	runBreakdown,
	runBuyerPaths,
	runFunnel,
	runHostnameActivity,
	runJourney,
	runLive,
	runPurchaseTime,
	runSeries,
	runSessionInvariants,
	runSiteActivity,
	runTraffic,
	runUserTraits,
} from "./pg-query.js";
import { actOnActor, purgeHistory } from "./pg-retention.js";
import {
	paymentWarnings,
	runRevenueBreakdown,
	runRevenueRows,
	runRevenueSeries,
	runRevenueTotals,
} from "./pg-revenue-query.js";
import {
	readSearchEvidence,
	type SearchEvidenceQuery,
} from "./pg-search-evidence.js";
import { readPrivacyEvidence } from "./privacy-evidence.js";
import {
	type DemoDeletion,
	PartitionStrayRowsError,
	type SeedStore,
} from "./seed-store.js";

type EventKind = NonNullable<NewEvent["kind"]>;

/** Postgres says this when a statement is cancelled, such as by its time limit. */
const QUERY_CANCELED = "57014";
/**
 * The SQLSTATE classes that mean the data of a write is what the database
 * refused, so writing it again can never work. Checked 2026-12-07 against the
 * Postgres error codes appendix.
 * - `22` data exception: a NUL or a lone surrogate in text or jsonb (22021,
 *   22P05), a value out of range (22003), a string too long (22001).
 * - `23` integrity constraint violation: a check, a not null, a foreign key
 *   to a site that is gone, a key that already exists.
 * - `54` program limit exceeded: a row or an index entry too large.
 * Everything else is the server's or the connection's fault. That includes
 * class `08` (connection), `53` (out of resources), `57` (shutdown or
 * cancel), `40` (deadlock or serialization) and an error with no SQLSTATE,
 * and it is retried.
 */
const DATA_REFUSED_CLASSES = ["22", "23", "54"];

/** The SQLSTATE of a driver error when the data caused it, else null. */
export function dataRefusalCode(error: unknown): string | null {
	if (typeof error !== "object" || error === null) return null;
	const code = (error as { code?: unknown }).code;
	if (typeof code !== "string" || !/^[0-9A-Z]{5}$/.test(code)) return null;
	return DATA_REFUSED_CLASSES.includes(code.slice(0, 2)) ? code : null;
}

/** What the register needs of an event that is being written (#180). */
/**
 * Raises the stored latest time of each kind of each site the events are of
 * (#89, migration 0028), in the transaction that writes them, so freshness
 * reads one row a kind and never walks the events. It never lowers a time.
 * The rows are written in one fixed order, by site and then by kind, so two
 * writers that raise the same rows wait for each other instead of
 * deadlocking.
 */
async function raiseLatest(
	trx: Transaction<EventDatabase>,
	events: readonly { siteId: string; origin: EventOrigin; at: Date }[],
): Promise<void> {
	const latest = new Map<
		string,
		{ siteId: string; origin: EventOrigin; at: Date }
	>();
	for (const event of events) {
		const key = `${event.siteId}\n${event.origin}`;
		const held = latest.get(key);
		if (held === undefined || event.at > held.at) latest.set(key, event);
	}
	if (latest.size === 0) return;
	const rows = [...latest.entries()]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([, row]) => row);
	await sql`
		insert into site_latest_events (site_id, origin, at)
		select * from unnest(
			${rows.map((row) => row.siteId)}::uuid[],
			${rows.map((row) => row.origin)}::text[],
			${rows.map((row) => row.at.toISOString())}::timestamptz[])
		on conflict (site_id, origin) do update
		set at = greatest(site_latest_events.at, excluded.at)`.execute(trx);
}

interface Registered {
	siteId: string;
	name: string | null;
	receivedAt: Date;
	properties: Record<string, unknown>;
}

/**
 * Adds every event name and property key of `events` to the register of its
 * site (#180, migration 0019), in the transaction the events are written in,
 * so the register holds exactly what is stored. A name or key already there
 * is left as it is, with the time it was first seen. Names and keys go as
 * bound arrays and never become SQL. They are inserted in one fixed order,
 * by site and then by text, so two writers that add the same new names wait
 * for each other instead of deadlocking, as the idempotency keys are.
 */
async function writeRegister(
	trx: Transaction<EventDatabase>,
	events: readonly Registered[],
): Promise<void> {
	const names = new Map<string, { site: string; text: string; at: number }>();
	const keys = new Map<string, { site: string; text: string; at: number }>();
	const add = (into: typeof names, site: string, text: string, at: number) => {
		const id = `${site}\n${text}`;
		const held = into.get(id);
		if (held === undefined) into.set(id, { site, text, at });
		else held.at = Math.min(held.at, at);
	};
	for (const event of events) {
		const site = event.siteId.toLowerCase();
		const at = event.receivedAt.getTime();
		if (event.name !== null) add(names, site, event.name, at);
		for (const key of Object.keys(event.properties)) add(keys, site, key, at);
	}
	const ordered = (rows: typeof names) =>
		[...rows.values()].sort((x, y) =>
			x.site !== y.site
				? x.site < y.site
					? -1
					: 1
				: x.text < y.text
					? -1
					: x.text > y.text
						? 1
						: 0,
		);
	const columns = (rows: ReturnType<typeof ordered>) => ({
		sites: rows.map((row) => row.site),
		texts: rows.map((row) => row.text),
		times: rows.map((row) => new Date(row.at).toISOString()),
	});
	if (names.size > 0) {
		const { sites, texts, times } = columns(ordered(names));
		await sql`
			insert into event_names (site_id, name, first_seen_at)
			select n.site_id, n.name, n.first_seen_at
			from unnest(${sites}::uuid[], ${texts}::text[], ${times}::timestamptz[])
				with ordinality as n(site_id, name, first_seen_at, i)
			order by n.i
			on conflict (site_id, name) do nothing`.execute(trx);
	}
	if (keys.size > 0) {
		const { sites, texts, times } = columns(ordered(keys));
		await sql`
			insert into property_keys (site_id, key, first_seen_at)
			select k.site_id, k.key, k.first_seen_at
			from unnest(${sites}::uuid[], ${texts}::text[], ${times}::timestamptz[])
				with ordinality as k(site_id, key, first_seen_at, i)
			order by k.i
			on conflict (site_id, key) do nothing`.execute(trx);
	}
}

/** And this when the transaction as a whole ran past `transaction_timeout`. */
const TRANSACTION_TIMEOUT = "25P04";

type WriteIds = readonly Pick<NewEvent, "usageWriteId">[];

/** Open once inside the transaction, before acquiring any session or key
 * locks. The callbacks run on that transaction only. Never retain them. */
export type EventWritePolicy = (
	trx: QueryExecutorProvider,
	events: WriteIds,
) => Promise<Admission>;

interface Admission {
	remaining: number;
	replay: ReadonlySet<number>;
	stage(events: WriteIds): Promise<void>;
	replaced(events: WriteIds): Promise<void>;
	refused(count: number): Promise<void>;
}

export interface PgEventStoreOptions {
	writePolicy?: EventWritePolicy;
	now?: () => Date;
	/**
	 * The time one query may run, for that query only. Defaults to
	 * `LIMITS.statementTimeoutMs`. A test passes a small one.
	 */
	queryTimeoutMs?: number;
}

// Share the site lock with other trait writers. A cleanup takes the stronger
// lock so it sees all preceding writes and keeps the policy stable (#221).
async function traitPolicy(
	trx: Transaction<EventDatabase>,
	siteId: string,
	prune: boolean,
) {
	const result = await sql<{ keys: unknown; email: unknown }>`
        select coalesce(settings->'trait_keys','[]'::jsonb) as keys,
            coalesce(settings->'traits_allow_email','false'::jsonb) as email
        from sites where id=${siteId}::uuid and analytics_mode='extended'
        ${prune ? sql`for no key update` : sql`for share`}`.execute(trx);
	const row = result.rows[0];
	if (!row || typeof row.email !== "boolean")
		throw new Error("Invalid trait policy.");
	return {
		trait_keys: traitKeysSchema.parse(row.keys),
		traits_allow_email: row.email,
	};
}

/**
 * The Postgres EventStore. It is the only module besides the table module
 * that may import the event tables.
 */
export class PgEventStore implements EventStore, SeedStore {
	private hash?: ActorHasher;
	configureObjections(hash: ActorHasher) {
		this.hash = hash;
	}
	async actOnActor(input: import("./event-store.js").ActorAction) {
		const hash = this.hash;
		if (!hash) throw new Error("Missing objection policy.");
		return this.db.transaction().execute((trx) => actOnActor(trx, input, hash));
	}
	async sessionExcluded(siteId: string, sessionId: string) {
		if (!this.hash) throw new Error("Missing objection policy.");
		return (
			(await blocked(this.db, this.hash, [{ siteId, sessionId }])).size > 0
		);
	}
	async userExcluded(siteId: string, userId: string) {
		if (!this.hash) throw new Error("Missing objection policy.");
		return (await blocked(this.db, this.hash, [{ siteId, userId }])).size > 0;
	}
	readonly persistence: PersistentStore;
	private readonly db: Kysely<EventDatabase>;
	private readonly queryTimeoutMs: number;
	private readonly writePolicy?: EventWritePolicy;
	private readonly now: () => Date;

	constructor(pool: pg.Pool, options: PgEventStoreOptions = {}) {
		// The pool belongs to the caller. Kysely is not destroyed here.
		this.db = new Kysely<EventDatabase>({
			dialect: new PostgresDialect({ pool }),
		});
		this.persistence = pgPersistence(this.db);
		this.writePolicy = options.writePolicy;
		this.now = options.now ?? (() => new Date());
		this.queryTimeoutMs = options.queryTimeoutMs ?? LIMITS.statementTimeoutMs;
	}

	/**
	 * Runs reads in one read-only transaction with a time limit for that
	 * transaction only (`set_config` with `is_local` true, so nothing outlives
	 * the transaction or reaches another query on the connection). The limit
	 * is a bound value. A cancelled statement becomes a `QueryTimeoutError`.
	 */
	private async readOnly<T>(
		work: (trx: Transaction<EventDatabase>) => Promise<T>,
		isolation?: "repeatable read",
	): Promise<T> {
		// Set once the transaction holds a connection. The wait for a connection
		// is not part of the time limit.
		let begun: number | undefined;
		try {
			const read = this.db.transaction().setAccessMode("read only");
			return await (isolation
				? read.setIsolationLevel(isolation)
				: read
			).execute(async (trx) => {
				begun = Date.now();
				// Two limits from one bound value. A statement may not run past it,
				// and the transaction, which is the whole request, may not either.
				// Eager aggregation off (#158). With it on, Postgres 19 may count a
				// part of a sum below the join of events to sessions, guess far
				// too few rows when the partitioned table has no statistics of its
				// own (the state autovacuum leaves, because it analyzes the
				// partitions and never their parent), and then look up every
				// session by itself. Measured 2026-12-08 on 5.1 million events,
				// Postgres held to 1 GiB and one core, for a site with 1.26
				// million events in 90 days, in that state: page views and
				// events by channel took 2,207 ms with it on and 664 ms off,
				// page views by channel 1,797 and 650, page views by entry page
				// 1,795 and 868. Those three were the only requests of 41 (the
				// timing mark's, the recorded ones and 17 more) whose plan it
				// changed. With the parent analyzed it changed none.
				// `read-settings.itest.ts` holds that the setting is made.
				await sql`select
						set_config('statement_timeout', ${String(this.queryTimeoutMs)}::text, true),
						set_config('transaction_timeout', ${String(this.queryTimeoutMs)}::text, true),
						set_config('enable_eager_aggregate', 'off', true)`.execute(trx);
				return await work(trx);
			});
		} catch (error) {
			// Past the limit, whatever the driver says. When the server ends the
			// transaction between two statements it closes the connection, and the
			// next statement fails with a plain error that has no code.
			if (begun !== undefined && Date.now() - begun >= this.queryTimeoutMs) {
				throw new QueryTimeoutError();
			}
			if (
				typeof error === "object" &&
				error !== null &&
				[QUERY_CANCELED, TRANSACTION_TIMEOUT].includes(
					(error as { code?: string }).code ?? "",
				)
			) {
				throw new QueryTimeoutError();
			}
			// No connection was free in time. Nothing was run.
			if (isPoolWaitTimeout(error)) throw new QueryBusyError();
			// The database is out of a resource (53000, 53100 disk full or shared
			// memory, 53200 memory, 53300 connections, 53400). Busy, not a fault.
			const code = (error as { code?: unknown } | null)?.code;
			if (typeof code === "string" && /^53[0-9A-Z]{3}$/.test(code)) {
				throw new QueryBusyError(code);
			}
			throw error;
		}
	}

	traffic(query: TrafficQuery) {
		return this.readOnly((trx) => runTraffic(trx, query));
	}
	saleContext(site: string, paymentId: string) {
		return this.readOnly(async (trx) => {
			const row = (
				await sql<
					RevenueActorFields & {
						occurred_at: Date;
						first_host: string | null;
						last_host: string | null;
					}
				>`select r.*,
 (select s.referrer_host from sessions s where s.site_id=r.site_id and s.id=r.first_session_id) as first_host,
 (select s.referrer_host from sessions s where s.site_id=r.site_id and s.id=r.last_session_id) as last_host
 from revenue_events r where site_id=${site}::uuid and id=${paymentId}::uuid and movement='payment' and not r.actor_unlinked`.execute(
					trx,
				)
			).rows[0];
			if (!row) return null;
			const actor =
				(await revenueRowActors(trx, site, [row], new Date())).get(paymentId) ??
				null;
			const hosts = {
				firstReferrer: row.first_host,
				lastReferrer: row.last_host,
			};
			if (!actor)
				return { ...hosts, actor: null, startedAt: null, sessions: 0 };
			const matches =
				actor.type === "user"
					? sql`s.id in (${linkedSessionIdsSql(site, sql`${actor.id}::text`)})`
					: sql`s.visitor_id=decode(${actor.id},'hex') and not ${sessionLinkedSql("s")}`;
			const visit = (
				await sql<{
					first: Date | null;
					count: number;
				}>`select min(s.started_at) as first,count(*)::int as count from sessions s
 where s.site_id=${site}::uuid and s.started_at<=${row.occurred_at} and ${matches}`.execute(
					trx,
				)
			).rows[0];
			return {
				actor,
				...hosts,
				startedAt: visit?.first ?? null,
				sessions: visit?.count ?? 0,
			};
		}, "repeatable read");
	}
	readOverride(site: string, target: OverrideActor) {
		return this.readOnly((trx) => readDecision(trx, site, target));
	}
	writeOverride(
		site: string,
		target: OverrideActor,
		kind: ActorOverride["kind"] | null,
		keyId: string | null,
	) {
		return this.db.transaction().execute(async (trx) => {
			await lockActors(trx, [actorKey(site, target)], true);
			if (kind === null) {
				const result =
					await sql`delete from actor_overrides where site_id=${site}::uuid and actor_type=${target.type} and actor=${target.actor}`.execute(
						trx,
					);
				if (!result.numAffectedRows) return null;
			} else {
				await sql`insert into actor_overrides(site_id,actor_type,actor,kind,key_id)
					values(${site}::uuid,${target.type},${target.actor},${kind},${keyId})
					on conflict(site_id,actor_type,actor) do update set kind=excluded.kind,key_id=excluded.key_id,decided_at=excluded.decided_at`.execute(
					trx,
				);
			}
			const matches =
				target.type === "user"
					? sql`s.id in (${linkedSessionIdsSql(site, sql`${target.actor}::text`)})`
					: sql`s.visitor_id=decode(${target.actor},'hex') and not ${sessionLinkedSql("s")}`;
			await applyDecision(trx, site, matches, kind);
			if (target.type === "user") {
				await sql`update events set
					kind=coalesce(${kind}::text,underlying_kind,kind),
					underlying_kind=case when ${kind}::text is null then null else coalesce(underlying_kind,kind) end
					where site_id=${site}::uuid and user_id=${target.actor} and origin='server'
					and (${kind}::text is not null or underlying_kind is not null)`.execute(
					trx,
				);
			}
			return readDecision(trx, site, target);
		});
	}
	async isScoredBot(siteId: string, sessionId: string) {
		const { rows } =
			await sql`select 1 from sessions where site_id=${siteId}::uuid and id=${sessionId}::uuid and kind='bot'`.execute(
				this.db,
			);
		return rows.length > 0;
	}

	private async admit(trx: Transaction<EventDatabase>, events: WriteIds) {
		if (!this.writePolicy) return;
		const admission = await this.writePolicy(trx, events);
		if (
			!admission ||
			!Number.isSafeInteger(admission.remaining) ||
			admission.remaining < 0
		)
			throw Error("Missing admission");
		return admission;
	}

	async insertBatch(events: NewEvent[]): Promise<{
		inserted: number;
		excludedSites?: string[];
		usageRefused?: number;
	}> {
		if (events.length === 0) return { inserted: 0 };
		return this.db.transaction().execute(async (trx) => {
			const hash = this.hash;
			if (!hash && !this.writePolicy) return this.writeBatch(trx, events);
			const admission = await this.admit(trx, events);
			if (hash) await guardWrites(trx);
			const denied = hash
				? await blocked(trx, hash, events)
				: new Set<number>();
			const kept = events.filter(
				(_, i) => !denied.has(i) && !admission?.replay.has(i),
			);
			const result = admission
				? await this.writeMetered(trx, kept, admission)
				: await this.writeBatch(trx, kept);
			return denied.size
				? {
						...result,
						excludedSites: events
							.filter((_, i) => denied.has(i))
							.map((e) => e.siteId),
					}
				: result;
		});
	}
	/** Each prefix fits even if every replacement needs its own row.
	 * Successful flips and freshness-only entries leave capacity for the
	 * next prefix. The remaining suffix cannot affect a session. */
	private async writeMetered(
		trx: Transaction<EventDatabase>,
		events: NewEvent[],
		admission: Admission,
	) {
		let inserted = 0,
			offset = 0;
		while (offset < events.length && admission.remaining > 0) {
			const batch = events.slice(offset, offset + admission.remaining);
			inserted += (await this.writeBatch(trx, batch, admission)).inserted;
			offset += batch.length;
		}
		const usageRefused = events.length - offset;
		if (usageRefused) await admission.refused(usageRefused);
		return { inserted, ...(usageRefused ? { usageRefused } : {}) };
	}
	private async writeBatch(
		trx: Transaction<EventDatabase>,
		events: NewEvent[],
		admission?: Admission,
	) {
		if (events.length === 0) return { inserted: 0 };
		// A session several events carry is written once, with the state of the
		// last of them. Events are in the order they were accepted.
		const sessions = new Map<string, SessionRecord>();
		// Unlike the latest snapshot, keep signs from every page in this batch.
		const evidence = new Map<string, number>();
		const scripts = new Set<string>();
		const forced = new Map<string, "bot" | "crawler">();
		const scoring = new Map<string, NonNullable<NewEvent["scoring"]>>();
		const openSince = new Date(this.now().getTime() - SESSION_GAP_MS);
		// The first and the last time among the events this batch writes for each
		// session. A session row always covers them (see `covering` below).
		const spans = new Map<string, { first: number; last: number }>();
		for (const event of events) {
			if (!event.session) continue;
			sessions.set(event.session.id, event.session);
			// Ingest already matched this rule. A delayed flush can age
			// evidence out of scoring, but must keep the accepted label.
			if (
				event.ruleKind &&
				event.session.siteId === event.siteId &&
				event.session.id === event.sessionId &&
				!event.latestOnly &&
				forced.get(event.session.id) !== "crawler"
			)
				forced.set(event.session.id, event.ruleKind);
			if (event.scoring && event.receivedAt >= openSince && !event.latestOnly) {
				scoring.set(event.session.id, event.scoring);
				if (event.origin !== "request") scripts.add(event.session.id);
			}
			if (event.automation) {
				let bits = evidence.get(event.session.id) ?? 0;
				for (const flag of event.automation) bits |= AUTOMATION_BITS[flag];
				evidence.set(event.session.id, bits);
			}
			const at = event.receivedAt.getTime();
			const span = spans.get(event.session.id);
			if (span === undefined) {
				spans.set(event.session.id, { first: at, last: at });
			} else {
				span.first = Math.min(span.first, at);
				span.last = Math.max(span.last, at);
			}
		}
		/**
		 * The session with its start and its last activity widened to hold every
		 * event of it in this batch. For a state the resolver made in order that
		 * changes nothing. It matters when the clock stepped back between two
		 * events, or when a state was built from a row that was read before
		 * newer events of the session were written. A report counts visitors
		 * from session rows (#158, `visitorsFromSessions` in `pg-query.ts`), and
		 * that is right only while every event's time lies within its session's
		 * row, so the store keeps that itself whatever state it is given.
		 */
		const covering = (session: SessionRecord): SessionRecord => {
			const span = spans.get(session.id);
			if (span === undefined) return session;
			return {
				...session,
				startedAt: new Date(Math.min(session.startedAt.getTime(), span.first)),
				lastActivityAt: new Date(
					Math.max(session.lastActivityAt.getTime(), span.last),
				),
			};
		};
		// The kind of each event of a session is the kind its stored row holds
		// (#249), read back from the upsert of the sessions below, under the
		// lock that upsert takes, so a change of the row made by another
		// transaction is copied to every event written after it. A kind is
		// found by site and session together, because sites are walls.
		const keyOf = (siteId: string, sessionId: string) =>
			`${siteId.toLowerCase()}/${sessionId.toLowerCase()}`;
		const kindOf = (
			event: NewEvent,
			stored: ReadonlyMap<string, EventKind>,
		): EventKind => {
			if (event.sessionId === undefined || event.sessionId === null) {
				return event.kind ?? "person";
			}
			// An event may name a session it does not carry (`NewEvent.session`
			// is optional), so its batch may upsert no row for it, and there may
			// be no row at all, because nothing ties an event to a session row.
			// Its stored row of the same site is read then (`readKinds`). With no
			// such row the event keeps its own kind, which is what the column's
			// default gave it before #249.
			return (
				stored.get(keyOf(event.siteId, event.sessionId)) ??
				event.kind ??
				"person"
			);
		};
		/**
		 * The kinds of the sessions that events of the batch name and that the
		 * upsert did not return, read from their stored rows of the same site.
		 * A read takes no lock, so a writer that carries no session never waits
		 * on the session's row (#282, `page-request-flip-race.itest.ts`). Ingest
		 * and the demo seed always carry the session, and make no read here.
		 */
		const readKinds = async (
			trx: Transaction<EventDatabase>,
			kinds: Map<string, EventKind>,
		): Promise<void> => {
			const missing = new Set<string>();
			for (const event of stored) {
				const id = event.sessionId;
				if (id === undefined || id === null) continue;
				if (!kinds.has(keyOf(event.siteId, id))) missing.add(id);
			}
			if (missing.size === 0) return;
			const found = await trx
				.selectFrom("sessions")
				.select(["id", "site_id", "kind"])
				.where("id", "in", [...missing])
				.execute();
			for (const row of found) kinds.set(keyOf(row.site_id, row.id), row.kind);
		};
		const rowOf = (
			event: NewEvent,
			stored: ReadonlyMap<string, EventKind>,
		) => ({
			received_at: event.receivedAt,
			site_id: event.siteId,
			type: event.type,
			name: event.name,
			// One bound JSON text. A key or a value never becomes SQL.
			properties: JSON.stringify(event.properties),
			hostname: event.hostname ?? null,
			path: event.path ?? null,
			params: JSON.stringify(event.params ?? {}),
			has_click_id: event.hasClickId ?? false,
			visitor_id: event.visitorId ?? null,
			session_id: event.sessionId ?? null,
			kind: kindOf(event, stored),
			...(event.declaredBot !== undefined
				? { declared_bot: event.declaredBot }
				: {}),
			// `origin` and `user_id` are left to their defaults, `browser` and
			// null, so this statement still fits the table of a migration before
			// 0014. A server event is written by `insertServerEvents` only. A page
			// request a site's server reported (#89) names its origin, and a row
			// without the key gets the default in the same statement.
			...(event.origin === "request" ? { origin: "request" as const } : {}),
		});
		// A page view of the script that takes the place of its session's page
		// request (#89) turns that row into its own, after the rows of this
		// batch are in. The buffer writes in the order events were accepted and
		// one batch at a time, so the request row, which came first, is in this
		// batch or in one written before. A request row that was never stored
		// (refused alone, or dropped by a full buffer) leaves nothing to turn,
		// and the script's page view is written as a row of its own.
		const replacing = events.filter(
			(event) => event.replacesRequest === true && event.latestOnly !== true,
		);
		// A matched report of the server writes no row and only raises the time
		// of its kind, below.
		const stored = events.filter((event) => event.latestOnly !== true);
		const inserted = stored.filter((event) => event.replacesRequest !== true);
		try {
			// Sessions first, so an event never points at a row that is not there.
			const kinds = new Map<string, EventKind>();
			if (sessions.size > 0) {
				const overrides = await batchOverrides(
					trx,
					"visitor",
					[...sessions.values()].map((s) => ({
						siteId: s.siteId,
						actor: s.visitorId.toString("hex"),
					})),
				);
				const upserted = await trx
					.insertInto("sessions")
					.values(
						[...sessions.values()]
							.sort((a, b) => (a.id < b.id ? -1 : 1))
							.map(covering)
							.map((session) => ({
								id: session.id,
								site_id: session.siteId,
								visitor_id: session.visitorId,
								started_at: session.startedAt,
								last_activity_at: session.lastActivityAt,
								entry_page: session.entryPage,
								exit_page: session.exitPage,
								pageviews: session.pageviews,
								events: session.events,
								duration_seconds: sessionDurationSeconds(session),
								bounce: isBounce(session),
								// The label is written with the row and never updated.
								channel: session.source?.channel ?? null,
								source: session.source?.source ?? null,
								referrer_host: session.source?.referrerHost ?? null,
								utm_source: session.source?.utmSource ?? null,
								utm_medium: session.source?.utmMedium ?? null,
								utm_campaign: session.source?.utmCampaign ?? null,
								utm_term: session.source?.utmTerm ?? null,
								utm_content: session.source?.utmContent ?? null,
								landing_page: session.source?.landingPage ?? null,
								rules_version: session.source?.rulesVersion ?? null,
								device: session.agent?.device ?? "unknown",
								browser: session.agent?.browser ?? "unknown",
								browser_major: session.agent?.browserMajor ?? null,
								os: session.agent?.os ?? "unknown",
								os_major: session.agent?.osMajor ?? null,
								country: session.country ?? null,
								// Written when the row is made and never changed by this
								// statement (#249). A change of kind is its own transaction.
								kind:
									overrides.get(visitorKey(session)) ??
									session.kind ??
									"person",
								underlying_kind: overrides.has(visitorKey(session))
									? (session.kind ?? "person")
									: null,
								automation: evidence.get(session.id) ?? 0,
								bot_version: scoring.has(session.id) ? VERSION : null,
								...(session.demoAutomation &&
									session.kind === "bot" && {
										bot_reasons: [
											"This synthetic session demonstrates a sign of automation.",
										],
									}),
								saw_script: scripts.has(session.id),
							})),
					)
					.onConflict((conflict) =>
						conflict.column("id").doUpdateSet(() => {
							// Absolute values. A row already holding more events is
							// left as it is, except for its span.
							const newer = <T>(column: string) =>
								sql<T>`case when sessions.events <= excluded.events then excluded.${sql.ref(column)} else sessions.${sql.ref(column)} end`;
							// The span only ever grows, whichever state knows more,
							// so the row covers every event written for it.
							const start = sql<Date>`least(sessions.started_at, excluded.started_at)`;
							const last = sql<Date>`greatest(sessions.last_activity_at, excluded.last_activity_at)`;
							return {
								started_at: start,
								automation: sql<number>`sessions.automation | excluded.automation`,
								saw_script: sql<boolean>`sessions.saw_script or excluded.saw_script`,
								last_activity_at: last,
								duration_seconds: sql<number>`floor(extract(epoch from (${last} - ${start})))::integer`,
								entry_page: newer<string | null>("entry_page"),
								exit_page: newer<string | null>("exit_page"),
								pageviews: newer<number>("pageviews"),
								events: newer<number>("events"),
								bounce: newer<boolean>("bounce"),
							};
						}),
					)
					.returning([
						"id",
						"site_id",
						"kind",
						"pageviews",
						"automation",
						"bot_version",
						"bot_protected",
						"underlying_kind",
						"last_activity_at",
					])
					.execute();
				for (const row of upserted) {
					const thresholds = scoring.get(row.id);
					if (thresholds) {
						// No possible pair below the smallest page threshold unless
						// the browser reported automation and the visitor started a burst.
						const t = { ...RULES, ...thresholds };
						if (
							(row.underlying_kind ?? row.kind) !== "person" ||
							row.bot_protected ||
							row.bot_version === null ||
							row.last_activity_at < openSince ||
							(!row.automation &&
								row.pageviews <
									Math.min(t.speed, t.regular, t.breadth, t.script_free))
						)
							scoring.delete(row.id);
					}
					kinds.set(keyOf(row.site_id, row.id), row.kind);
				}
			}
			await readKinds(trx, kinds);
			const rows = inserted.map((event) => rowOf(event, kinds));
			let written = 0;
			if (rows.length > 0) {
				if (admission) {
					await admission.stage(inserted);
					admission.remaining -= inserted.length;
				}
				const result = await trx
					.insertInto("events")
					.values(rows)
					.executeTakeFirstOrThrow();
				written += Number(result.numInsertedOrUpdatedRows);
			}
			// The page views still to place. A page view that turned nothing is
			// tried once more in a new statement. At read committed that one
			// sees what another writer committed meanwhile, so of two writers
			// that picked one row the one that waited takes a request row that
			// is left. Only one more try, so three writers at once can still
			// count a page twice (#282, `page-request-flip-race.itest.ts`). In
			// one process the second statement runs only when a page view's
			// request row was never stored.
			let left = replacing;
			for (let pass = 0; pass < 2 && left.length > 0; pass++) {
				// One statement for the batch on each try. Each page view is a key of its site,
				// time, session and page. The n-th key of the batch with the same
				// four values takes the n-th row that has them, so two page views
				// of the batch that name the same request never turn one row twice,
				// and each turns at most one. The time is in the outer condition,
				// as the partition key, so the planner keeps only the partitions of
				// those times (the review of #271, `page-request-flip-plan.itest.ts`).
				// The origin is in the outer condition too. A writer that waited on
				// another's lock checks the row again against that condition alone,
				// and must not turn a row the other turned (#282,
				// `page-request-flip-race.itest.ts`).
				const ats = left.map((event) => event.receivedAt.toISOString());
				const turned = await sql<{ ord: number }>`
						with keys as (
							select k.site_id, k.at, k.session_id, k.path, k.ord,
								row_number() over (
									partition by k.site_id, k.at, k.session_id, k.path
									order by k.ord) as nth
							from unnest(
								${left.map((event) => event.siteId)}::uuid[],
								${ats}::timestamptz[],
								${left.map((event) => event.sessionId ?? null)}::uuid[],
								${left.map((event) => event.path ?? null)}::text[],
								${left.map((_, ord) => ord)}::int[])
								as k(site_id, at, session_id, path, ord)
						),
						found as (
							select r.received_at, r.id, r.site_id, r.session_id, r.path,
								row_number() over (
									partition by r.site_id, r.received_at, r.session_id, r.path
									order by r.id) as nth
							from events r
							where r.received_at = any(${ats}::timestamptz[])
								and r.origin = 'request'
								and r.site_id = any(${left.map((event) => event.siteId)}::uuid[])
						),
						picked as (
							select f.received_at, f.id, k.ord
							from keys k
							join found f on f.site_id = k.site_id
								and f.received_at = k.at
								and f.session_id = k.session_id
								and f.path is not distinct from k.path
								and f.nth = k.nth
						)
						update events e set origin = 'browser'
						from picked p
						where e.received_at = any(${ats}::timestamptz[])
							and e.received_at = p.received_at
							and e.id = p.id
							and e.origin = 'request'
						returning p.ord`.execute(trx);
				const done = new Set(turned.rows.map((row) => Number(row.ord)));
				if (admission && done.size) {
					await admission.replaced(left.filter((_, ord) => done.has(ord)));
				}
				written += done.size;
				left = left.filter((_, ord) => !done.has(ord));
			}
			const unmatched = left;
			if (unmatched.length > 0) {
				if (admission) {
					await admission.stage(unmatched);
					admission.remaining -= unmatched.length;
				}
				const result = await trx
					.insertInto("events")
					.values(unmatched.map((event) => rowOf(event, kinds)))
					.executeTakeFirstOrThrow();
				written += Number(result.numInsertedOrUpdatedRows);
			}
			// The upserts hold all candidate rows in UUID order. Read the
			// events only after request replacement, before any other locks.
			for (const [id, kind] of forced) {
				const session = sessions.get(id);
				if (!session) continue;
				scoring.delete(id);
				await changeSessionKind(
					trx,
					session.siteId,
					id,
					kind,
					kind === "bot"
						? ["A site traffic rule marked this session as a bot."]
						: [],
					session.visitorId,
					true,
				);
			}
			if (scoring.size) await scoreSessions(trx, scoring);
			await writeRegister(trx, stored);
			// The browser timestamp also tells session scoring that real
			// tracking runs here. A declared crawler cannot establish that.
			await raiseLatest(
				trx,
				events
					.filter((event) => event.declaredBot === undefined)
					.map((event) => ({
						siteId: event.siteId,
						// What the row is written as. This statement writes only
						// `request`, and leaves every other row to the column's default,
						// `browser`, whatever origin a caller passed. The script's page
						// view that took a request row's place is a browser event, and
						// the request's own time was raised when it was written.
						origin:
							event.origin === "request" && event.replacesRequest !== true
								? ("request" as const)
								: ("browser" as const),
						at: event.receivedAt,
					})),
			);
			return { inserted: written };
		} catch (error) {
			const code = dataRefusalCode(error);
			if (code !== null) throw new DataRefusedError(code);
			throw error;
		}
	}

	async insertServerEvents(
		events: NewServerEvent[],
		now: Date,
		judge?: ServerEventJudge,
	): Promise<ServerWriteResult> {
		if (events.length === 0) {
			return { inserted: 0, duplicates: 0, refused: 0, written: [] };
		}
		const stale = new Date(now.getTime() - IDEMPOTENCY_KEY_TTL_MS);
		const thisMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
		try {
			return await this.db.transaction().execute(async (trx) => {
				const hash = this.hash;
				const admission = await this.admit(trx, events);
				let usageRefused = 0;
				if (hash) await guardWrites(trx);
				const denied = hash
					? await blocked(trx, hash, events)
					: new Set<number>();
				const excludedSites: string[] = [];
				// A key stored less than 48 hours ago stops its event. An older one
				// is taken over and counts as new. Two senders with one key at once
				// wait for each other on the primary key, and one of them writes.
				// The keys and the sites are bound as two arrays, never as SQL.
				// They are inserted in one fixed order, by site and then key, so two
				// writers with the same keys lock them in the same order and one
				// waits for the other instead of each waiting for the other, which
				// Postgres would end with a deadlock error.
				const ordered = events
					.filter((_, i) => !admission?.replay.has(i))
					.map((e) => ({ site: e.siteId.toLowerCase(), key: e.idempotencyKey }))
					.sort((x, y) =>
						x.site !== y.site
							? x.site < y.site
								? -1
								: 1
							: x.key < y.key
								? -1
								: x.key > y.key
									? 1
									: 0,
					);
				const claimed = await sql<{ site_id: string; key: string }>`
					insert into server_event_keys (site_id, key, stored_at)
					select k.site_id, k.key, ${now}::timestamptz
					from unnest(${ordered.map((e) => e.site)}::uuid[], ${ordered.map((e) => e.key)}::text[])
						with ordinality as k(site_id, key, n)
					order by k.n
					on conflict (site_id, key) do update
						set stored_at = excluded.stored_at
						where server_event_keys.stored_at < ${stale}::timestamptz
					returning site_id, key`.execute(trx);
				const fresh = new Set(
					claimed.rows.map((row) => `${row.site_id}\n${row.key}`),
				);
				// Each event whose key is new here is judged (#196), in order and
				// with nothing awaited between, and a duplicate never is.
				const written: number[] = [];
				const kept: NewServerEvent[] = [];
				const released: { site: string; key: string }[] = [];
				for (const [place, event] of events.entries()) {
					if (admission?.replay.has(place)) continue;
					const site = event.siteId.toLowerCase();
					if (!fresh.has(`${site}\n${event.idempotencyKey}`)) continue;
					if (denied.has(place)) {
						excludedSites.push(site);
						released.push({ site, key: event.idempotencyKey });
						continue;
					}
					if (admission && kept.length >= admission.remaining) {
						usageRefused++;
						released.push({ site, key: event.idempotencyKey });
						continue;
					}
					const judged = judge === undefined ? event : judge(event);
					if (judged === null) {
						released.push({ site, key: event.idempotencyKey });
						continue;
					}
					written.push(place);
					kept.push(judged);
				}
				if (released.length > 0) {
					// A refused event keeps no key, so a retry is judged again. The
					// rows were claimed by this transaction, so this waits on nothing.
					await sql`
						delete from server_event_keys k
						using unnest(${released.map((e) => e.site)}::uuid[], ${released.map((e) => e.key)}::text[])
							as r(site_id, key)
						where k.site_id = r.site_id and k.key = r.key`.execute(trx);
				}
				const refused = released.length;
				if (admission && usageRefused) await admission.refused(usageRefused);
				if (kept.length === 0) {
					return {
						inserted: 0,
						duplicates: events.length - refused,
						...(excludedSites.length ? { excludedSites } : {}),
						...(usageRefused ? { usageRefused } : {}),
						refused,
						written,
					};
				}
				// A time kept from the client can fall in the month before. That
				// month has a partition unless the install is younger than it, and
				// then the event is written at the server's time rather than land in
				// the default partition, where a row is a stray.
				const earlier = new Set(
					kept
						.filter((event) => event.receivedAt.getTime() < thisMonth)
						.map((event) =>
							partitionName(
								new Date(
									Date.UTC(
										event.receivedAt.getUTCFullYear(),
										event.receivedAt.getUTCMonth(),
										1,
									),
								),
							),
						),
				);
				let present = new Set<string>();
				if (earlier.size > 0) {
					const found = await sql<{ name: string }>`
						select c.relname as name
						from pg_inherits i
						join pg_class c on c.oid = i.inhrelid
						where i.inhparent = 'events'::regclass
							and c.relname = any(${[...earlier]}::text[])`.execute(trx);
					present = new Set(found.rows.map((row) => row.name));
				}
				const timeOf = (at: Date) => {
					if (at.getTime() >= thisMonth) return at;
					const month = new Date(
						Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1),
					);
					return present.has(partitionName(month)) ? at : now;
				};
				const overrides = await batchOverrides(
					trx,
					"user",
					kept.map((e) => ({ siteId: e.siteId, actor: e.userId })),
				);
				if (admission)
					await admission.stage(
						written.map((i) => events[i] as NewServerEvent),
					);
				const result = await trx
					.insertInto("events")
					.values(
						kept.map((event) => ({
							received_at: timeOf(event.receivedAt),
							site_id: event.siteId,
							type: event.type,
							name: event.name,
							properties: JSON.stringify(event.properties),
							hostname: event.hostname ?? null,
							path: event.path ?? null,
							params: JSON.stringify(event.params ?? {}),
							has_click_id: event.hasClickId ?? false,
							// A server event is no visit, whatever the caller passed.
							visitor_id: null,
							session_id: null,
							kind: overrides.get(serverKey(event)) ?? event.kind ?? "person",
							underlying_kind: overrides.has(serverKey(event))
								? (event.kind ?? "person")
								: null,
							origin: "server" as const,
							user_id: event.userId,
						})),
					)
					.executeTakeFirstOrThrow();
				await writeRegister(
					trx,
					kept.map((event) => ({
						...event,
						receivedAt: timeOf(event.receivedAt),
					})),
				);
				await raiseLatest(
					trx,
					kept.map((event) => ({
						siteId: event.siteId,
						origin: "server" as const,
						at: timeOf(event.receivedAt),
					})),
				);
				const inserted = Number(result.numInsertedOrUpdatedRows);
				return {
					inserted,
					duplicates: events.length - inserted - refused,
					...(excludedSites.length ? { excludedSites } : {}),
					...(usageRefused ? { usageRefused } : {}),
					refused,
					written,
				};
			});
		} catch (error) {
			const code = dataRefusalCode(error);
			if (code !== null) throw new DataRefusedError(code);
			throw error;
		}
	}

	async readRegister(siteId: string): Promise<StoredRegister> {
		// One statement, so it reads one state of both tables.
		const { rows } = await sql<{ kind: "name" | "key"; text: string }>`
			select 'name' as kind, name as text from event_names where site_id = ${siteId}
			union all
			select 'key' as kind, key as text from property_keys where site_id = ${siteId}`.execute(
			this.db,
		);
		return {
			names: rows.filter((row) => row.kind === "name").map((row) => row.text),
			keys: rows.filter((row) => row.kind === "key").map((row) => row.text),
		};
	}

	async deleteServerEventKeysBefore(before: Date): Promise<number> {
		const result = await this.db
			.deleteFrom("server_event_keys")
			.where("stored_at", "<", before)
			.executeTakeFirst();
		return Number(result.numDeletedRows);
	}

	async getOrCreateSalt(day: string, fresh: Buffer): Promise<Buffer> {
		await this.db
			.insertInto("visitor_salts")
			.values({ day, salt: fresh })
			.onConflict((conflict) => conflict.column("day").doNothing())
			.execute();
		const row = await this.db
			.selectFrom("visitor_salts")
			.select("salt")
			.where("day", "=", day)
			.executeTakeFirstOrThrow();
		return row.salt;
	}

	async findSalt(day: string): Promise<Buffer | null> {
		const row = await this.db
			.selectFrom("visitor_salts")
			.select("salt")
			.where("day", "=", day)
			.executeTakeFirst();
		return row?.salt ?? null;
	}

	async deleteExpiredVisitors(at: Date) {
		await sql`delete from actor_blocks where expires_at<=${at}`.execute(
			this.db,
		);
		await sql`delete from persistent_visitors where expires_at<=${at}`.execute(
			this.db,
		);
	}
	async purge(at: Date, beforeCommit?: () => Promise<void>): Promise<void> {
		await this.db.transaction().execute(async (trx) => {
			await purgeHistory(trx, at);
			await beforeCommit?.();
		});
	}
	async deleteSaltsBefore(day: string, source?: "resolver"): Promise<number> {
		// The resolver rotates on event time. A fast server must never
		// remove salts still in use by another server on database time.
		const cutoff =
			source === "resolver"
				? sql<string>`least(${day}::date, (statement_timestamp() at time zone 'UTC')::date - 1)`
				: day;
		const result = await this.db
			.deleteFrom("visitor_salts")
			.where("day", "<", cutoff)
			.executeTakeFirst();
		return Number(result.numDeletedRows);
	}

	async findOpenSession(
		siteId: string,
		visitorIds: Buffer[],
		notBefore: Date,
	): Promise<FoundSession | null> {
		if (visitorIds.length === 0) return null;
		const row = await this.db
			.selectFrom("sessions")
			.selectAll()
			// Whether the session has a link (#79). The resolver never continues
			// a linked session from the table.
			.select(sessionLinkedSql("sessions").as("linked"))
			.where("site_id", "=", siteId)
			.where("visitor_id", "in", visitorIds)
			.where("last_activity_at", ">=", notBefore)
			.orderBy("last_activity_at", "desc")
			.limit(1)
			.executeTakeFirst();
		if (row === undefined) return null;
		return {
			id: row.id,
			siteId: row.site_id,
			visitorId: row.visitor_id,
			startedAt: row.started_at,
			lastActivityAt: row.last_activity_at,
			entryPage: row.entry_page,
			exitPage: row.exit_page,
			pageviews: row.pageviews,
			events: row.events,
			kind: row.kind,
			linked: row.linked === true,
			country: row.country,
			agent: {
				device: row.device,
				browser: row.browser,
				browserMajor: row.browser_major,
				os: row.os,
				osMajor: row.os_major,
			},
			source:
				row.channel === null || row.rules_version === null
					? null
					: {
							channel: row.channel as Channel,
							source: row.source,
							referrerHost: row.referrer_host,
							utmSource: row.utm_source,
							utmMedium: row.utm_medium,
							utmCampaign: row.utm_campaign,
							utmTerm: row.utm_term,
							utmContent: row.utm_content,
							landingPage: row.landing_page,
							rulesVersion: row.rules_version,
						},
		};
	}

	async linkSession(input: SessionLinkInput): Promise<StoreLinkOutcome> {
		return this.db.transaction().execute(async (trx) => {
			if (this.hash) {
				await guardWrites(trx);
				if ((await blocked(trx, this.hash, [input])).size)
					return { outcome: "refused", reason: "session_not_stored" } as const;
			}
			return applyLink(trx, input);
		});
	}

	/**
	 * One transaction for the traits of one identify (#178). A row is the latest
	 * value of one key for one user on one site. A backend trait replaces any
	 * row. A browser trait replaces only a row that came from the browser, so
	 * what the site's backend said is never overwritten by what a visitor
	 * sent. A value equal to the stored one still moves `updated_at`.
	 */
	async writeTraits(input: TraitWrite) {
		const none = { notAllowed: 0, email: 0 };
		if (input.traits.length === 0) return none;
		return this.db.transaction().execute(async (trx) => {
			if (this.hash) {
				await guardWrites(trx);
				if ((await blocked(trx, this.hash, [input])).size) return none;
			}
			// An identify can finish after the operator has disabled a trait
			// and removed its history. Check the current policy under lock.
			const policy = await traitPolicy(trx, input.siteId, false);
			const { kept, notAllowed, email } = judgeTraits(
				Object.fromEntries(input.traits.map((t) => [t.key, t.value])),
				policy,
			);
			if (!kept.length) return { notAllowed, email };
			await trx
				.insertInto("user_traits")
				.values(
					kept.map((trait) => ({
						site_id: input.siteId,
						user_id: input.userId,
						key: trait.key,
						value: trait.value,
						source: input.source,
						updated_at: input.at,
					})),
				)
				.onConflict((conflict) =>
					conflict
						.columns(["site_id", "user_id", "key"])
						.doUpdateSet((eb) => ({
							value: eb.ref("excluded.value"),
							source: eb.ref("excluded.source"),
							updated_at: eb.ref("excluded.updated_at"),
						}))
						// A backend value always replaces a browser one, a browser value
						// never replaces a backend one, and between two of one source
						// the later wins, so a write that comes late rolls nothing back.
						.where((eb) =>
							eb.or([
								eb.and([
									eb("excluded.source", "=", "backend"),
									eb("user_traits.source", "=", "browser"),
								]),
								eb.and([
									eb("excluded.source", "=", eb.ref("user_traits.source")),
									eb(
										"excluded.updated_at",
										">=",
										eb.ref("user_traits.updated_at"),
									),
								]),
							]),
						),
				)
				.execute();
			return { notAllowed, email };
		});
	}

	async pruneTraits(siteId: string): Promise<number> {
		return this.db.transaction().execute(async (trx) => {
			const policy = await traitPolicy(trx, siteId, true);
			const allowed = new Set(policy.trait_keys);
			// Walk the primary key in bounded batches. Reuse the journey's
			// Unicode-aware email check, including fullwidth punctuation.
			let removed = 0;
			let after = sql<boolean>`true`;
			for (;;) {
				const batch = await trx
					.selectFrom("user_traits")
					.select(["user_id", "key", "value"])
					.where("site_id", "=", siteId)
					.where(after)
					.orderBy("user_id")
					.orderBy("key")
					.limit(500)
					.execute();
				const last = batch.at(-1);
				if (!last) return removed;
				after = sql<boolean>`(user_id,key)>(${last.user_id},${last.key})`;
				const hidden = batch.filter(
					(row) =>
						!allowed.has(row.key) ||
						(!policy.traits_allow_email && holdsEmailAddress(row.value)),
				);
				if (!hidden.length) continue;
				const deleted =
					await sql`delete from user_traits where site_id=${siteId}::uuid and (user_id,key) in (
                    select * from unnest(${hidden.map((row) => row.user_id)}::text[],${hidden.map((row) => row.key)}::text[])
                )`.execute(trx);
				removed += Number(deleted.numAffectedRows);
			}
		});
	}

	eventActors(query: ActorQuery): Promise<EventActor[]> {
		return this.readOnly(async (trx) => {
			const rows = await trx
				.selectFrom("events as e")
				.select([
					"e.id",
					"e.received_at",
					"e.origin",
					"e.session_id",
					"e.visitor_id",
				])
				.select(actorUserSql("e").as("actor_user"))
				.where("e.site_id", "=", query.siteId)
				.where("e.received_at", ">=", query.from)
				.where("e.received_at", "<", query.to)
				.orderBy("e.received_at")
				.orderBy("e.id")
				.limit(MAX_ACTOR_ROWS)
				.execute();
			return rows.map((row) => ({
				id: row.id,
				receivedAt: row.received_at,
				origin: row.origin,
				sessionId: row.session_id,
				actor:
					row.actor_user !== null
						? { type: "user" as const, userId: row.actor_user }
						: row.visitor_id !== null
							? { type: "visitor" as const, visitorId: row.visitor_id }
							: null,
			}));
		});
	}

	listActors(query: ActorListQuery): Promise<ActorListResult> {
		return this.readOnly((trx) => runActors(trx, query));
	}

	countJudgedEvents(query: {
		siteId: string;
		from: Date;
		to: Date;
	}): Promise<{ judged: number; browser: number; declared: number }> {
		// The count over the site and the time, minus the count of server
		// events, rather than one count with a filter on `origin` (recheck of
		// #114). `origin` is in no index, so a filter on it reads every row of
		// the range from the table, about 29,500 buffers a call for the largest
		// site of 2 million demo events. Each half here is an index-only scan,
		// the first on `events_site_time_cover` and the second on the partial
		// index of server events, `events_site_server_time`, and gives the same
		// count. `judged-count-plan.itest.ts` holds the plan.
		//
		// What it counts is every origin but `server`, because a rule judges
		// every event that came from a browser and never one the site's backend
		// sent. When a third origin joins, such as `request` for the page
		// requests a backend reports (#89), whose events the rules judge too,
		// it is counted here with no change, and the subtraction stays exact as
		// long as `server` keeps its partial index.
		//
		// The browser's own count (#273) is the same total minus the server
		// events and minus the reported requests, the third count an
		// index-only scan on the partial index of reported requests,
		// `events_site_request_time`. It is exact because the table's check
		// allows only `browser`, `server` and `request`. All three counts are
		// one statement, so one snapshot. Each names the site and a range of
		// `received_at` and nothing else, so it leans on the order of an
		// index's columns no more than the count before it did: a column put
		// between the two, such as the `kind` of #300, changes how much of
		// the index a scan reads and not the answer.
		return this.readOnly(async (trx) => {
			// Retained declared bots are already in the first three counts.
			// Count their overlap in this snapshot too. The partial index
			// from 0065 avoids a heap read to check the label.
			const range = (origin: "server" | "request" | "declared" | null) => sql`
				select count(*) from events
				where site_id = ${query.siteId}::uuid
					and received_at >= ${query.from.toISOString()}::timestamptz
					and received_at < ${query.to.toISOString()}::timestamptz
					${origin === "declared" ? sql`and declared_bot is not null` : origin === null ? sql`` : sql`and origin = ${origin}`}`;
			const found = await sql<{
				every: string;
				server: string;
				request: string;
				declared: string;
			}>`
				select (${range("declared")}) as declared, (${range(null)}) as every,
					(${range("server")}) as server,
					(${range("request")}) as request`.execute(trx);
			const row = found.rows[0];
			const every = Number(row?.every ?? 0);
			const server = Number(row?.server ?? 0);
			const request = Number(row?.request ?? 0);
			return {
				judged: every - server,
				browser: every - server - request,
				declared: Number(row?.declared ?? 0),
			};
		});
	}

	async timeSeries(query: SeriesQuery): Promise<SeriesResult> {
		const [result] = await this.timeSeriesMany([query]);
		if (result === undefined) throw new Error("A series came back empty.");
		return result;
	}

	markerComparison(
		query: import("../query/marker-comparison.js").ComparisonQuery,
	) {
		return this.readOnly((trx) => compareMarker(trx, query), "repeatable read");
	}

	timeSeriesMany(queries: SeriesQuery[]): Promise<SeriesResult[]> {
		return this.readOnly(
			async (trx) => {
				// One after the other. A transaction runs one statement at a time.
				const results: SeriesResult[] = [];
				for (const query of queries)
					results.push(
						query.history
							? await historySeries(trx, query, query.history)
							: await runSeries(trx, query),
					);
				return results;
			},
			queries.some((q) => q.history || q.conversions)
				? "repeatable read"
				: undefined,
		);
	}

	breakdown(query: BreakdownQuery): Promise<BreakdownResult> {
		const request = query.history;
		if (request)
			return this.readOnly(
				(trx) => historyBreakdown(trx, query, request),
				"repeatable read",
			);
		// Keep the numerator and its own denominator on the same snapshot.
		return this.readOnly(
			(trx) => runBreakdown(trx, query),
			query.conversionBase === undefined && !query.eventDetails
				? undefined
				: "repeatable read",
		);
	}

	/** Keep each report and its payment checks on one snapshot. A late
	 * refund or payment may commit between the two statements. */
	private readRevenue<T>(
		work: (trx: Transaction<EventDatabase>) => Promise<T>,
	): Promise<T> {
		return this.readOnly(work, "repeatable read");
	}

	/**
	 * The visitors first, through the query API's own series with the same
	 * range, zone and filters, so the number is the Overview's, then the
	 * money of the instants that series cut, in the same transaction.
	 */
	revenueTotals(query: RevenueQuery): Promise<RevenueTotalsResult> {
		return this.readRevenue(async (trx) => {
			const series = await runSeries(trx, {
				siteId: query.siteId,
				timeZone: query.timeZone,
				range: query.range,
				interval: "all",
				metrics: ["visitors"],
				filters: query.filters.map((filter) => ({
					dimension: filter.dimension,
					propertyKey: null,
					operator: filter.operator,
					values: filter.values,
				})),
			});
			const figures = await runRevenueTotals(
				trx,
				query,
				series.from,
				series.to,
			);
			return {
				from: series.from,
				to: series.to,
				visitors: series.points[0]?.values.visitors ?? 0,
				figures,
				paymentWarnings: await paymentWarnings(
					trx,
					query,
					series.from,
					series.to,
				),
				lastEventAt: series.lastEventAt,
				lastEventAtByKind: series.lastEventAtByKind,
			};
		});
	}

	/**
	 * The visitors series of the query API first, with the same range, zone,
	 * interval and filters, so its buckets and visitors are the Overview's,
	 * then the money in those buckets, in the same transaction (#285).
	 */
	revenueSeries(query: RevenueSeriesQuery): Promise<RevenueSeriesResult> {
		return this.readRevenue(async (trx) => {
			const series = await runSeries(trx, {
				siteId: query.siteId,
				timeZone: query.timeZone,
				range: query.range,
				interval: query.interval,
				metrics: ["visitors"],
				filters: query.filters.map((filter) => ({
					dimension: filter.dimension,
					propertyKey: null,
					operator: filter.operator,
					values: filter.values,
				})),
			});
			const money = await runRevenueSeries(
				trx,
				query,
				series.points.map((point) => point.start),
				series.from,
				series.to,
			);
			return {
				from: series.from,
				to: series.to,
				points: series.points.map((point, i) => {
					const figures = money[i];
					if (figures === undefined) {
						throw new Error("The money and the buckets do not line up.");
					}
					return {
						start: point.start,
						end: point.end,
						label: point.label,
						visitors: point.values.visitors ?? 0,
						figures,
					};
				}),
				paymentWarnings: await paymentWarnings(
					trx,
					query,
					series.from,
					series.to,
				),
				lastEventAt: series.lastEventAt,
				lastEventAtByKind: series.lastEventAtByKind,
			};
		});
	}

	revenueBreakdown(
		query: RevenueBreakdownQuery,
	): Promise<RevenueBreakdownResult> {
		return this.readRevenue(async (trx) => {
			const { from, to } = await resolveRange(trx, query.timeZone, query.range);
			const page = await runRevenueBreakdown(trx, query, from, to);
			const visitors = await revenueVisitors(
				trx,
				query,
				from,
				to,
				page.rows.map((row) => row.value),
			);
			return {
				from,
				to,
				...page,
				paymentWarnings: await paymentWarnings(trx, query, from, to),
				rows: page.rows.map((row) => ({
					...row,
					visitors: visitors.get(row.value) ?? 0,
				})),
				...(await latestOfSite(trx, query.siteId)),
			};
		});
	}

	/** A page of the site's revenue rows (#310), with the site's freshness. */
	listRevenueRows(query: RevenueRowsQuery): Promise<RevenueRowsResult> {
		return this.readRevenue(async (trx) => {
			const { from, to } = await resolveRange(trx, query.timeZone, query.range);
			const page = await runRevenueRows(trx, query, from, to);
			return { from, to, ...page, ...(await latestOfSite(trx, query.siteId)) };
		});
	}

	reconciliationRows(
		siteId: string,
		livemode: boolean,
		since: Date,
		until: Date,
		provider: "stripe" | "polar" = "stripe",
	): Promise<Movement[]> {
		return this.readOnly(async (trx) => {
			const result = await sql<
				Omit<Movement, "occurred_at" | "amount_minor"> & {
					occurred_at: Date;
					amount_minor: string;
				}
			>`
 select provider_object_id,type,payment_object_id,occurred_at,amount_minor::text,currency
 from revenue_events
 where site_id=${siteId}::uuid and livemode=${livemode} and provider=${provider}
 and occurred_at>=${since} and occurred_at<${until}
 order by occurred_at desc,id desc limit ${MAX_RECONCILE_ROWS + 1}`.execute(
				trx,
			);
			return result.rows.map((row) => ({
				...row,
				amount_minor: Number(row.amount_minor),
				occurred_at: row.occurred_at.toISOString(),
			}));
		});
	}

	siteActivity(query: SiteActivityQuery): Promise<SiteActivityResult> {
		return this.readOnly((trx) => runSiteActivity(trx, query));
	}

	liveVisitors(query: LiveQuery): Promise<LiveResult> {
		return this.readOnly((trx) => runLive(trx, query));
	}

	/** Use the caller's locked site transaction for the worker and the query
	 * pool for a preview. Both clocks and counts share one SQL snapshot.
	 * Shift weeks in local time and reject gaps, folds or unequal intervals.
	 * Bound each count by the threshold using the site's receipt-time index. */
	static async silenceEvidence(
		db: pg.Pool | pg.PoolClient,
		{ siteId, zone, now, minutes, threshold }: SilenceQuery,
	): Promise<SilenceEvidence> {
		const result = await db.query<SilenceEvidence>(
			`
 with local_windows as (
 select weeks,
 ($2::timestamptz at time zone $3)-make_interval(weeks=>weeks) as finish,
 ($2::timestamptz at time zone $3)-make_interval(weeks=>weeks,mins=>$4) as start_at
 from generate_series(0,2) weeks
 ), intervals as (
 select *,start_at at time zone $3 as first, finish at time zone $3 as last_at from local_windows
 )
 select (select max(at) from site_latest_events where site_id=$1
   and origin in ('browser','server','request')) as "lastEventAt",
 bool_and(last_at-first=make_interval(mins=>$4)
 and (first at time zone $3)=start_at and (last_at at time zone $3)=finish
 and (weeks<>0 or last_at=$2)
 -- Either end may occur twice. Try the UTC offsets on the adjacent days.
 and not exists(
   select 1 from (values(first,start_at),(last_at,finish)) endpoint(instant,wall)
   cross join (values(-24),(24)) offset_hours(h)
   cross join lateral (select instant+make_interval(hours=>h) as sample) samples
   cross join lateral (select sample-((sample at time zone $3)-wall) as other) alternatives
   where other<>instant and (other at time zone $3)=wall
 )
 and (weeks<>2 or exists(select 1 from events where site_id=$1 and declared_bot is null and received_at<=first))) as history,
 bool_and(weeks=0 or (select count(*) from
  (select 1 from events where site_id=$1 and declared_bot is null and received_at>=first and received_at<last_at limit $5) observed)>=$5) as expected
 from intervals`,
			[siteId, now, zone, minutes, threshold],
		);
		return (
			result.rows[0] ?? { lastEventAt: null, history: false, expected: false }
		);
	}

	searchEvidence(q: SearchEvidenceQuery) {
		return this.readOnly(
			(trx) => readSearchEvidence(trx, q),
			"repeatable read",
		);
	}
	privacyEvidence(siteId: string, now: Date) {
		return this.readOnly((trx) => readPrivacyEvidence(trx, siteId, now));
	}

	hostnameActivity(query: HostnameActivityQuery): Promise<HostnameActivity[]> {
		return this.readOnly((trx) => runHostnameActivity(trx, query));
	}

	sessionInvariants(query: SessionInvariantsQuery): Promise<SessionInvariants> {
		return this.readOnly((trx) => runSessionInvariants(trx, query));
	}

	async checkPartitions(
		now: Date,
		monthsAhead: number,
	): Promise<PartitionCheck> {
		const wanted = monthsFrom(now, monthsAhead);
		const present = await sql<{ name: string }>`
			select c.relname as name
			from pg_inherits i
			join pg_class c on c.oid = i.inhrelid
			where i.inhparent = 'events'::regclass`.execute(this.db);
		const names = new Set(present.rows.map((row) => row.name));
		const stray = await this.db
			.selectFrom("events_default")
			.select((eb) => eb.fn.countAll<string>().as("count"))
			.executeTakeFirstOrThrow();
		return {
			missingMonths: wanted
				.filter((month) => !names.has(partitionName(month)))
				.map(monthLabel),
			defaultPartitionRows: Number(stray.count),
		};
	}

	async ensurePartitions(
		from: Date,
		to: Date,
		options: {
			lockTimeoutMs?: number;
			statementTimeoutMs?: number;
			beforeCommit?: () => Promise<void>;
		} = {},
	): Promise<string[]> {
		const months = monthsBetween(from, to);
		if (months.length === 0) return [];
		return await this.db.transaction().execute(async (trx) => {
			if (options.lockTimeoutMs !== undefined) {
				// For this transaction only. A whole number of milliseconds of
				// this code's own making, because SET takes no bound parameter.
				const ms = Math.max(1, Math.floor(options.lockTimeoutMs));
				await sql.raw(`set local lock_timeout = ${ms}`).execute(trx);
			}
			if (options.statementTimeoutMs !== undefined) {
				// The wait for the lock is bounded above. Once it is held, making a
				// partition scans the default partition under it, and this bounds
				// each statement, that scan included.
				const ms = Math.max(1, Math.floor(options.statementTimeoutMs));
				await sql.raw(`set local statement_timeout = ${ms}`).execute(trx);
			}
			// Two callers at once take turns, so a partition is made once.
			await sql`select pg_advisory_xact_lock(hashtext('molted-metrics:partitions'))`.execute(
				trx,
			);
			const present = await sql<{ name: string }>`
				select c.relname as name
				from pg_inherits i
				join pg_class c on c.oid = i.inhrelid
				where i.inhparent = 'events'::regclass`.execute(trx);
			const names = new Set(present.rows.map((row) => row.name));
			const missing = months.filter(
				(month) => !names.has(partitionName(month)),
			);
			// Postgres cannot make a partition over rows that sit in the default
			// one. Find them all first, so nothing is made when any month fails.
			for (const month of missing) {
				const { from: start, to: end } = monthBounds(month);
				const stray = await sql<{ n: string }>`
					select count(*) as n from events_default
					where received_at >= ${start} and received_at < ${end}`.execute(trx);
				const rows = Number(stray.rows[0]?.n ?? 0);
				if (rows > 0)
					throw new PartitionStrayRowsError(monthLabel(month), rows);
			}
			for (const month of missing) {
				const { from: start, to: end } = monthBounds(month);
				// The name is made of digits and the bounds are ISO times of this
				// code's own making. DDL cannot take bound parameters.
				await sql
					.raw(
						`create table ${partitionName(month)} partition of events for values from ('${start.toISOString()}') to ('${end.toISOString()}')`,
					)
					.execute(trx);
			}
			await options.beforeCommit?.();
			return missing.map(monthLabel);
		});
	}

	async sitesWithEvents(siteIds: string[]): Promise<string[]> {
		if (siteIds.length === 0) return [];
		// One probe of an index that starts with the site, for each site given.
		// Written as two `exists`, Postgres hashed them and read both tables
		// whole (seen in `kinds-sweep-plan.itest.ts` for #249). The site is a
		// range of one value and the order is by the site, as
		// `runHostnameActivity` does, so only an index that starts with the
		// site gives the order, and the probe stops at the site's first row.
		const found = await sql<{ id: string }>`
			select s.id
			from unnest(${siteIds}::uuid[]) as s(id)
			where (select e.site_id from events e
					where e.site_id >= s.id and e.site_id <= s.id
					order by e.site_id limit 1) is not null
				or (select x.site_id from sessions x
					where x.site_id >= s.id and x.site_id <= s.id
					order by x.site_id limit 1) is not null`.execute(this.db);
		return found.rows.map((row) => row.id);
	}

	async deleteDemoSites(): Promise<DemoDeletion> {
		return await this.db.transaction().execute(async (trx) => {
			const demo = await sql<{ id: string }>`
				select id from sites where is_demo`.execute(trx);
			const ids = demo.rows.map((row) => row.id);
			if (ids.length === 0) {
				return {
					sites: 0,
					hostnames: 0,
					sessions: 0,
					events: 0,
					revenueEvents: 0,
				};
			}
			// Rows are deleted by site. No partition is dropped.
			const events = await trx
				.deleteFrom("events")
				.where(sql<boolean>`site_id = any(${ids}::uuid[])`)
				.executeTakeFirst();
			const sessions = await trx
				.deleteFrom("sessions")
				.where(sql<boolean>`site_id = any(${ids}::uuid[])`)
				.executeTakeFirst();
			// Revenue rows before their customers, which they reference (#14).
			const revenue = await sql`
				delete from revenue_events where site_id = any(${ids}::uuid[])`.execute(
				trx,
			);
			await sql`
				delete from customers where site_id = any(${ids}::uuid[])`.execute(trx);
			const hostnames = await sql`
				delete from site_hostnames where site_id = any(${ids}::uuid[])`.execute(
				trx,
			);
			const sites = await sql`
				delete from sites where is_demo and id = any(${ids}::uuid[])`.execute(
				trx,
			);
			return {
				sites: Number(sites.numAffectedRows ?? 0),
				hostnames: Number(hostnames.numAffectedRows ?? 0),
				sessions: Number(sessions.numDeletedRows),
				events: Number(events.numDeletedRows),
				revenueEvents: Number(revenue.numAffectedRows ?? 0),
			};
		});
	}

	funnel(query: FunnelQuery): Promise<FunnelResult> {
		return this.readOnly((trx) => runFunnel(trx, query));
	}

	purchaseTime(query: FirstPaymentQuery): Promise<PurchaseTimeResult> {
		return this.readOnly((trx) => runPurchaseTime(trx, query));
	}
	buyerPaths(query: BuyerPathsQuery): Promise<BuyerPathsResult> {
		return this.readOnly((trx) => runBuyerPaths(trx, query));
	}

	journey(query: JourneyQuery): Promise<JourneyResult> {
		return this.readOnly(async (trx) => {
			const page = await runJourney(trx, query);
			// A visitor has no traits. They belong to a user id and are never
			// joined on a visitor id.
			const traits =
				query.actor.type === "user"
					? await runUserTraits(trx, query.siteId, query.actor.userId)
					: [];
			return { ...page, traits };
		});
	}

	delete(_query: TimeRange): Promise<unknown> {
		return Promise.reject(new NotImplementedError("delete"));
	}
}

/** A single read per batch. Only the most recent 240 page views of a
 * candidate and at most 100 nearby sessions of this site and visitor.
 * Stale decisions never change on a timer or on a report read. */
async function scoreSessions(
	trx: Transaction<EventDatabase>,
	candidates: Map<string, NonNullable<NewEvent["scoring"]>>,
) {
	const { rows } = await sql<{
		id: string;
		site_id: string;
		automation: number;
		requests_only: boolean;
		runs_script: boolean;
		sessions: number;
		pages: { at: number; path: string | null }[];
	}>`
		select s.id, s.site_id, s.automation, not s.saw_script as requests_only,
			exists(select 1 from site_latest_events l
				where l.site_id = s.site_id and l.origin = 'browser') as runs_script,
			(select count(*)::int from (
				select 1 from sessions x
				where x.site_id = s.site_id and x.visitor_id = s.visitor_id
					and x.last_activity_at >= s.started_at - interval '10 minutes'
					and x.started_at between s.started_at - interval '10 minutes' and s.started_at
				limit 100
			) hits) as sessions,
			coalesce((select json_agg(p order by p.at, p.id) from (
				select (extract(epoch from e.received_at)*1000)::bigint as at, e.path, e.id
				from events e
				where e.site_id = s.site_id and e.visitor_id = s.visitor_id and e.session_id = s.id
					and e.received_at between s.started_at and s.last_activity_at
					and e.type = 'pageview'
				order by e.received_at desc, e.id desc
				limit 240
			) p), '[]'::json) as pages
		from sessions s where s.id = any(${[...candidates.keys()]}::uuid[])`.execute(
		trx,
	);
	for (const row of rows) {
		const reasons = judge(
			{
				automation: row.automation,
				requestsOnly: row.requests_only,
				runsScript: row.runs_script,
				sessions: row.sessions,
				pages: row.pages,
			},
			candidates.get(row.id) ?? {},
		);
		if (reasons.length)
			await changeSessionKind(
				trx,
				row.site_id,
				row.id,
				"bot",
				sentences(reasons),
			);
	}
}
