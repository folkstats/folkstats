import {
	type QueryExecutorProvider,
	type RawBuilder,
	sql,
	type Transaction,
} from "kysely";
import { VERSION } from "../bots/scoring.js";
import type { EventDatabase, LinkTables } from "../db/event-tables.js";
import type {
	Actor,
	SessionLinkInput,
	StoreLinkOutcome,
} from "./event-store.js";
import {
	actorKey,
	applyDecision,
	lockActors,
	readDecision,
} from "./pg-override.js";
import { activeVisitor } from "./pg-persistence.js";

/**
 * Identity links in Postgres (#79). This is the only module that names the
 * link tables, `identity_links` and `shared_visitors`, and a test in
 * `import-boundary.test.ts` holds that. Whatever needs the actor of an event
 * takes it from `actorUserSql`, so the rules below are in one place.
 *
 * The actor of an event (rule 6) is
 *   1. its own `user_id`, which only a server event has (#73), else
 *   2. the user of the link of its session, read by the session and the site
 *      both, so a link never reaches another session or another site, else
 *   3. its visitor id, which is for counting and joins no one.
 * Rule 2 of #79 lives in the second step. A link is read by its session, and
 * never by the visitor id, so it covers no other session of that id.
 */

/**
 * The user who is the actor of the event row `events`, or null when the
 * actor is the event's visitor. `events` is the alias of the events table in
 * the statement, a name the caller writes and never text from a request.
 */
export function actorUserSql(events: string) {
	const ref = (column: string) => sql.ref(`${events}.${column}`);
	return sql<string | null>`coalesce(${ref("user_id")}, (
		select l.user_id from identity_links l
		where l.session_id = ${ref("session_id")}
			and l.site_id = ${ref("site_id")}
	))`;
}

/**
 * The link part of actorUserSql as a join for a scan of many events (#87).
 * One link per session. A link applies to the whole session, even before
 * the identify. No other session of the visitor id can inherit it.
 */
export function eventLinkJoinSql() {
	return sql`left join identity_links l on l.session_id = e.session_id and l.site_id = e.site_id`;
}

/** Site-wide existence only, for the disclosure draft. No actor is returned. */
export function siteHasLinksSql(siteId: string) {
	return sql<boolean>`exists(select 1 from identity_links where site_id=${siteId}::uuid)`;
}

/** True when the session row `sessions` has a link. */
export function sessionLinkedSql(sessions: string) {
	const ref = (column: string) => sql.ref(`${sessions}.${column}`);
	return sql<boolean>`exists (
		select 1 from identity_links l
		where l.session_id = ${ref("id")} and l.site_id = ${ref("site_id")}
	)`;
}

/**
 * The link of each session row `sessions`, as a left join under the alias
 * `alias`, for the actors list (#68). Only a link of the one site made
 * before `asOf` is joined, so a list paged with one cursor sees the links as
 * they were when its first page was taken. A session has one link at most,
 * so the join adds no row. `${alias}.user_id` is the user, or null.
 */
export function sessionLinkJoinSql(
	sessions: string,
	alias: string,
	siteId: string,
	asOf: Date,
) {
	const link = (column: string) => sql.ref(`${alias}.${column}`);
	return sql`left join identity_links ${sql.id(alias)}
		on ${link("session_id")} = ${sql.ref(`${sessions}.id`)}
		and ${link("site_id")} = ${siteId}::uuid
		and ${link("linked_at")} < ${asOf}::timestamptz`;
}

/**
 * The ids of the sessions of one site linked to the user `user` before
 * `asOf`, as one column, for a subquery. `user` is a fragment the caller
 * writes, a bound value or a column. A user's sessions are found by the user
 * and the site, through the index by site and user, never by a visitor id.
 */
export function userSessionIdsSql(
	siteId: string,
	user: RawBuilder<unknown>,
	asOf: Date,
) {
	return sql`select l.session_id from identity_links l
		where l.site_id = ${siteId}::uuid and l.user_id = ${user}
			and l.linked_at < ${asOf}::timestamptz`;
}

/**
 * True when the visitor id `visitor` of one site was marked as shared before
 * `asOf`. A scalar subquery with a limit, so it is one probe of the primary
 * key, which starts with the site, for each row. An `exists` may be planned
 * as one hash of the whole table, every site's rows with it.
 */
