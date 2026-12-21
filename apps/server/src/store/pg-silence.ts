import type pg from "pg";

export interface SilenceSite {
	slug: string;
	time_zone: string;
	email: unknown;
	archived_at: Date | null;
}
interface Episode {
	opened_at: Date;
	time_zone: string;
	window_minutes: number;
	threshold: number;
	recipient_hashes: string[];
}
const readSite =
	"select slug,time_zone,settings->'email' as email,archived_at from sites where id=$1";

export async function readSilenceSite(pool: pg.Pool, id: string) {
	return (await pool.query<SilenceSite>(readSite, [id])).rows[0];
}
export async function readEpisode(db: pg.Pool | pg.PoolClient, id: string) {
	return (
		await db.query<Episode>("select * from silence_alerts where site_id=$1", [
			id,
		])
	).rows[0];
}

export async function clearEpisode(db: pg.PoolClient, id: string) {
	await db.query("delete from silence_alerts where site_id=$1", [id]);
}

export async function openEpisode(
	db: pg.PoolClient,
	id: string,
	episode: Episode,
) {
	await db.query(
		`insert into silence_alerts(site_id,opened_at,time_zone,window_minutes,threshold,recipient_hashes)
     values($1,$2,$3,$4,$5,$6)`,
		[
			id,
			episode.opened_at,
			episode.time_zone,
			episode.window_minutes,
			episode.threshold,
			episode.recipient_hashes,
		],
	);
}

/** Serialize with site edits and commit each episode with all its outbox rows.
 * Sending and budget reads happen later, outside this transaction. */
export async function visitSilenceSites(
	pool: pg.Pool,
	update: (db: pg.PoolClient, site: SilenceSite, id: string) => Promise<void>,
) {
	const sites = await pool.query<{ id: string }>(
		`select id from sites where (archived_at is null and settings->'email'->'silence'='true'::jsonb) or exists(select 1 from silence_alerts where site_id=sites.id) order by id`,
	);
	let failure: unknown;
	for (const { id } of sites.rows) {
		const db = await pool.connect();
		try {
			await db.query("begin");
			const site = (await db.query<SilenceSite>(`${readSite} for update`, [id]))
				.rows[0];
			if (site) await update(db, site, id);
			await db.query("commit");
		} catch (error) {
			// Leave the failed site for the job retry without starving the rest.
			await db.query("rollback");
			failure ??= error;
		} finally {
			db.release();
		}
	}
	if (failure) throw failure;
}
