import pg from "pg";

/**
 * Vacuum for a plan test (#207, #276). A plan test fills tables, then
 * requires plans that are only right on pages a vacuum has marked
 * all-visible, such as an index-only scan with no heap fetches. This module
 * makes that state and checks that it holds.
 *
 * A vacuum marks a page only when every row on it is older than the oldest
 * snapshot it must respect, and for a table of one database it respects the
 * backends of that database only. A transaction in another database of the
 * server does not stop it by itself. It does through a snapshot taken in this
 * database while it is open, because a snapshot holds every transaction that
 * was running anywhere when it was taken. In a full run that snapshot is an
 * autovacuum worker analyzing a table of the scratch database, and the
 * transaction is one of another test file. Measured on Postgres 19.0 on
 * 2026-12-11 (#276), the vacuum then marked none of the pages written after
 * that transaction began.
 *
 * So a plan test calls `stopAutovacuum` on the tables it fills before it
 * fills them, which leaves no autovacuum worker on them and makes their
 * statistics the test's own, and `vacuumForPlans` once they are filled.
 * Autovacuum can still analyze a system catalog of the scratch database,
 * which no storage parameter can stop, so `vacuumForPlans` checks the state
 * it made and vacuums again once nothing else in the database holds a
 * snapshot, within a bound.
 */

/** A backend of the database that held a snapshot or a transaction id. */
export interface Holder {
	backendType: string;
	query: string;
}

export interface Vacuumed {
	/** The tables vacuumed, with each partitioned table replaced by its partitions. */
	tables: string[];
	/** How many times the tables were vacuumed. One when nothing held them back. */
	rounds: number;
	/** What held a snapshot while the tables waited for a second round. */
	holders: Holder[];
}

export interface VacuumOptions {
	/** How long the tables may wait for the database to be quiet, in milliseconds. */
	boundMs?: number;
	/** Called once each time the vacuum left pages unmarked, before it waits. For the helper's own tests. */
	onUnmarked?: (holders: Holder[]) => Promise<void> | void;
}

const DEFAULT_BOUND_MS = 10_000;
const POLL_MS = 100;

/** The named tables, with a partitioned table replaced by its partitions. */
export async function leafTables(
	pool: pg.Pool,
	names: readonly string[],
): Promise<string[]> {
	// `pg_partition_tree` gives no row for a table that is not partitioned
	// and not a partition, so such a table stands for itself.
	const { rows } = await pool.query<{ name: string }>(
		`select c.relname as name
		 from unnest($1::text[]) with ordinality as n(name, i)
		 cross join lateral (select quote_ident(n.name)::regclass as oid) r
		 cross join lateral (
			select t.relid from pg_partition_tree(r.oid) t where t.isleaf
			union all
			select r.oid where not exists (select from pg_partition_tree(r.oid))
		 ) l
		 join pg_class c on c.oid = l.relid
		 order by n.i, c.relname`,
		[names],
	);
	return rows.map((row) => row.name);
}

/**
 * Switches autovacuum off on the named tables and on every partition of a
 * partitioned one, in the scratch database only. Call it after the
 * partitions exist and before the rows are written.
 */
export async function stopAutovacuum(
	pool: pg.Pool,
	names: readonly string[],
): Promise<void> {
	for (const name of await leafTables(pool, names)) {
		await pool.query(
			`alter table ${pg.escapeIdentifier(name)} set (autovacuum_enabled = off)`,
		);
	}
}

async function holdersOf(pool: pg.Pool): Promise<Holder[]> {
	const { rows } = await pool.query<{ backend_type: string; query: string }>(
		`select backend_type, left(query, 80) as query
		 from pg_stat_activity
		 where datname = current_database() and pid <> pg_backend_pid()
		   and (backend_xmin is not null or backend_xid is not null)
		 order by pid`,
	);
	return rows.map((row) => ({
		backendType: row.backend_type,
		query: row.query,
	}));
}

interface TableState {
	name: string;
	pages: number;
	visible: number;
	analyzed: boolean;
}

async function stateOf(
	pool: pg.Pool,
	tables: readonly string[],
): Promise<TableState[]> {
	const { rows } = await pool.query<TableState>(
		`select c.relname as name, c.relpages as pages,
			c.relallvisible as visible, c.reltuples >= 0 as analyzed
		 from pg_class c
		 where c.relname = any($1::text[]) and c.relnamespace = current_schema()::regnamespace
		 order by c.relname`,
		[tables],
	);
	return rows;
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/**
 * Vacuums and analyzes the named tables, and every partition of a
 * partitioned one, until every page of each is marked all-visible and each
 * is analyzed. When a round leaves pages unmarked it waits until no other
 * backend of the database holds a snapshot or a transaction id, and vacuums
 * those tables again. It throws when that has not happened within
 * `boundMs`, and names the tables and what held them. Call it while the
 * pool runs nothing else.
 */
export async function vacuumForPlans(
	pool: pg.Pool,
	names: readonly string[],
	options: VacuumOptions = {},
): Promise<Vacuumed> {
	const bound = options.boundMs ?? DEFAULT_BOUND_MS;
	const tables = await leafTables(pool, names);
	const started = Date.now();
	const holders: Holder[] = [];
	const note = (found: Holder[]) => {
		for (const h of found) {
			if (
				!holders.some(
					(o) => o.backendType === h.backendType && o.query === h.query,
				)
			) {
				holders.push(h);
			}
		}
	};
	let pending = tables;
	let rounds = 0;
	for (;;) {
		rounds += 1;
		for (const name of pending) {
			await pool.query(`vacuum (analyze) ${pg.escapeIdentifier(name)}`);
		}
		const state = await stateOf(pool, tables);
		const missing = tables.filter((t) => !state.some((s) => s.name === t));
		if (missing.length > 0) {
			throw new Error(`No table named ${missing.join(", ")}.`);
		}
		const short = state.filter((s) => s.visible !== s.pages || !s.analyzed);
		if (short.length === 0) return { tables, rounds, holders };
		pending = short.map((s) => s.name);
		const found = await holdersOf(pool);
		note(found);
		if (Date.now() - started > bound) {
			const tablesText = short
				.map(
					(s) =>
						`${s.name} has ${s.visible} of ${s.pages} pages all-visible${s.analyzed ? "" : " and is not analyzed"}`,
				)
				.join(", ");
			const heldText =
				holders.length === 0
					? "Nothing else in the database held a snapshot"
					: `Held by ${holders.map((h) => `${h.backendType} (${h.query})`).join(", ")}`;
			throw new Error(
				`The vacuum left pages unmarked after ${rounds} rounds in ${bound} ms. ${tablesText}. ${heldText}.`,
			);
		}
		await options.onUnmarked?.(found);
		// Wait for the database to be quiet, then vacuum again. Past the bound
		// one more round runs, and then the check above throws.
		while (Date.now() - started <= bound) {
			const now = await holdersOf(pool);
			note(now);
			if (now.length === 0) break;
			await sleep(POLL_MS);
		}
	}
}
