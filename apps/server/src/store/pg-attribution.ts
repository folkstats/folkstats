import { ACTOR_KINDS } from "@folkstats/core";
import { type QueryExecutorProvider, sql } from "kysely";
import type { Channel } from "../sources/channels.js";
import {
	linkedSessionIdsSql,
	sessionUserSql,
	visitorSharedNowSql,
} from "./pg-identity.js";
import type { CheckoutSession, Touch } from "./revenue-store.js";

/**
 * The reads of sessions that attribute money (#18), and of the earliest event
 * of a site, which decides money that came before install (#24). This is the
 * only module outside the event store that names the sessions table or the
 * events table, and it reads them only, inside the revenue store's
 * transaction. The link tables are read through `pg-identity.ts`. See
 * "Joining money to an account" and "Money that arrives before its story" in
 * docs/architecture.md.
 *
 * Nothing here joins on a visitor id. A user's sessions are found through
 * the user's links, and a checkout session through its own id, checked
 * against the visitor id the sender named. A visitor id marked as shared
 * never resolves money.
 */

/** What the attribution needs to know about one stored session. */
export interface SessionFacts {
	/** The user the session is linked to, or null. */
	user: string | null;
	/** Whether the session's visitor id is marked as shared. */
	shared: boolean;
}

interface FactsRow {
	id: string;
	visitor_id: Buffer;
	started_at: Date;
	last_activity_at: Date;
	user_id: string | null;
	shared: boolean;
}

async function facts(
	db: QueryExecutorProvider,
	siteId: string,
	sessionId: string,
	visitorHex: string | null,
): Promise<FactsRow | undefined> {
	const visitor =
		visitorHex === null
			? sql``
			: sql` and s.visitor_id = decode(${visitorHex}, 'hex')`;
	const { rows } = await sql<FactsRow>`
		select s.id, s.visitor_id, s.started_at, s.last_activity_at,
			${sessionUserSql(siteId, sql`s.id`)} as user_id,
			${visitorSharedNowSql(siteId, sql`s.visitor_id`)} as shared
		from sessions s
		where s.site_id = ${siteId}::uuid and s.id = ${sessionId}::uuid${visitor}`.execute(
		db,
	);
	return rows[0];
}

/**
 * The checkout session that explicit ids name, or null. The ids count when
 * they name a stored session of this site under that visitor id whose
 * visitor id is not marked as shared, however old the session is, because
 * they were handed over at checkout and name the session the purchase was
 * made in. Whether the session may also be linked to a user is the route's
 * decision, by the time the server received the money. The ids are checked
 * by the schema before they reach here, so both are bound as plain text.
 */
export async function findCheckoutSession(
	db: QueryExecutorProvider,
	siteId: string,
	ids: { visitorId: string; sessionId: string },
): Promise<CheckoutSession | null> {
	const row = await facts(db, siteId, ids.sessionId, ids.visitorId);
	if (row === undefined || row.shared) return null;
	return {
		id: row.id,
		visitorId: row.visitor_id,
		startedAt: row.started_at,
		lastActivityAt: row.last_activity_at,
	};
}

/**
 * A session a first invoice held aside (#277), as the checkout session of
 * the fill that ends the hold, or null. Its ids were checked against its
 * visitor id when the invoice was written, so it is read by its id in this
 * site, and its visitor id must still not be marked as shared. This is the
 * session the row resolves on, and the one a payment links, as when the
 * checkout came first and the invoice's own ids named it.
 */
export async function findHeldSession(
	db: QueryExecutorProvider,
	siteId: string,
	sessionId: string,
): Promise<CheckoutSession | null> {
	const row = await facts(db, siteId, sessionId, null);
	if (row === undefined || row.shared) return null;
	return {
		id: row.id,
		visitorId: row.visitor_id,
		startedAt: row.started_at,
		lastActivityAt: row.last_activity_at,
	};
}

/** The link and the shared mark of one stored session of a site, or null. */
export async function sessionFacts(
	db: QueryExecutorProvider,
	siteId: string,
	sessionId: string,
): Promise<SessionFacts | null> {
	const row = await facts(db, siteId, sessionId, null);
	return row === undefined ? null : { user: row.user_id, shared: row.shared };
}

interface TouchRow {
	which: "first" | "last";
	id: string;
	channel: Channel;
	source: string | null;
	utm_campaign: string | null;
	landing_page: string | null;
}

export interface TouchQuery {
	siteId: string;
	/** The account whose linked sessions count, or null. */
	userId: string | null;
	/** A checkout session that counts besides the account's, or null. */
	sessionId: string | null;
	/** When the money moved. A session that started after it never counts. */
	at: Date;
	/** How many days before `at` a session may start and be the last touch. */
	lookbackDays: number;
}

/**
 * The first touch and the last touch of money (#18), from the sessions of the
 * account and the checkout session, those that have a label and started at
 * or before the money.
 *
 * - First touch: the earliest of them, whatever its channel.
 * - Last touch: the latest that is not Direct among those that started in
 *   the window, else the latest Direct one in it. Null when the window holds
 *   none, and the caller then falls back to Direct with no session.
 *
 * Ties on the time are broken by the session id, so one fixture always gives
 * one answer.
 */
