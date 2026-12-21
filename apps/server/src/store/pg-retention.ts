import { retentionMonthsSchema } from "@folkstats/core";
import { sql, type Transaction } from "kysely";
import type { EventDatabase } from "../db/event-tables.js";
import type { ActorAction } from "./event-store.js";
import {
	expiredSharing,
	expireOrphanSharing,
	linkedSessionIdsSql,
	lockIdentityForRemoval,
	removeSharedVisitors,
	retainLinkedUsers,
	sessionLinkedSql,
	stageLinkedUsers,
} from "./pg-identity.js";
import { type ActorHasher, blocked } from "./pg-objections.js";

type Tx = Transaction<EventDatabase>;

/**
 * #102. Freeze writes, including policy changes and attribution's SELECT FOR
 * UPDATE, until event, session, actor and accounting changes commit together.
 * Reports can still read until the final partition DDL. Keep the same advisory
 * lock as ensurePartitions and let a busy install retry through job health.
 */
async function beginRemoval(trx: Tx) {
	await sql`set local lock_timeout = '2s'`.execute(trx);
	await sql`set local statement_timeout = '10s'`.execute(trx);
	await sql`set local transaction_timeout = '90s'`.execute(trx);
	await sql`set local time zone 'UTC'`.execute(trx);
	await sql`set local datestyle = 'ISO, YMD'`.execute(trx);
	await sql`select pg_advisory_xact_lock(hashtext('molted-metrics:partitions'))`.execute(
		trx,
	);
	await sql`lock table sites in share mode`.execute(trx);
}
async function prepare(trx: Tx, at: Date) {
	await beginRemoval(trx);
	// A site predating #102 is pending until its first numeric choice.
	// An explicit invalid value, including JSON null, fails the whole run.
	const { rows } = await sql<{ id: string; chosen: boolean; months: unknown }>`
		select id, settings ? 'retention_months' as chosen, settings->'retention_months' as months from sites`.execute(
		trx,
	);
	const months = rows.map((r) =>
		r.chosen ? retentionMonthsSchema.parse(r.months) : null,
	);
	await sql`create temporary table purge_policy(site_id uuid primary key, cutoff timestamptz not null) on commit drop`.execute(
		trx,
	);
	// SQL calendar arithmetic clamps to month-end. A fast application clock
	// must never advance a destructive operation beyond the database clock.
	// Keep every pending site in both partition checks. No timestamp is
	// strictly older than -infinity, even in the default partition.
	await sql`insert into purge_policy select site_id,
		case when months is null then '-infinity'::timestamptz
		else least(${at}::timestamptz, now())-make_interval(months => months) end
		from unnest(${rows.map((r) => r.id)}::uuid[], ${months}::int[]) as p(site_id, months)`.execute(
		trx,
	);
}

/** Only trust a matching attached monthly partition with its exact UTC
 * bounds. Never construct DDL from site settings or visitor data. */
async function expiredMonths(trx: Tx) {
	const { rows } = await sql<{
		name: string;
		oid: number;
		upper: Date;
		all_expired: boolean;
	}>`
		with months as (
		select c.relname as name, c.oid, pg_get_expr(c.relpartbound, c.oid) as bounds,
		to_date(substr(c.relname,8), 'YYYY_MM')::timestamptz as start_at
		from pg_inherits i join pg_class c on c.oid = i.inhrelid
		where i.inhparent = 'events'::regclass and c.relnamespace=(select relnamespace from pg_class where oid = i.inhparent)
		and c.relname ~ '^events_[0-9]{4}_(0[1-9]|1[012])$'
		)
		select name, oid, start_at+interval '1 month' as upper,
		start_at+interval '1 month' <= (select min(cutoff) from purge_policy) as all_expired
		from months where start_at+interval '1 month' <= (select max(cutoff) from purge_policy)
		and bounds = format('FOR VALUES FROM (%L) TO (%L)', start_at, start_at+interval '1 month')`.execute(
		trx,
	);
	const drop = [];
	for (const month of rows) {
		// When only some sites have a short window, check the sites actually
		// represented in this partition. Never drop a month containing a
		// longer-lived site's data, even if it is only a single row.
		if (!month.all_expired) {
			const held =
				await sql`select 1 from ${sql.id(month.name)} e join purge_policy p using (site_id)
		where p.cutoff < ${month.upper} limit 1`.execute(trx);
			if (held.rows.length) continue;
		}
		drop.push(month);
	}
	return drop;
}

