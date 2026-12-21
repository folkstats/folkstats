import { randomUUID } from "node:crypto";
import { Kysely, PostgresDialect, sql } from "kysely";
import type pg from "pg";
import {
	type Claim,
	type ClaimResult,
	type ClaimRules,
	type Failure,
	type JobRow,
	type JobSnapshot,
	type JobState,
	type JobStore,
	LEASE_EXPIRED,
	type StoreClock,
} from "./job-store.js";

interface RawRow {
	name: string;
	state: JobState;
	run_at: Date;
	attempts: number;
	locked_until: Date | null;
	last_started_at: Date | null;
	last_success_at: Date | null;
	last_failure_at: Date | null;
	last_error_class: string | null;
	last_error_code: string | null;
}

/** The time to write and compare with. Null is the database's own clock. */
const at = (now: StoreClock) =>
	now === null ? sql`clock_timestamp()` : sql`${now}::timestamptz`;

/** That time plus a whole number of milliseconds. */
const plus = (now: StoreClock, ms: number) =>
	sql`(${at(now)} + ${Math.round(ms)} * interval '1 millisecond')`;

/**
 * The jobs table in Postgres (#63). A claim is one transaction that picks one
 * due row `for update skip locked`, so a second process skips a row the first
 * is claiming and sees it held after the commit. The outcome of an attempt is
 * written only where the row still holds this claim's token.
 *
 * Every time is written and compared with one clock. In the server that is
 * the database's `clock_timestamp()`, so the due times, the leases, the last
 * start, success and failure, the heartbeat and the health route all agree,
 * whatever the clock of each server says. A test gives a Date and holds it.
 */
export class PgJobStore implements JobStore {
	private readonly db: Kysely<Record<string, never>>;

	constructor(pool: pg.Pool) {
		// The pool belongs to the caller. Kysely is not destroyed here.
		this.db = new Kysely<Record<string, never>>({
			dialect: new PostgresDialect({ pool }),
		});
	}

	async ensure(names: readonly string[], now: StoreClock): Promise<void> {
		if (names.length === 0) return;
		// Only names with no row are inserted. An insert that met a row another
		// server holds locked in its claim would wait for that claim to commit.
		// Two servers that add the same new name at once still meet the
		// conflict, and one of them does nothing.
		await sql`
			insert into jobs (name, run_at)
			select n, ${at(now)} from unnest(${[...names]}::text[]) as n
			where not exists (select 1 from jobs where jobs.name = n)
			on conflict (name) do nothing`.execute(this.db);
	}

	async claim(
		rules: ReadonlyMap<string, ClaimRules>,
		now: StoreClock,
	): Promise<ClaimResult | null> {
		const names = [...rules.keys()];
		if (names.length === 0) return null;
		return await this.db.transaction().execute(async (trx) => {
			const found = await sql<{
				name: string;
				state: JobState;
				attempts: number;
			}>`
				select name, state, attempts from jobs
				where name = any(${names}::text[])
					and (
						(state in ('pending', 'dead') and run_at <= ${at(now)})
						or (state = 'running' and locked_until <= ${at(now)})
					)
				order by run_at, name
				limit 1
				for update skip locked`.execute(trx);
			const row = found.rows[0];
			if (row === undefined) return null;
			const rule = rules.get(row.name) as ClaimRules;
			// The holder of a running row whose lease passed died or overran.
			// Its attempt counts as a failure.
			const expired = row.state === "running";
			if (expired && row.attempts >= rule.maxAttempts) {
				await sql`
					update jobs set
						state = 'dead',
						run_at = ${plus(now, rule.everyMs)},
						claim = null,
						locked_until = null,
						last_failure_at = ${at(now)},
						last_error_class = ${LEASE_EXPIRED},
						last_error_code = null
					where name = ${row.name}`.execute(trx);
				return { kind: "expired", name: row.name, attempts: row.attempts };
			}
			// A dead row starts a fresh run at its next slot.
			const attempts = row.state === "dead" ? 1 : row.attempts + 1;
			const token = randomUUID();
			const updated = await sql<{ last_started_at: Date }>`
				update jobs set
					state = 'running',
					attempts = ${attempts},
					claim = ${token}::uuid,
					locked_until = ${plus(now, rule.leaseMs)},
					last_started_at = ${at(now)}
					${
						expired
							? sql`, last_failure_at = ${at(now)}, last_error_class = ${LEASE_EXPIRED}, last_error_code = null`
							: sql``
					}
				where name = ${row.name}
				returning last_started_at`.execute(trx);
			const startedAt = updated.rows[0]?.last_started_at;
			if (!startedAt) throw new Error("Missing job claim time.");
			return {
				kind: "claimed",
				claim: { name: row.name, token, attempts, startedAt },
			};
		});
	}

