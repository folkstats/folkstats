import { Kysely, PostgresDialect, sql } from "kysely";
import type pg from "pg";
import type {
	BotCountQuery,
	BotCountRow,
	BotCountStore,
	BotCounts,
} from "./bot-count-store.js";

/** The counts of declared bots in Postgres (#57, migration 0025). */
export class PgBotCountStore implements BotCountStore {
	private readonly db: Kysely<Record<string, never>>;

	constructor(pool: pg.Pool) {
		// The pool belongs to the caller. Kysely is not destroyed here.
		this.db = new Kysely<Record<string, never>>({
			dialect: new PostgresDialect({ pool }),
		});
	}

	async addBotCounts(rows: BotCountRow[], pathCap: number): Promise<void> {
		if (rows.length === 0) return;
		// One statement. The rows of one key are added together first, because
		// one statement cannot change a row twice, and the rows of a site that is
		// gone are skipped. Then the cap. A path the table already holds for its
		// site, day and bot keeps its own row. A new path takes one of the places
		// left under the cap, the most counted first, and the rest of the new
		// paths go to the bot's `other` row, whose path is null.
		await sql`
			with given as (
				select r.site_id, r.day, r.bot, r.path, sum(r.count) as count
				from unnest(
					${rows.map((row) => row.siteId)}::uuid[],
					${rows.map((row) => row.day)}::date[],
					${rows.map((row) => row.bot)}::text[],
					${rows.map((row) => row.path)}::text[],
					${rows.map((row) => row.count)}::bigint[]
				) as r(site_id, day, bot, path, count)
				where exists (select 1 from sites s where s.id = r.site_id)
				group by r.site_id, r.day, r.bot, r.path
			),
			judged as (
				select g.*,
					g.path is null or exists (
						select 1 from declared_bot_counts c
						where c.site_id = g.site_id and c.day = g.day
							and c.bot = g.bot and c.path = g.path
					) as held
				from given g
			),
			used as (
				select k.site_id, k.day, k.bot, (
					select count(*) from declared_bot_counts c
					where c.site_id = k.site_id and c.day = k.day
						and c.bot = k.bot and c.path is not null
				) as n
				from (select distinct site_id, day, bot from given) k
			),
			placed as (
				select j.site_id, j.day, j.bot, j.count,
					case
						when j.held then j.path
						when u.n + row_number() over (
							partition by j.site_id, j.day, j.bot, j.held
							order by j.count desc, j.path
						) <= ${pathCap}::int then j.path
						else null
					end as path
				from judged j
				join used u on u.site_id = j.site_id and u.day = j.day and u.bot = j.bot
			)
			insert into declared_bot_counts (site_id, day, bot, path, count)
			select site_id, day, bot, path, sum(count)
			from placed
			group by site_id, day, bot, path
			on conflict (site_id, day, bot, path)
				do update set count = declared_bot_counts.count + excluded.count`.execute(
			this.db,
		);
	}

	async listBotCounts(query: BotCountQuery): Promise<BotCounts> {
		const where = sql`site_id = ${query.siteId}::uuid
			and day between ${query.from}::date and ${query.to}::date
			${query.bot === undefined ? sql`` : sql`and bot = ${query.bot}::text`}`;
		const bots = await sql<{ bot: string; count: string }>`
			select bot, sum(count)::text as count
			from declared_bot_counts
			where ${where}
			group by bot
			order by sum(count) desc, bot`.execute(this.db);
		const days = await sql<{ day: string; bot: string; count: string }>`
			select to_char(day, 'YYYY-MM-DD') as day, bot, sum(count)::text as count
			from declared_bot_counts
			where ${where}
			group by day, bot
			order by day, bot`.execute(this.db);
		// One row more than asked, to know whether the list is whole.
		const paths = await sql<{
			bot: string;
			path: string | null;
			count: string;
		}>`
			select bot, path, sum(count)::text as count
			from declared_bot_counts
			where ${where}
			group by bot, path
			order by sum(count) desc, bot, path nulls last
			limit ${query.pathLimit + 1}::int`.execute(this.db);
		return {
			bots: bots.rows.map((row) => ({
				bot: row.bot,
				count: Number(row.count),
			})),
			days: days.rows.map((row) => ({
				day: row.day,
				bot: row.bot,
				count: Number(row.count),
			})),
			paths: paths.rows.slice(0, query.pathLimit).map((row) => ({
				bot: row.bot,
				path: row.path,
				count: Number(row.count),
			})),
			pathsComplete: paths.rows.length <= query.pathLimit,
		};
	}
}
