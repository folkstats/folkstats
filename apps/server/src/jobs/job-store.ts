/**
 * Every read and write of the `jobs` table (#63, migration `jobs`) goes
 * through this. The Postgres store is `pg-job-store.ts`. The runner decides
 * what a result means, and the store only writes it.
 */

export type JobState = "pending" | "running" | "dead";

/** One row of `jobs`, the next run of one schedule and its last outcomes. */
export interface JobRow {
	name: string;
	state: JobState;
	runAt: Date;
	attempts: number;
	lockedUntil: Date | null;
	lastStartedAt: Date | null;
	lastSuccessAt: Date | null;
	lastFailureAt: Date | null;
	lastErrorClass: string | null;
	lastErrorCode: string | null;
}

/** What the claim needs to know of each schedule it may claim. */
export interface ClaimRules {
	maxAttempts: number;
	leaseMs: number;
	everyMs: number;
}

/** A job this process holds. The token proves it when the outcome is written. */
export interface Claim {
	name: string;
	token: string;
	/** Time recorded at claim, on the store's clock (#236). */
	startedAt: Date;
	/** The attempt this is, counted from 1. */
	attempts: number;
}

export type ClaimResult =
	| { kind: "claimed"; claim: Claim }
	/**
	 * A holder died or overran on its last attempt. The row is now `dead`
	 * until its next slot, and nothing was claimed.
	 */
	| { kind: "expired"; name: string; attempts: number };

/** The outcome of a failed attempt, decided by the runner. */
export interface Failure {
	state: "pending" | "dead";
	/** How long after the failure the next attempt is due. */
	afterMs: number;
	errorClass: string;
	errorCode: string | null;
}

/**
 * The time a store writes and compares with. Null is the database's own
 * clock (`clock_timestamp()`), which the runner gives in the server, so every
 * stored time of the jobs and every judgement of them comes from one clock
 * whatever the clock of each server says. A test gives a Date and holds it.
 */
export type StoreClock = Date | null;

/** The database's clock and the runner's last tick, read in one statement. */
export interface JobSnapshot {
	now: Date;
	seenAt: Date | null;
}

export interface JobStore {
	/** Adds a row due at `now` for each name that has none. */
	ensure(names: readonly string[], now: StoreClock): Promise<void>;
	/**
	 * Claims one due job of the names in `rules`, the one due first, or gives
	 * null when none is due. A row another process holds is skipped and never
	 * waited for. A row whose holder's lease passed is due again. Its attempt
	 * counts as a failure, and on the last attempt the row is made `dead`.
	 */
	claim(
		rules: ReadonlyMap<string, ClaimRules>,
		now: StoreClock,
	): Promise<ClaimResult | null>;
	/**
	 * Records a success, with the next run `everyMs` later. False when the
	 * claim was no longer this process's.
	 */
	succeed(claim: Claim, now: StoreClock, everyMs: number): Promise<boolean>;
	/** Records a failure. False when the claim was no longer this process's. */
	fail(claim: Claim, now: StoreClock, failure: Failure): Promise<boolean>;
	/**
	 * Gives a claim back without an outcome, at shutdown, so the job is due at
	 * once and its attempt does not count. False when it was not this
	 * process's any more.
	 */
	release(claim: Claim, now: StoreClock): Promise<boolean>;
	/** Every row, for the health route. */
	list(): Promise<JobRow[]>;
	/** Records that a runner ticked at `now`. Never moves the time back. */
	beat(now: StoreClock): Promise<void>;
	/** The database's clock and when a runner last ticked, or null when none ever has. */
	snapshot(): Promise<JobSnapshot>;
}

/** The class name a claim whose lease passed is recorded with. */
export const LEASE_EXPIRED = "LeaseExpired";