export function sharedVisitorSql(
	siteId: string,
	visitor: RawBuilder<unknown>,
	asOf: Date,
) {
	return sql<boolean>`coalesce((
		select true from shared_visitors sv
		where sv.site_id = ${siteId}::uuid and sv.visitor_id = ${visitor}
			and sv.marked_at < ${asOf}::timestamptz
		limit 1
	), false)`;
}

/**
 * The ids of every session of one site linked to the user `user`, as one
 * column, for the attribution of money (#18). Money is resolved at the time
 * it is stored, so every link made by then counts. Found by the user and the
 * site, through the index by site and user, never by a visitor id.
 */
export function linkedSessionIdsSql(siteId: string, user: RawBuilder<unknown>) {
	return sql`select l.session_id from identity_links l
		where l.site_id = ${siteId}::uuid and l.user_id = ${user}`;
}

/** The user the session `session` of one site is linked to, or null. */
export function sessionUserSql(siteId: string, session: RawBuilder<unknown>) {
	return sql<string | null>`(select l.user_id from identity_links l
		where l.site_id = ${siteId}::uuid and l.session_id = ${session})`;
}

/**
 * True when the visitor id `visitor` of one site is marked as shared now, at
 * any time before. Money never resolves through such a visitor id (#18).
 */
export function visitorSharedNowSql(
	siteId: string,
	visitor: RawBuilder<unknown>,
) {
	return sql<boolean>`coalesce((
		select true from shared_visitors sv
		where sv.site_id = ${siteId}::uuid and sv.visitor_id = ${visitor}
		limit 1
	), false)`;
}

/**
 * Decides one identify and writes what it decides, inside the caller's
 * transaction (rules 1, 3 and 5 of #79).
 *
 * - A lock on the site and the visitor id, held to the end of the
 *   transaction, so two identifies of one visitor id are decided one after
 *   the other, also from two processes.
 * - A visitor id marked as shared links nothing (rule 5).
 * - A session linked to this user stays as it is. A session linked to another
 *   user keeps its link (rule 3), and since the visitor id now has two users,
 *   it is marked as shared.
 * - A session with no link is linked when its row is stored, and refused when
 *   it is not, so a link never names a session that is not stored. When the
 *   visitor id has a link to another user, it is marked as shared (rule 5).
 */
export async function applyLink(
	store: Transaction<EventDatabase>,
	input: SessionLinkInput,
): Promise<StoreLinkOutcome> {
	const trx = store.withTables<LinkTables>();
	const visitor = input.visitorId.toString("hex");
	const user = { type: "user" as const, actor: input.userId };
	await lockActors(trx, [
		actorKey(input.siteId, user),
		actorKey(input.siteId, { type: "visitor", actor: visitor }),
	]);
	// Two keys of 32 bits, a space of their own apart from the one-key locks.
	await sql`select pg_advisory_xact_lock(hashtext(${`identity:${input.siteId}`}), hashtext(${visitor}))`.execute(
		trx,
	);
	if (input.credential) {
		const active = await activeVisitor(
			trx,
			input.siteId,
			input.credential,
			input.at,
			true,
		);
		if (input.proof !== "browser_proof" || !active?.equals(input.visitorId))
			return { outcome: "refused", reason: "session_not_stored" };
	}
	const shared = await trx
		.selectFrom("shared_visitors")
		.select("marked_at")
		.where("site_id", "=", input.siteId)
		.where("visitor_id", "=", input.visitorId)
		.executeTakeFirst();
	if (shared !== undefined) {
		return { outcome: "refused", reason: "shared_visitor" };
	}
	const current = await trx
		.selectFrom("identity_links")
		.select("user_id")
		.where("session_id", "=", input.sessionId)
		.where("site_id", "=", input.siteId)
		.executeTakeFirst();
	if (current?.user_id === input.userId) {
		await protectLink(store, input);
		return { outcome: "already_linked", ...(await pullEarlier(store, input)) };
	}

	let linked = false;
	if (current === undefined) {
		const stored = await trx
			.selectFrom("sessions")
			.select("id")
			.where("id", "=", input.sessionId)
			.where("site_id", "=", input.siteId)
			.where("visitor_id", "=", input.visitorId)
			.executeTakeFirst();
		if (stored === undefined) {
			return { outcome: "refused", reason: "session_not_stored" };
		}
		await trx
			.insertInto("identity_links")
			.values({
				session_id: input.sessionId,
				site_id: input.siteId,
				visitor_id: input.visitorId,
				user_id: input.userId,
				linked_at: input.at,
				proof: input.proof,
			})
			.execute();
		linked = true;
		await protectLink(store, input);
		// Only a new link transfers the session. A conflicting user never does.
		const decision = await readDecision(trx, input.siteId, user);
		await applyDecision(
			trx,
			input.siteId,
			sql`s.id=${input.sessionId}::uuid`,
			decision?.kind ?? null,
		);
	}

	// A link of this visitor id to another user, this session's own included.
	const other =
		current !== undefined ||
		(await trx
			.selectFrom("identity_links")
			.select("session_id")
			.where("site_id", "=", input.siteId)
			.where("visitor_id", "=", input.visitorId)
			.where("user_id", "<>", input.userId)
			.limit(1)
			.executeTakeFirst()) !== undefined;
	if (!other)
		return { outcome: "linked", ...(await pullEarlier(store, input)) };
	await trx
		.insertInto("shared_visitors")
		.values({
			site_id: input.siteId,
			visitor_id: input.visitorId,
			marked_at: input.at,
		})
		.onConflict((conflict) =>
			conflict.columns(["site_id", "visitor_id"]).doNothing(),
		)
		.execute();
	return { outcome: "shared", linked };
}

