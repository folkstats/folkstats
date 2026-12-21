import { type QueryExecutorProvider, sql } from "kysely";
import type { Credential, PersistentStore } from "./event-store.js";

// A link rechecks under row locks after acquiring the visitor's lane.
// A concurrent revoke or policy change therefore wins or waits for the link.
export async function activeVisitor(
	db: QueryExecutorProvider,
	siteId: string,
	credential: Credential,
	at: Date,
	lock = false,
) {
	const { rows } = await sql<{ visitor_id: Buffer }>`
 select p.visitor_id from persistent_visitors p join sites s on s.id=p.site_id
 where s.id=${siteId}::uuid and s.archived_at is null and s.analytics_mode='extended'
 and s.settings->>'identity_mode'='persistent' and s.settings->>'identity_generation'=p.generation::text
 and p.generation=${credential.generation}::uuid and p.credential_hash=${credential.hash} and p.expires_at>${at}
 ${lock ? sql`for share of p,s` : sql``}`.execute(db);
	return rows[0]?.visitor_id ?? null;
}
export function pgPersistence(db: QueryExecutorProvider): PersistentStore {
	return {
		async isBlocked(siteId, credential, at) {
			const { rows } =
				await sql`select 1 from actor_blocks where site_id=${siteId}::uuid and kind='cookie'
 and digest=sha256(uuid_send(${credential.generation}::uuid)||${credential.hash}::bytea)
 and expires_at>${at}`.execute(db);
			return rows.length > 0;
		},
		read: (siteId, credential, at) => activeVisitor(db, siteId, credential, at),
		async issue(siteId, credential, visitor, expires) {
			const result =
				await sql`insert into persistent_visitors(site_id,generation,credential_hash,visitor_id,expires_at)
 select id,${credential.generation}::uuid,${credential.hash},${visitor},${expires}
 from sites where id=${siteId}::uuid and archived_at is null and analytics_mode='extended'
 and settings->>'identity_mode'='persistent' and settings->>'identity_generation'=${credential.generation}
 for share on conflict do nothing returning 1`.execute(db);
			return result.rows.length === 1;
		},
		async revoke(siteId, hash) {
			await sql`delete from persistent_visitors where site_id=${siteId}::uuid and credential_hash=${hash}`.execute(
				db,
			);
		},
	};
}