/** Stage just the candidate actors, with site and identity type kept
 * separate. Nothing leaves Postgres, even on a failed or repeated run. */
async function stageExpired(trx: Tx) {
	await sql`create temporary table purge_sessions on commit drop as
		select s.site_id, s.id, s.visitor_id from sessions s join purge_policy p using (site_id)
		where s.last_activity_at < p.cutoff`.execute(trx);
	await sql`create unique index on purge_sessions(site_id, id)`.execute(trx);
	await sql`create temporary table purge_visitors on commit drop as
		select distinct site_id, visitor_id from purge_sessions`.execute(trx);
	await sql`create temporary table purge_users(site_id uuid, user_id text, primary key(site_id, user_id)) on commit drop`.execute(
		trx,
	);
	await sql`insert into purge_users
		select distinct site_id, e.user_id from events e join purge_policy p using (site_id)
		where e.origin = 'server' and e.received_at < p.cutoff and e.user_id is not null`.execute(
		trx,
	);
	await stageLinkedUsers(trx);
}

/** Run before deleting any activity. An account without a server event or
 * linked session can still receive new traits or payments. Age its records
 * independently. Only losing the last activity calls for actor-wide removal. */
async function expireOrphans(trx: Tx) {
	await sql`create temporary table orphan_users on commit drop as
		with candidates as (
			select site_id, a.actor as user_id, p.cutoff from actor_overrides a join purge_policy p using (site_id)
			where a.actor_type = 'user' and a.decided_at < p.cutoff
			union select site_id, t.user_id, p.cutoff from user_traits t join purge_policy p using (site_id)
			where t.updated_at < p.cutoff
			union select site_id, r.user_id, p.cutoff from revenue_events r join purge_policy p using (site_id)
			where r.received_at < p.cutoff and r.user_id is not null
		)
		select c.* from candidates c where not exists (
			select 1 from events e where e.site_id = c.site_id and e.user_id = c.user_id and e.origin = 'server'
		)`.execute(trx);
	await retainLinkedUsers(trx, "orphan_users");
	await sql`delete from user_traits t using orphan_users u
		where t.site_id = u.site_id and t.user_id = u.user_id and t.updated_at < u.cutoff`.execute(
		trx,
	);
	await sql`delete from actor_overrides a using orphan_users u
		where a.site_id = u.site_id and a.actor_type = 'user' and a.actor = u.user_id and a.decided_at < u.cutoff`.execute(
		trx,
	);
	await sql`update revenue_events r set ${sever} from orphan_users u
		where r.site_id = u.site_id and r.user_id = u.user_id and r.received_at < u.cutoff`.execute(
		trx,
	);
	await sql`delete from actor_overrides a using purge_policy p
		where a.site_id = p.site_id and a.actor_type = 'visitor' and a.decided_at < p.cutoff
		and not exists (select 1 from sessions s where s.site_id = a.site_id
			and s.visitor_id = case when a.actor_type = 'visitor' then decode(a.actor, 'hex') end)`.execute(
		trx,
	);
	await expireOrphanSharing(trx);
}

/** A session can straddle the cutoff. Keep its ownership and classification,
 * rebuild the span and counters from the surviving events, and discard the
 * expired landing and campaign details. No assignment by visitor hash. */