	/** A delayed effect must still own its unexpired lease. */
	async held(claim: Claim) {
		const result = await sql`select 1 from jobs where name=${claim.name}
		and state='running' and claim=${claim.token}::uuid and locked_until>clock_timestamp()`.execute(
			this.db,
		);
		return result.rows.length === 1;
	}

	async succeed(
		claim: Claim,
		now: StoreClock,
		everyMs: number,
	): Promise<boolean> {
		const result = await sql`
			update jobs set
				state = 'pending',
				attempts = 0,
				run_at = ${plus(now, everyMs)},
				claim = null,
				locked_until = null,
				last_success_at = ${at(now)}
			where name = ${claim.name}
				and state = 'running'
				and claim = ${claim.token}::uuid`.execute(this.db);
		return Number(result.numAffectedRows ?? 0n) === 1;
	}

	async fail(
		claim: Claim,
		now: StoreClock,
		failure: Failure,
	): Promise<boolean> {
		const result = await sql`
			update jobs set
				state = ${failure.state},
				run_at = ${plus(now, failure.afterMs)},
				claim = null,
				locked_until = null,
				last_failure_at = ${at(now)},
				last_error_class = ${failure.errorClass},
				last_error_code = ${failure.errorCode}
			where name = ${claim.name}
				and state = 'running'
				and claim = ${claim.token}::uuid`.execute(this.db);
		return Number(result.numAffectedRows ?? 0n) === 1;
	}

	async release(claim: Claim, now: StoreClock): Promise<boolean> {
		const result = await sql`
			update jobs set
				state = 'pending',
				attempts = greatest(attempts - 1, 0),
				run_at = ${at(now)},
				claim = null,
				locked_until = null
			where name = ${claim.name}
				and state = 'running'
				and claim = ${claim.token}::uuid`.execute(this.db);
		return Number(result.numAffectedRows ?? 0n) === 1;
	}

	async beat(now: StoreClock): Promise<void> {
		await sql`
			insert into job_runner (id, seen_at) values (true, ${at(now)})
			on conflict (id) do update
				set seen_at = greatest(job_runner.seen_at, excluded.seen_at)`.execute(
			this.db,
		);
	}

	async snapshot(): Promise<JobSnapshot> {
		// One statement, so the age of the tick is judged by the clock that
		// wrote it, at one moment.
		const found = await sql<{ now: Date; seen_at: Date | null }>`
			select clock_timestamp() as now,
				(select seen_at from job_runner where id) as seen_at`.execute(this.db);
		const row = found.rows[0] as { now: Date; seen_at: Date | null };
		return { now: row.now, seenAt: row.seen_at };
	}

	async list(): Promise<JobRow[]> {
		const result = await sql<RawRow>`
			select name, state, run_at, attempts, locked_until, last_started_at,
				last_success_at, last_failure_at, last_error_class, last_error_code
			from jobs
			order by name`.execute(this.db);
		return result.rows.map((row) => ({
			name: row.name,
			state: row.state,
			runAt: row.run_at,
			attempts: row.attempts,
			lockedUntil: row.locked_until,
			lastStartedAt: row.last_started_at,
			lastSuccessAt: row.last_success_at,
			lastFailureAt: row.last_failure_at,
			lastErrorClass: row.last_error_class,
			lastErrorCode: row.last_error_code,
		}));
	}
}