// Only a proven browser identify with a verified credential can reach a
// previous session. Payment ids and backend address matches are insufficient.
// The caller holds the actor locks, visitor lock and credential row lock and
// has ruled out a shared visitor. Never overwrite an existing account link.
async function pullEarlier(
	store: Transaction<EventDatabase>,
	input: SessionLinkInput,
) {
	if (!input.credential) return {};
	const { rows } = await sql<{ session_id: string }>`
 insert into identity_links(session_id,site_id,visitor_id,user_id,linked_at,proof)
 select prior.id,prior.site_id,prior.visitor_id,${input.userId},${input.at},${input.proof}
 from sessions prior join sessions current_session
 on current_session.id=${input.sessionId}::uuid and current_session.site_id=prior.site_id
 and current_session.visitor_id=prior.visitor_id
 where prior.site_id=${input.siteId}::uuid and prior.visitor_id=${input.visitorId}
 and prior.started_at<current_session.started_at
 and not exists(select 1 from identity_links l where l.site_id=prior.site_id and l.session_id=prior.id)
 order by prior.id on conflict do nothing returning session_id`.execute(store);
	if (!rows.length) return {};
	const earlier = rows.map((r) => r.session_id);
	for (const sessionId of earlier)
		await protectLink(store, { ...input, sessionId });
	const decision = await readDecision(store, input.siteId, {
		type: "user",
		actor: input.userId,
	});
	await applyDecision(
		store,
		input.siteId,
		sql`s.id=any(${earlier}::uuid[])`,
		decision?.kind ?? null,
	);
	return { earlier };
}

/**
 * Only for a new link or a retry by its own user (#250). Keep the session
 * lock through the event rewrite. A concurrent flush either widened the
 * bounds we read here or waits and copies the new kind from its upsert.
 * Read the bounds as text so a sub-millisecond last event is not cut off.
 * The two statements need separate snapshots after waiting for a writer.
 */
async function protectLink(
	trx: Transaction<EventDatabase>,
	input: SessionLinkInput,
) {
	const agent = input.kind === "agent" && input.proof === "backend";
	await changeSessionKind(
		trx,
		input.siteId,
		input.sessionId,
		agent ? "agent" : "person",
		[],
		input.visitorId,
	);
}

/** A decision is one transaction. Proof and live payments permanently
 * protect the session. A backend agent mark wins even over those. */