async function trimSessions(trx: Tx) {
	await sql`with kept as (
		select s.site_id, s.id, min(e.received_at) as first_at, max(e.received_at) as last_at,
		count(*)::int as n, count(*) filter(where e.type = 'pageview')::int as views,
		(array_agg(e.path order by e.received_at, e.id) filter(where e.path is not null))[1] as entry,
		(array_agg(e.path order by e.received_at desc, e.id desc) filter(where e.path is not null))[1] as exit
		from sessions s join purge_policy p using (site_id)
		join events e on e.site_id = s.site_id and e.session_id = s.id and e.visitor_id = s.visitor_id
		and e.received_at between p.cutoff and s.last_activity_at
		where s.started_at < p.cutoff and s.last_activity_at>=p.cutoff group by s.site_id, s.id
		)
		update sessions s set started_at = k.first_at, last_activity_at = k.last_at,
		duration_seconds = floor(extract(epoch from (k.last_at-k.first_at)))::integer,
		events = k.n, pageviews = k.views, bounce = k.views = 1 and k.n = 1, entry_page = k.entry, exit_page = k.exit,
		landing_page = null, utm_source = null, utm_medium = null, utm_campaign = null, utm_term = null, utm_content = null,
		referrer_host = null, source = null, channel = null, rules_version = null
		from kept k where s.site_id = k.site_id and s.id = k.id`.execute(trx);
}

/**
 * Remove the staged sessions, then discard candidates who still have
 * activity. A server event alone keeps its account. A different session
 * can keep a shared visitor marker, but never someone else's traits.
 * The caller stages site-qualified purge_sessions, purge_users and
 * purge_visitors and removes the corresponding events in this transaction.
 */
export async function removeActors(trx: Tx, dropping: number[] = []) {
	await sql`delete from sessions s using purge_sessions p where s.site_id = p.site_id and s.id = p.id`.execute(
		trx,
	);
	await retainLinkedUsers(trx);
	await sql`delete from purge_users u using events e
		where e.site_id = u.site_id and e.origin = 'server' and e.user_id = u.user_id and e.tableoid <> all(${dropping}::oid[])`.execute(
		trx,
	);
	await sql`delete from purge_visitors v using sessions s where s.site_id = v.site_id and s.visitor_id = v.visitor_id`.execute(
		trx,
	);
	await removeSharedVisitors(trx);
	await sql`delete from persistent_visitors v using purge_visitors p where v.site_id = p.site_id and v.visitor_id = p.visitor_id`.execute(
		trx,
	);
	await sql`delete from user_traits t using purge_users u where t.site_id = u.site_id and t.user_id = u.user_id`.execute(
		trx,
	);
	await sql`delete from actor_overrides a using purge_users u where a.site_id = u.site_id and a.actor_type = 'user' and a.actor = u.user_id`.execute(
		trx,
	);
	await sql`delete from actor_overrides a using purge_visitors v where a.site_id = v.site_id and a.actor_type = 'visitor' and a.actor = encode(v.visitor_id, 'hex')`.execute(
		trx,
	);
	await unlinkAccounting(trx);
}

const sever = sql`actor_unlinked = true, user_id = null, session_id = null,
			held_session_id = null, first_session_id = null, last_session_id = null`;

/** Keep all figures, provider references and reconciliation data. The
 * original account takes precedence over a checkout. Removing it must
 * never transfer a payment to the checkout session's current owner. */
async function unlinkAccounting(trx: Tx) {
	await sql`update revenue_events r set ${sever}
			from purge_users u where r.site_id = u.site_id and r.user_id = u.user_id`.execute(
		trx,
	);

	// Losing the only checkout loses the row's entire actor association,
	// including a different earlier or later touch. Keep the active account
	// or checkout when only one of its touches expired.
	for (const column of [
		"session_id",
		"held_session_id",
		"first_session_id",
		"last_session_id",
	]) {
		const touch = column === "first_session_id" || column === "last_session_id";
		await sql`update revenue_events r set ${sever}
				from purge_sessions s
				where r.site_id = s.site_id and r.${sql.id(column)} = s.id
					and r.user_id is null
					${touch ? sql`and r.session_id is null and r.held_session_id is null` : sql``}`.execute(
			trx,
		);
		await sql`update revenue_events r set ${sql.id(column)} = null
				from purge_sessions s where r.site_id = s.site_id and r.${sql.id(column)} = s.id`.execute(
			trx,
		);
		if (touch)
			await sql`update customers c set ${sql.id(column)} = null
				from purge_sessions s where c.site_id = s.site_id and c.${sql.id(column)} = s.id`.execute(
				trx,
			);
	}
	await sql`update stripe_subscription_checkouts c set user_id = null, visitor_id = null, session_id = null
			from purge_users u where c.site_id = u.site_id and c.user_id = u.user_id`.execute(
		trx,
	);
	await sql`update stripe_subscription_checkouts c set visitor_id = null, session_id = null
			from purge_visitors v where c.site_id = v.site_id and c.visitor_id = encode(v.visitor_id, 'hex')`.execute(
		trx,
	);
	await sql`update stripe_subscription_checkouts c set visitor_id = null, session_id = null
			from purge_sessions s where c.site_id = s.site_id and c.session_id = s.id`.execute(
		trx,
	);
}

