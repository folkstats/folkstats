/**
 * A background job (#63), declared in code. A job is a schedule. It runs
 * every `everyMs` after its last run ended, and it has no payload. A later
 * feature adds one entry to the list in `schedules.ts`, and the job shows in
 * `GET /v1/jobs` and in `doctor` with nothing else to change.
 *
 * The contract of a job. It finishes well within its lease, and it is safe to
 * run twice, also at the same time. The claim keeps two servers from starting
 * it together in the normal case, but not always. A lease that passes while a
 * slow holder still runs, and a claim given back at shutdown while `run` is
 * still in progress in that process, both let another server start it while
 * the first run goes on. So a job takes a lock of its own where two runs must
 * not overlap (as `ensurePartitions` does), or does work that two runs at once
 * cannot harm (as a delete of old rows).
 */
export interface JobDefinition {
	/** Lower case letters, digits and underscores. Written in code, and logged. */
	name: string;
	/** One plain sentence, for the health route. */
	summary: string;
	/** How long after a run ends the next one is due. */
	everyMs: number;
	/** Attempts of one run before it is dead until its next slot. Default 5. */
	maxAttempts?: number;
	/** How long a claim holds before another server may take the job. Default 15 minutes. */
	leaseMs?: number;
	/** How late a run may be before the health route calls it overdue. Default 15 minutes. */
	graceMs?: number;
	/** The work. `now` is the time the store recorded when this attempt started. */
	run(context: { now: Date }): Promise<void>;
}

export const DEFAULT_MAX_ATTEMPTS = 5;
export const DEFAULT_LEASE_MS = 15 * 60_000;
export const DEFAULT_GRACE_MS = 15 * 60_000;
/** The first retry waits this long, and each later one twice the one before. */
export const BACKOFF_BASE_MS = 30_000;
/** No retry waits longer than this. */
export const BACKOFF_CAP_MS = 60 * 60_000;

export const JOB_NAME = /^[a-z][a-z0-9_]{0,47}$/;

/** The wait before the next attempt, after attempt `attempts` failed. */
export function backoffMs(attempts: number): number {
	const exponent = Math.max(0, attempts - 1);
	return Math.min(
		BACKOFF_CAP_MS,
		BACKOFF_BASE_MS * 2 ** Math.min(exponent, 20),
	);
}