export async function changeSessionKind(
	trx: QueryExecutorProvider,
	siteId: string,
	id: string,
	kind: "bot" | "person" | "agent" | "crawler",
	reasons: string[] = [],
	visitor?: Buffer,
	rule = false,
) {
	const bot = kind === "bot" || kind === "crawler";
	const eligible = rule
		? sql`coalesce(underlying_kind,kind) in ('person','bot') and not bot_protected`
		: bot
			? sql`coalesce(underlying_kind,kind) = 'person' and not bot_protected`
			: kind === "agent"
				? sql`coalesce(underlying_kind,kind) in ('person','bot','crawler')`
				: sql`coalesce(underlying_kind,kind) in ('person','bot','crawler') and not bot_protected`;
	const result = await sql<{
		start_at: string;
		end_at: string;
		visitor_id: Buffer;
		previous: string;
		effective: string;
	}>`
		update sessions set kind = case when underlying_kind is null then ${kind} else kind end,
			underlying_kind=case when underlying_kind is not null then ${kind}::text end, bot_reasons = ${reasons}::text[],
			bot_protected = ${!bot},
			bot_version = case when ${rule} then null when ${bot} then ${VERSION}::smallint else bot_version end
		where site_id = ${siteId}::uuid and id = ${id}::uuid
			${visitor ? sql`and visitor_id = ${visitor}::bytea` : sql``}
			and ${eligible}
		returning old.kind as previous,kind as effective, visitor_id,
			started_at::text as start_at, last_activity_at::text as end_at
	`.execute(trx);
	const row = result.rows[0];
	if (!row || row.previous === row.effective) return;
	await sql`
		update events set kind = ${kind}
		where site_id = ${siteId}::uuid and visitor_id = ${row.visitor_id}::bytea
			and session_id = ${id}::uuid and kind <> ${kind}
			and received_at between ${row.start_at}::timestamptz and ${row.end_at}::timestamptz
	`.execute(trx);
}

/**
 * The actor of a revenue row (#18, #210, #310). One rule, written twice in
 * this file, once in each direction: `revenueRowActors`, in TypeScript, gives
 * the actor of rows the list of revenue rows has, and `actorRevenueSql`, in
 * SQL, gives the rows of one actor for a journey. They share the helpers of
 * this file and are equal by test, not by construction. The guard test in
 * `query/journey-money.itest.ts` holds them equal:
 * every row the list gives an actor is on that actor's journey in its mode,
 * and every row it gives none is on no journey. Links and shared marks are
 * read as they were at `asOf`. The row's own fields are read as they are
 * stored now, so a repeat that names the account, or the end of a hold
 * (#277), gives money an actor the next time it is read.
 *
 *   0. A deliberately unlinked row never falls back to its payment (#102).
 *   1. A row with `user_id` belongs to that user, whatever session it names.
 *   2. Else a row with a checkout session belongs to the session's actor by
 *      rule 6, its linked user, else its visitor id, and never to a visitor
 *      id marked as shared, which is nobody's.
 *   3. Else a refund, a dispute or a reversal belongs to the actor its
 *      payment has by 1 and 2, one step only, the payment found by the
 *      provider's id in the same site, provider and mode and received
 *      before `asOf`.
 *   4. Anything else, such as a renewal tied only through its customer, is
 *      nobody's (#326). A held checkout session is read by no rule.
 */

/** The actor of a revenue row, as the journey route names one, or nobody. */
export type RevenueActor =
	| { type: "user"; id: string }
	| { type: "visitor"; id: string }
	| null;

/** The fields of a stored revenue row that decide its actor. */
export interface RevenueActorFields {
	actor_unlinked: boolean;
	id: string;
	user_id: string | null;
	session_id: string | null;
	provider: string;
	livemode: boolean;
	payment_object_id: string | null;
}

