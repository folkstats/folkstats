import { createHmac } from "node:crypto";
import { type QueryExecutorProvider, sql } from "kysely";

export function actorHasher(keyHex: string) {
	const key = createHmac("sha256", Buffer.from(keyHex, "hex"))
		.update("molted-metrics objections v1")
		.digest();
	return (site: string, kind: "user" | "key", actor: string) =>
		createHmac("sha256", key)
			.update(JSON.stringify([site.toLowerCase(), kind, actor]))
			.digest("hex");
}
export type ActorHasher = ReturnType<typeof actorHasher>;

// Writers share this lock until commit. An action takes it exclusively,
// then reads again, so stale queued snapshots cannot undo a deletion.
export async function guardWrites(trx: QueryExecutorProvider) {
	await sql`lock table actor_blocks in share mode`.execute(trx);
}

export type Subject = {
	siteId: string;
	userId?: string | null;
	sessionId?: string | null;
	visitorId?: Buffer | null;
};

/** One check per batch. Only a user id is guessable. Session ids and
 * persistent visitor ids are random 128-bit values. All match by site. */
export async function blocked(
	db: QueryExecutorProvider,
	hash: ActorHasher,
	items: Subject[],
) {
	// Use independent equality joins on the primary key. A broad OR over
	// every block of a site would compare each event with its complete history.
	const verifiers = new Map<string, string>();
	for (const item of items)
		if (item.userId && !verifiers.has(item.siteId))
			verifiers.set(item.siteId, hash(item.siteId, "key", ""));
	const { rows } = await sql<{ n: number; wrong_key: boolean }>`
   with subjects as (
     select x.n::int-1 as n, x.site_id,
       decode(x.account,'hex') as account,
       sha256(uuid_send(x.site_id)||uuid_send(x.session_id)) as session,
       sha256(uuid_send(x.site_id)||decode(x.visitor,'hex')) as visitor
     from unnest(
       ${items.map((x) => x.siteId)}::uuid[],
       ${items.map((x) => (x.userId ? hash(x.siteId, "user", x.userId) : null))}::text[],
       ${items.map((x) => x.sessionId ?? null)}::uuid[],
       ${items.map((x) => x.visitorId?.toString("hex") ?? null)}::text[]
     ) with ordinality as x(site_id,account,session_id,visitor,n)
   )
   select x.n, false as wrong_key
   from subjects x cross join lateral (values
     ('user',x.account),('session',x.session),('visitor',x.visitor)
   ) as m(kind,digest)
   join actor_blocks b on b.site_id=x.site_id and b.kind=m.kind and b.digest=m.digest
   where m.digest is not null and (b.expires_at is null or b.expires_at>now())
   union all
   select -1, true from actor_blocks b
   join unnest(${[...verifiers.keys()]}::uuid[],${[...verifiers.values()]}::text[]) as v(site_id,verifier)
     on b.site_id=v.site_id and b.kind='key' and b.digest<>decode(v.verifier,'hex')
 `.execute(db);
	if (rows.some((x) => x.wrong_key))
		throw new Error("The objection key does not match.");
	return new Set(rows.map((x) => x.n));
}