// Skip write locks entirely for a quiet or newly installed database.
// This is only a negative probe. Recheck all destructive decisions under
// the locks, including which sites are represented on each old partition.
async function hasWork(trx: Tx) {
	const { rows } = await sql`select 1 from (
		select 1 from events e join purge_policy p using (site_id)
		where e.received_at < (select max(cutoff) from purge_policy) and e.received_at < p.cutoff
		union all select 1 from sessions s join purge_policy p using (site_id) where s.last_activity_at < p.cutoff
		union all select 1 from actor_overrides a join purge_policy p using (site_id) where a.decided_at < p.cutoff
		union all select 1 from user_traits t join purge_policy p using (site_id) where t.updated_at < p.cutoff
		union all select 1 from revenue_events r join purge_policy p using (site_id) where r.received_at < p.cutoff and r.user_id is not null
		union all select 1 from stripe_subscription_checkouts c join purge_policy p using (site_id) where c.created_at < p.cutoff
		union all select 1 from (${expiredSharing()}) expired
		) any_expired limit 1`.execute(trx);
	return rows.length > 0 || (await expiredMonths(trx)).length > 0;
}

export async function purgeHistory(trx: Tx, at: Date) {
	await prepare(trx, at);
	if (!(await hasWork(trx))) return;
	await freezeWrites(trx);

	// Preserve the installation baseline (#24) before removing the earliest
	// event, even when no payment has asked for it yet.
	await sql`update sites s set collecting_since = first.at
		from (select e.site_id, min(e.received_at) as at from events e
		join purge_policy p using (site_id) join sites t on t.id = e.site_id
		where t.collecting_since is null and e.declared_bot is null and e.received_at < p.cutoff
		group by e.site_id) first where s.id = first.site_id`.execute(trx);
	const drop = await expiredMonths(trx);
	// The hourly Stripe link job normally expires these after 21 days.
	// Also remove stale orphans when that job has not run.
	await sql`delete from stripe_subscription_checkouts c using purge_policy p
			where c.site_id = p.site_id and c.created_at < p.cutoff`.execute(trx);
	await expireOrphans(trx);
	await stageExpired(trx);
	await trimSessions(trx);
	// Skip row deletes in the partitions about to go. A normal DELETE also
	// handles the default partition and any unrecognised partition shape.
	await sql`delete from events e using purge_policy p where e.site_id = p.site_id and e.received_at < p.cutoff
		and e.received_at < (select max(cutoff) from purge_policy)
		and e.tableoid <> all(${drop.map((m) => m.oid)}::oid[])`.execute(trx);
	await removeActors(
		trx,
		drop.map((m) => m.oid),
	);
	if (drop.length)
		await sql`drop table ${sql.join(drop.map((m) => sql.id(m.name)))}`.execute(
			trx,
		);
}

async function freezeWrites(trx: Tx) {
	await sql`lock table revenue_events, customers, stripe_subscription_checkouts, sessions, events, user_traits, actor_overrides, persistent_visitors in exclusive mode`.execute(
		trx,
	);
	await lockIdentityForRemoval(trx);
}

/** #104. A user owns proven links, a visitor owns unlinked sessions only.
 * Never traverse via a shared visitor to find another account. */
