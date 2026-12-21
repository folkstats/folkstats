import { type QueryExecutorProvider, type RawBuilder, sql } from "kysely";
import type {
	ActorOverride,
	NewServerEvent,
	OverrideActor,
	SessionRecord,
} from "./event-store.js";

// A session row lock alone cannot cover an insert or a new identity link
// not yet visible to the editor. Take shared locks before insert/link and
// an exclusive lock before an edit. Read in a NEW statement after waiting.
// Include the site and type, take locks in numeric order before row locks,
// and use the exact ids for every lookup. A hash collision only adds a wait.
export const actorKey = (siteId: string, { type, actor }: OverrideActor) =>
	`override:${siteId.toLowerCase()}:${type}:${actor}`;
export async function lockActors(
	db: QueryExecutorProvider,
	keys: string[],
	edit = false,
) {
	if (!keys.length) return;
	const lock = edit
		? sql`pg_advisory_xact_lock`
		: sql`pg_advisory_xact_lock_shared`;
	await sql`select ${lock}(id) from (
		select distinct hashtextextended(k,0) as id from unnest(${keys}::text[]) as a(k) order by id
		) locks`.execute(db);
}
export function visitorKey(row: SessionRecord) {
	return actorKey(row.siteId, {
		type: "visitor",
		actor: row.visitorId.toString("hex"),
	});
}
export function serverKey(event: NewServerEvent) {
	return actorKey(event.siteId, { type: "user", actor: event.userId });
}
export async function batchOverrides(
	db: QueryExecutorProvider,
	type: OverrideActor["type"],
	items: { siteId: string; actor: string }[],
) {
	const keys = [
		...new Set(
			items.map((item) => actorKey(item.siteId, { type, actor: item.actor })),
		),
	];
	await lockActors(db, keys);
	const { rows } = await sql<{
		site_id: string;
		actor: string;
		kind: ActorOverride["kind"];
	}>`
		select o.site_id,o.actor,o.kind from actor_overrides o
		join unnest(${items.map((s) => s.siteId)}::uuid[],${items.map((s) => s.actor)}::text[]) t(site_id,actor)
		on o.site_id=t.site_id and o.actor=t.actor and o.actor_type=${type}`.execute(
		db,
	);
	return new Map(
		rows.map((r) => [actorKey(r.site_id, { type, actor: r.actor }), r.kind]),
	);
}
export async function readDecision(
	db: QueryExecutorProvider,
	site: string,
	target: OverrideActor,
) {
	const { rows } =
		await sql<ActorOverride>`select kind,key_id as "keyId",decided_at as at from actor_overrides
		where site_id=${site}::uuid and actor_type=${target.type} and actor=${target.actor}`.execute(
			db,
		);
	return rows[0] ?? null;
}

// The same transition for edits and for a session changing owners. Capture
// the locked spans at database precision so no event outside them changes.
export async function applyDecision(
	db: QueryExecutorProvider,
	site: string,
	matches: RawBuilder<unknown>,
	kind: ActorOverride["kind"] | null,
) {
	// A browser batch for a linked user holds the visitor's advisory
	// lock. Wait here so the UPDATE starts with a fresh snapshot that
	// includes every event the batch committed before releasing this row.
	await sql`
		select s.id from sessions s
		where s.site_id = ${site}::uuid and ${matches}
		order by s.id for update
	`.execute(db);
	await sql`
		with changed as (
			update sessions s set
				kind = coalesce(${kind}::text, s.underlying_kind, s.kind),
				underlying_kind = case when ${kind}::text is not null
					then coalesce(s.underlying_kind, s.kind) end
			where s.site_id = ${site}::uuid and ${matches}
				and (${kind}::text is not null or s.underlying_kind is not null)
			returning old.kind as previous, s.kind, s.id, s.visitor_id,
				s.started_at, s.last_activity_at
		)
		update events e set kind = c.kind from changed c
		where c.previous <> c.kind and e.site_id = ${site}::uuid
			and e.session_id = c.id and e.visitor_id = c.visitor_id
			and e.received_at between c.started_at and c.last_activity_at
			and e.kind <> c.kind
	`.execute(db);
}
