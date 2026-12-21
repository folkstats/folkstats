import { Kysely, PostgresDialect, sql } from "kysely";
import type pg from "pg";
import type {
	TrafficCountQuery,
	TrafficCountRow,
	TrafficCountStore,
	TrafficCounts,
} from "./traffic-count-store.js";

/** The counts of the traffic rules in Postgres (#114, migration 0030). */
export class PgTrafficCountStore implements TrafficCountStore {
	private readonly db: Kysely<Record<string, never>>;

	constructor(pool: pg.Pool) {
		// The pool belongs to the caller. Kysely is not destroyed here.
		this.db = new Kysely<Record<string, never>>({
			dialect: new PostgresDialect({ pool }),
		});
	}

	async addTrafficCounts(rows: TrafficCountRow[]): Promise<void> {
		if (rows.length === 0) return;
		// One statement. The rows of one key are added together first, because
		// one statement cannot change a row twice, and the rows of a site that is
		// gone are skipped.
		await sql`
			insert into traffic_rule_counts (site_id, day, rule, count)
			select r.site_id, r.day, r.rule, sum(r.count)
			from unnest(
				${rows.map((row) => row.siteId)}::uuid[],
				${rows.map((row) => row.day)}::date[],
				${rows.map((row) => row.rule)}::text[],
				${rows.map((row) => row.count)}::bigint[]
			) as r(site_id, day, rule, count)
			where exists (select 1 from sites s where s.id = r.site_id)
			group by r.site_id, r.day, r.rule
			on conflict (site_id, day, rule)
				do update set count = traffic_rule_counts.count + excluded.count`.execute(
			this.db,
		);
	}

	async listTrafficCounts(query: TrafficCountQuery): Promise<TrafficCounts> {
		const where = sql`site_id = ${query.siteId}::uuid
			and day between ${query.from}::date and ${query.to}::date`;
		const rules = await sql<{ rule: string; count: string }>`
			select rule, sum(count)::text as count
			from traffic_rule_counts
			where ${where}
			group by rule
			order by sum(count) desc, rule`.execute(this.db);
		const days = await sql<{ day: string; rule: string; count: string }>`
			select to_char(day, 'YYYY-MM-DD') as day, rule, sum(count)::text as count
			from traffic_rule_counts
			where ${where}
			group by day, rule
			order by day, rule`.execute(this.db);
		return {
			rules: rules.rows.map((row) => ({
				rule: row.rule,
				count: Number(row.count),
			})),
			days: days.rows.map((row) => ({
				day: row.day,
				rule: row.rule,
				count: Number(row.count),
			})),
		};
	}
}