/** The actor of each of these rows of one site, by the rule above, by row id. */
export async function revenueRowActors(
	exec: QueryExecutorProvider,
	siteId: string,
	rows: readonly RevenueActorFields[],
	asOf: Date,
): Promise<Map<string, RevenueActor>> {
	// Step 3: the payment of each row that names neither a user nor a session.
	const asks = rows.filter(
		(row) =>
			!row.actor_unlinked &&
			row.user_id === null &&
			row.session_id === null &&
			row.payment_object_id !== null,
	);
	const payments = new Map<
		string,
		{ user_id: string | null; session_id: string | null }
	>();
	const keyOf = (provider: string, live: boolean, object: string) =>
		JSON.stringify([provider, live, object]);
	if (asks.length > 0) {
		const found = await sql<{
			provider: string;
			livemode: boolean;
			provider_object_id: string;
			user_id: string | null;
			session_id: string | null;
		}>`-- revenue row payments
			select p.provider, p.livemode, p.provider_object_id, p.user_id, p.session_id
			from unnest(
				${asks.map((row) => row.provider)}::text[],
				${asks.map((row) => row.livemode)}::boolean[],
				${asks.map((row) => row.payment_object_id)}::text[]
			) as a(provider, livemode, object)
			join revenue_events p on p.site_id = ${siteId}::uuid
				and p.provider = a.provider and p.livemode = a.livemode
				and p.provider_object_id = a.object and p.movement = 'payment'
				and p.received_at < ${asOf}::timestamptz`.execute(exec);
		for (const row of found.rows) {
			payments.set(keyOf(row.provider, row.livemode, row.provider_object_id), {
				user_id: row.user_id,
				session_id: row.session_id,
			});
		}
	}
	// The fields steps 1 and 2 read: the row's own, or its payment's.
	const named = new Map<
		string,
		{ user_id: string | null; session_id: string | null }
	>();
	for (const row of rows) {
		if (row.user_id !== null || row.session_id !== null) {
			named.set(row.id, row);
		} else if (!row.actor_unlinked && row.payment_object_id !== null) {
			const payment = payments.get(
				keyOf(row.provider, row.livemode, row.payment_object_id),
			);
			if (payment !== undefined) named.set(row.id, payment);
		}
	}
	const sessions = [
		...new Set(
			[...named.values()].flatMap((n) =>
				n.user_id === null && n.session_id !== null ? [n.session_id] : [],
			),
		),
	];
	const owners = await sessionOwners(exec, siteId, sessions, asOf);
	const out = new Map<string, RevenueActor>();
	for (const row of rows) {
		const n = named.get(row.id);
		let actor: RevenueActor = null;
		if (n?.user_id != null) actor = { type: "user", id: n.user_id };
		else if (n?.session_id != null) {
			const owner = owners.get(n.session_id);
			if (owner?.userId != null) actor = { type: "user", id: owner.userId };
			else if (owner !== undefined && !owner.shared) {
				actor = { type: "visitor", id: owner.visitor };
			}
		}
		out.set(row.id, actor);
	}
	return out;
}

/**
 * The rows of one actor in one mode received before `asOf`, by the rule
 * above, as a subquery with the columns a journey shows. A user's rows are
 * found by the site, the mode and the account id (`revenue_events_user_time`)
 * and by the user's linked sessions (`revenue_events_session`), a visitor's
 * through its sessions no link names and only while the visitor id is not
 * marked as shared, and refunds through their payment
 * (`revenue_events_payment`). Every row of the actor is read, which is the
 * money of one account or one visitor id, never of the site (#348).
 */
export function actorRevenueSql(
	siteId: string,
	actor: Actor,
	livemode: boolean,
	asOf: Date,
) {
	const columns = sql`r.id, r.type, r.occurred_at, r.amount_minor, r.currency,
		r.attribution_state, r.provider, r.livemode, r.provider_object_id,
		r.movement`;
	const own =
		actor.type === "user"
			? sql`
				select ${columns} from revenue_events r
				where r.site_id = ${siteId}::uuid and r.livemode = ${livemode}::boolean
					and r.user_id = ${actor.userId}::text
					and r.received_at < ${asOf}::timestamptz
				union all
				select ${columns} from revenue_events r
				where r.site_id = ${siteId}::uuid and r.livemode = ${livemode}::boolean
					and r.session_id in (${userSessionIdsSql(siteId, sql`${actor.userId}::text`, asOf)})
					and r.user_id is null
					and r.received_at < ${asOf}::timestamptz`
			: sql`
				select ${columns} from sessions s
				${sessionLinkJoinSql("s", "k", siteId, asOf)}
				join revenue_events r on r.site_id = ${siteId}::uuid and r.session_id = s.id
				where s.site_id = ${siteId}::uuid
					and s.visitor_id = ${actor.visitorId}::bytea
					and k.session_id is null
					and not ${sharedVisitorSql(siteId, sql`${actor.visitorId}::bytea`, asOf)}
					and r.livemode = ${livemode}::boolean and r.user_id is null
					and r.received_at < ${asOf}::timestamptz`;
	return sql`
		with own as materialized (${own})
		select o.id, o.type, o.occurred_at, o.amount_minor, o.currency,
			o.attribution_state
		from own o
		union all
		select x.id, x.type, x.occurred_at, x.amount_minor, x.currency,
			x.attribution_state
		from own p
		join revenue_events x on x.site_id = ${siteId}::uuid
			and x.provider = p.provider and x.livemode = p.livemode
			and x.payment_object_id = p.provider_object_id
		where p.movement = 'payment'
			and not x.actor_unlinked and x.user_id is null and x.session_id is null
			and x.received_at < ${asOf}::timestamptz`;
}