/** The sessions that count for money, the account's linked ones and the checkout session. */
function countingSql(query: Omit<TouchQuery, "lookbackDays">) {
	const mine =
		query.userId === null
			? sql`false`
			: sql`s.id in (${linkedSessionIdsSql(query.siteId, sql`${query.userId}::text`)})`;
	const checkout =
		query.sessionId === null
			? sql`false`
			: sql`s.id = ${query.sessionId}::uuid`;
	return sql`s.site_id = ${query.siteId}::uuid
		and s.started_at <= ${query.at}::timestamptz
		and (${mine} or ${checkout})`;
}

export async function touchesOf(
	db: QueryExecutorProvider,
	query: TouchQuery,
): Promise<{ first: Touch | null; last: Touch | null }> {
	const from = new Date(query.at.getTime() - query.lookbackDays * 86_400_000);
	const { rows } = await sql<TouchRow>`
		with candidates as materialized (
			select s.id, s.started_at, s.channel, s.source, s.utm_campaign, s.landing_page
			from sessions s
			where ${countingSql(query)}
				and s.channel is not null
		)
		(select 'first' as which, c.id, c.channel, c.source, c.utm_campaign, c.landing_page
		from candidates c
		order by c.started_at, c.id limit 1)
		union all
		(select 'last' as which, c.id, c.channel, c.source, c.utm_campaign, c.landing_page
		from candidates c
		where c.started_at >= ${from}::timestamptz
		order by (c.channel <> 'direct') desc, c.started_at desc, c.id desc limit 1)`.execute(
		db,
	);
	const pick = (which: TouchRow["which"]): Touch | null => {
		const row = rows.find((r) => r.which === which);
		return row === undefined
			? null
			: {
					channel: row.channel,
					source: row.source,
					campaign: row.utm_campaign,
					landingPage: row.landing_page,
					sessionId: row.id,
				};
	};
	return { first: pick("first"), last: pick("last") };
}

/**
 * Whether any session counts for money at `at`, labelled or not (#24), that is one of
 * the account's linked sessions or the checkout session, that started at or
 * before the money. Money resolved to an account with none is "no web
 * session". The same sessions as `touchesOf`, without the need of a label.
 */
export async function anySessionCounts(
	db: QueryExecutorProvider,
	query: Omit<TouchQuery, "lookbackDays">,
): Promise<boolean> {
	const { rows } = await sql<{ found: boolean }>`
		select exists (
			select 1 from sessions s where ${countingSql(query)}
		) as found`.execute(db);
	return rows[0]?.found ?? false;
}

/**
 * When the site started collecting, the earliest stored time of its events,
 * up to 24 hours before the server first heard from it when a server event
 * with a `time` came first
 * (#24), or null while it has received none. It is stored on the site the
 * first time it is asked for and found, so it stays the same when old events
 * are deleted. Once stored it is one read by the site's key. Before that, the
 * update locks the site's row only while the time is not stored, and a
 * second transaction that waited for the first one's write reads the time
 * it wrote in a statement of its own.
 */
export async function collectingSince(
	db: QueryExecutorProvider,
	siteId: string,
): Promise<Date | null> {
	const read = async () =>
		(
			await sql<{ since: Date | null }>`
				select collecting_since as since from sites where id = ${siteId}::uuid`.execute(
				db,
			)
		).rows[0]?.since ?? null;
	const stored = await read();
	if (stored !== null) return stored;
	// Retaining a declared crawler must not change when a site started
	// collecting for attribution (#213). Probe each kind (#249), each
	// naming its kind as a literal, so people are read through their own
	// index and the other kinds through the twin (migration 0036), under any
	// plan. A minimum over the site alone has no index by the site and the
	// time to read now, and the planner walked every partition's primary key
	// by time instead, which grows with the whole table. The site is a range
	// of one value and the order is the index's own, as `runHostnameActivity`
	// does, so only the index that starts with the site gives that order
	// (`kinds-sweep-plan.itest.ts`). `least` passes over the probes that
	// found nothing.
	const site = sql`e.site_id >= ${siteId}::uuid and e.site_id <= ${siteId}::uuid`;
	const probes = ACTOR_KINDS.map((kind) =>
		kind === "person"
			? sql`(select e.received_at from events e
				where ${site} and e.kind = ${sql.lit(kind)}
				order by e.site_id, e.received_at limit 1)`
			: sql`(select e.received_at from events e
				where ${site} and e.kind <> ${sql.lit("person")} and e.kind = ${sql.lit(kind)}
				${kind === "crawler" ? sql`and e.declared_bot is null` : sql``}
				order by e.site_id, e.kind, e.received_at limit 1)`,
	);
	const set = await sql<{ since: Date }>`
		update sites set collecting_since = f.at
		from (select least(${sql.join(probes)}) as at) f
		where sites.id = ${siteId}::uuid
			and sites.collecting_since is null
			and f.at is not null
		returning sites.collecting_since as since`.execute(db);
	return set.rows[0]?.since ?? (await read());
}
