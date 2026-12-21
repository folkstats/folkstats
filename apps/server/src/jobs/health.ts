import { DEFAULT_GRACE_MS, type JobDefinition } from "./definition.js";
import type { JobRow } from "./job-store.js";

export const JOB_HEALTH_STATES = [
	"never_ran",
	"failing",
	"overdue",
	"ok",
] as const;
export type JobHealthState = (typeof JOB_HEALTH_STATES)[number];

export interface JobHealth {
	name: string;
	summary: string;
	everyMs: number;
	state: JobHealthState;
	overdue: boolean;
	running: boolean;
	attempts: number;
	nextRunAt: Date | null;
	lastStartedAt: Date | null;
	lastSuccessAt: Date | null;
	lastFailureAt: Date | null;
	lastErrorClass: string | null;
	lastErrorCode: string | null;
}

/**
 * What the health route says of one schedule, from its row and a clock. The
 * row is the table's, never the memory of a process, so every server and a
 * restarted one say the same.
 *
 * `never_ran`: no attempt has finished, or there is no row at all. Never ok.
 * `failing`: the last attempt failed after the last success, or none succeeded.
 * `overdue`: the run was due longer ago than the grace and has not finished.
 * `ok`: none of these. They are judged in that order, and `overdue` is also
 * given as a flag of its own, because a job that never ran or is failing can
 * be late too.
 */
export function healthOf(
	definition: Pick<JobDefinition, "name" | "summary" | "everyMs" | "graceMs">,
	row: JobRow | undefined,
	now: Date,
): JobHealth {
	const graceMs = definition.graceMs ?? DEFAULT_GRACE_MS;
	const overdue =
		row !== undefined && now.getTime() - row.runAt.getTime() > graceMs;
	const success = row?.lastSuccessAt ?? null;
	const failure = row?.lastFailureAt ?? null;
	let state: JobHealthState;
	if (success === null && failure === null) state = "never_ran";
	else if (
		failure !== null &&
		(success === null || failure.getTime() > success.getTime())
	)
		state = "failing";
	else if (overdue) state = "overdue";
	else state = "ok";
	return {
		name: definition.name,
		summary: definition.summary,
		everyMs: definition.everyMs,
		state,
		overdue,
		running:
			row?.state === "running" &&
			row.lockedUntil !== null &&
			row.lockedUntil.getTime() > now.getTime(),
		attempts: row?.attempts ?? 0,
		nextRunAt: row?.runAt ?? null,
		lastStartedAt: row?.lastStartedAt ?? null,
		lastSuccessAt: success,
		lastFailureAt: failure,
		lastErrorClass: row?.lastErrorClass ?? null,
		lastErrorCode: row?.lastErrorCode ?? null,
	};
}

/**
 * How long after its last tick a runner counts as gone. A runner writes at
 * most once a minute, at the start of a tick and after each job, and ticks
 * every 10 seconds, so 3 minutes is a heartbeat and several ticks. A single
 * job that runs longer than this makes a live runner look gone until it ends.
 */
export const RUNNER_STALE_MS = 3 * 60_000;

export const RUNNER_STATES = ["seen", "not_seen", "never_seen"] as const;
export type RunnerState = (typeof RUNNER_STATES)[number];

/**
 * Whether any server runs the jobs. `never_seen` when no runner ever ticked,
 * `not_seen` when the last tick is older than RUNNER_STALE_MS, `seen`
 * otherwise. The rows of `jobs` cannot say this. A runner that stops leaves
 * every next run in the future, so each job would read `ok` for up to its
 * interval.
 */
export function runnerHealth(
	seenAt: Date | null,
	now: Date,
): { state: RunnerState; lastSeenAt: Date | null } {
	if (seenAt === null) return { state: "never_seen", lastSeenAt: null };
	return {
		state:
			now.getTime() - seenAt.getTime() > RUNNER_STALE_MS ? "not_seen" : "seen",
		lastSeenAt: seenAt,
	};
}