/** Who a checkout session belongs to, by rule 6 as of `asOf`. */
interface SessionOwner {
	/** The user the session was linked to before `asOf`, or null. */
	userId: string | null;
	/** The session's visitor id in hex. */
	visitor: string;
	/** True when that visitor id was marked as shared before `asOf`. */
	shared: boolean;
}

/**
 * The owner of each of these sessions of one site, by rule 6 as of `asOf`:
 * the session's linked user, and its visitor id with whether that visitor id
 * is marked as shared. One statement, which reads the named sessions by
 * their key and only those of the site. A session that is not stored is not
 * in the answer.
 */
async function sessionOwners(
	exec: QueryExecutorProvider,
	siteId: string,
	sessionIds: readonly string[],
	asOf: Date,
): Promise<Map<string, SessionOwner>> {
	if (sessionIds.length === 0) return new Map();
	const found = await sql<{
		session_id: string;
		user_id: string | null;
		visitor: string;
		shared: boolean;
	}>`-- revenue row actors
		select s.id as session_id, l.user_id, encode(s.visitor_id, 'hex') as visitor,
			${sharedVisitorSql(siteId, sql`s.visitor_id`, asOf)} as shared
		from sessions s
		${sessionLinkJoinSql("s", "l", siteId, asOf)}
		where s.site_id = ${siteId}::uuid
			and s.id = any(${sessionIds}::uuid[])`.execute(exec);
	return new Map(
		found.rows.map((row) => [
			row.session_id,
			{ userId: row.user_id, visitor: row.visitor, shared: row.shared },
		]),
	);
}

/** #102. Take these alongside the write locks in the EventStore. */
export async function lockIdentityForRemoval(trx: Transaction<EventDatabase>) {
	await sql`lock table identity_links, shared_visitors in exclusive mode`.execute(
		trx,
	);
}

/** Save account candidates before deleting sessions cascades their links. */
export async function stageLinkedUsers(trx: Transaction<EventDatabase>) {
	await sql`insert into purge_users
		select l.site_id, l.user_id from identity_links l join purge_sessions s
		on s.site_id = l.site_id and s.id = l.session_id on conflict do nothing`.execute(
		trx,
	);
}

/** Keep a user's metadata if any link remains, even on a shared network. */
export async function retainLinkedUsers(
	trx: Transaction<EventDatabase>,
	candidates: "purge_users" | "orphan_users" = "purge_users",
) {
	await sql`delete from ${sql.id(candidates)} u using identity_links l
		where l.site_id = u.site_id and l.user_id = u.user_id`.execute(trx);
}

export async function removeSharedVisitors(trx: Transaction<EventDatabase>) {
	await sql`delete from shared_visitors v using purge_visitors p
		where v.site_id = p.site_id and v.visitor_id = p.visitor_id`.execute(trx);
}

/** Orphans from an earlier cleanup or a partial restore. A surviving
 * session still protects the shared marker regardless of its age. */
export function expiredSharing() {
	return sql`select site_id, v.visitor_id from shared_visitors v join purge_policy p using (site_id) where v.marked_at < p.cutoff`;
}

export async function expireOrphanSharing(trx: Transaction<EventDatabase>) {
	await sql`delete from shared_visitors v using purge_policy p
		where v.site_id = p.site_id and v.marked_at < p.cutoff
		and not exists (select 1 from sessions s where s.site_id = v.site_id and s.visitor_id = v.visitor_id)`.execute(
		trx,
	);
}
