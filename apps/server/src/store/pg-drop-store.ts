import { isDropReason } from "@folkstats/core";
import { Kysely, PostgresDialect, sql } from "kysely";
import type pg from "pg";
import type { DropCount, DropQuery, DropRow, DropStore } from "./drop-store.js";

/** The drop counts in Postgres (#66, migration 0017). */
export class PgDropStore implements DropStore {
	private readonly db: Kysely<Record<string, never>>;

	constructor(pool: pg.Pool) {
		// The pool belongs to the caller. Kysely is not destroyed here.
		this.db = new Kysely<Record<string, never>>({
			dialect: new PostgresDialect({ pool }),
		});
	}

	async addDrops(rows: DropRow[]): Promise<void> {
		if (rows.length === 0) return;
		// One statement. Rows of one key are added together first, because one
		// statement cannot change a row twice. The test on `sites` skips the rows of a site that is
		// gone, so a count never fails the batch it is in. A row with no site
		// is the install's.
		await sql`
			insert into ingest_drops (site_id, day, reason, count)
			select r.site_id, r.day, r.reason, sum(r.count)
			from unnest(
				${rows.map((row) => row.siteId)}::uuid[],
				${rows.map((row) => row.day)}::date[],
				${rows.map((row) => row.reason)}::text[],
				${rows.map((row) => row.count)}::bigint[]
			) as r(site_id, day, reason, count)
			where r.site_id is null
				or exists (select 1 from sites s where s.id = r.site_id)
			group by r.site_id, r.day, r.reason
			on conflict (site_id, day, reason)
				do update set count = ingest_drops.count + excluded.count`.execute(
			this.db,
		);
	}

	async listDrops(query: DropQuery): Promise<DropCount[]> {
		const site =
			query.siteId === null
				? sql`site_id is null`
				: sql`site_id = ${query.siteId}::uuid`;
		const result = await sql<{ day: string; reason: string; count: string }>`
			select to_char(day, 'YYYY-MM-DD') as day, reason, count::text as count
			from ingest_drops
			where ${site}
				and day between ${query.from}::date and ${query.to}::date
			order by day, reason`.execute(this.db);
		// A reason the code does not know, such as one from a newer version, is
		// left out rather than named as something it is not.
		return result.rows.flatMap((row) =>
			isDropReason(row.reason)
				? [{ day: row.day, reason: row.reason, count: Number(row.count) }]
				: [],
		);
	}
}