export async function actOnActor(
	trx: Tx,
	request: ActorAction,
	hash: ActorHasher,
) {
	const { siteId, action, type, actor, keyId } = request;
	await beginRemoval(trx);
	await sql`lock table actor_blocks in exclusive mode`.execute(trx);
	const isUser = type === "user";
	const matches = isUser
		? sql`s.id in (${linkedSessionIdsSql(siteId, sql`${actor}::text`)})`
		: sql`s.visitor_id=decode(${actor},'hex') and not ${sessionLinkedSql("s")}`;
	if (action === "exclude" && !isUser) {
		// A negative credential match survives deletion of the positive
		// identity record. Never store the visitor id or extend this expiry.
		const result =
			await sql`insert into actor_blocks(site_id, kind, digest, expires_at)
    select p.site_id,k.kind,case k.kind
      when 'cookie' then sha256(uuid_send(p.generation)||p.credential_hash)
      else sha256(uuid_send(p.site_id)||p.visitor_id) end, p.expires_at
    from persistent_visitors p join sites s on s.id=p.site_id
      cross join (values ('visitor'),('cookie')) k(kind)
    where s.id=${siteId}::uuid and s.settings->>'identity_mode'='persistent'
      and p.generation::text=s.settings->>'identity_generation' and p.expires_at>now()
      and p.visitor_id=decode(${actor},'hex')
    on conflict(site_id,kind,digest) do update set expires_at=excluded.expires_at returning 1`.execute(
				trx,
			);
		if (!result.rows.length) return null;
	} else {
		if (action === "delete") await freezeWrites(trx);
		else {
			// Also check a previous installation key before adding new entries.
			await blocked(trx, hash, [{ siteId, userId: actor }]);
			await sql`insert into actor_blocks(site_id,kind,digest) values
       (${siteId}::uuid,'key',decode(${hash(siteId, "key", "")},'hex')),
       (${siteId}::uuid,'user',decode(${hash(siteId, "user", actor)},'hex'))
       on conflict do nothing`.execute(trx);
		}
		await sql`create temporary table purge_sessions on commit drop as
     select s.site_id,s.id,s.visitor_id,s.last_activity_at from sessions s
     where s.site_id=${siteId}::uuid and ${matches}`.execute(trx);
		await sql`insert into actor_blocks(site_id,kind,digest)
     select site_id,'session',sha256(uuid_send(site_id)||uuid_send(id)) from purge_sessions
     on conflict do nothing`.execute(trx);
		if (action === "delete") {
			await sql`create temporary table purge_users(site_id uuid,user_id text,primary key(site_id,user_id)) on commit drop`.execute(
				trx,
			);
			await sql`create temporary table purge_visitors on commit drop as
       select distinct site_id,visitor_id from purge_sessions`.execute(trx);
			if (isUser)
				await sql`insert into purge_users values(${siteId},${actor})`.execute(
					trx,
				);
			else {
				await sql`insert into purge_visitors values(${siteId},decode(${actor},'hex'))`.execute(
					trx,
				);
				await sql`delete from actor_overrides where site_id=${siteId} and actor_type='visitor' and actor=${actor}`.execute(
					trx,
				);
			}
			await sql`update sites set collecting_since=(select min(received_at) from events where site_id=${siteId} and declared_bot is null)
       where id=${siteId} and collecting_since is null`.execute(trx);
			await sql`delete from events e where e.site_id=${siteId} and
       (e.session_id in (select id from purge_sessions)
       or ${isUser ? sql`e.origin='server' and e.user_id=${actor}` : sql`e.session_id is null and e.visitor_id=decode(${actor},'hex')`})`.execute(
				trx,
			);
			await removeActors(trx);
		}
	}
	await sql`insert into actor_audit(site_id,action,actor_type,key_id) values(${siteId},${action},${type},${keyId})`.execute(
		trx,
	);
	if (action === "exclude") return [];
	return (
		await sql<{
			id: string;
			siteId: string;
			visitorId: Buffer;
			lastActivityAt: Date;
		}>`
   select id,site_id as "siteId",visitor_id as "visitorId",last_activity_at as "lastActivityAt"
   from purge_sessions where last_activity_at>=now()-interval '30 minutes'`.execute(
			trx,
		)
	).rows;
}
