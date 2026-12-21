import {
	errorBodySchema,
	type MailHealth,
	mailHealthSchema,
} from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { AppEnv } from "../app.js";
import type { JobDefinition } from "./definition.js";
import {
	healthOf,
	JOB_HEALTH_STATES,
	RUNNER_STALE_MS,
	RUNNER_STATES,
	runnerHealth,
} from "./health.js";
import type { JobStore } from "./job-store.js";

/**
 * The health of the background jobs (#63), seen from outside. It reads the
 * table every time and never the memory of the process, so a restart, or a
 * server that runs no jobs, answers the same as the server that ran them.
 * A process that is down answers nothing, which the outside check on
 * `/health` covers.
 *
 * For the `read` scope. The jobs belong to the install, so a key restricted
 * to one site is refused, as on `GET /v1/migrations`. Nothing in the answer
 * was written by a visitor. The names and sentences are the server's code,
 * and an error is its class name and driver code. Whether any runner is
 * alive comes from its heartbeat, because the job rows cannot tell.
 */

const requestIdHeader = z.object({
	"x-request-id": z.string().describe("Made by the server for each request."),
});

const errorResponse = (description: string) => ({
	description,
	content: { "application/json": { schema: errorBodySchema } },
	headers: requestIdHeader,
});

const time = (description: string) =>
	z.iso.datetime().nullable().describe(description);

const jobHealthSchema = z
	.object({
		name: z
			.string()
			.describe("The schedule's name, written in the server's code."),
		summary: z.string().describe("What the job does, in one sentence."),
		every_seconds: z
			.number()
			.int()
			.describe("How long after a run ends the next one is due."),
		state: z
			.enum(JOB_HEALTH_STATES)
			.describe(
				"`never_ran` when no attempt has finished, which is never healthy. `failing` when the last attempt failed after the last success, or no attempt ever succeeded. `overdue` when the run was due longer ago than its grace and has not finished, which is what a stopped runner looks like. `ok` otherwise. They are judged in that order.",
			),
		overdue: z
			.boolean()
			.describe(
				"Whether the run was due longer ago than its grace and has not finished. Shown apart from `state`, because a job that never ran or is failing can be late too.",
			),
		running: z
			.boolean()
			.describe(
				"Whether a server holds the job now and its lease has not passed.",
			),
		attempts: z
			.number()
			.int()
			.describe(
				"Attempts of the current run, 0 after a success. A failing job shows how many times in a row it failed.",
			),
		next_run_at: time(
			"When the next attempt is due, or null when no server has ever looked at this schedule.",
		),
		last_started_at: time("When an attempt last started, or null."),
		last_success_at: time("When an attempt last succeeded, or null."),
		last_failure_at: time("When an attempt last failed, or null."),
		last_error_class: z
			.string()
			.nullable()
			.describe(
				"The class name of the last failure's error, or `LeaseExpired` when its server died or overran. Never the message of an error.",
			),
		last_error_code: z
			.string()
			.nullable()
			.describe("The driver or system code of that error, or null."),
	})
	.meta({ id: "JobHealth" });

const runnerSchema = z
	.object({
		state: z
			.enum(RUNNER_STATES)
			.describe(
				"Whether any server on this database runs the jobs. `seen` when a runner ticked within `stale_after_seconds`. `not_seen` when its last tick is older, which is what a runner that stopped looks like, while every job row may still read `ok` until its next run is due. `never_seen` when no runner ever ticked, as on a fresh install before the first tick. Only `seen` is healthy.",
			),
		last_seen_at: z.iso
			.datetime()
			.nullable()
			.describe(
				"When a runner last ticked, or null when none ever has. A runner writes it at most about once a minute.",
			),
		stale_after_seconds: z
			.number()
			.int()
			.describe("How old the last tick may be before the state is `not_seen`."),
	})
	.meta({ id: "JobRunner" });

const jobsSchema = z
	.object({
		as_of: z.iso
			.datetime()
			.describe("The server's clock when the states were worked out."),
		this_server_runs_jobs: z
			.boolean()
			.describe(
				"Whether the server that answered runs jobs. One with `METRICS_JOBS=off` answers from the table all the same. Whether any server runs them is `runner`.",
			),
		runner: runnerSchema,
		email_outbox: mailHealthSchema
			.nullable()
			.describe(
				"Outstanding mail by site, kind, state and last evaluated daily cap. Null when this server cannot check.",
			),
		jobs: z
			.array(jobHealthSchema)
			.describe("One entry for each schedule this server's code declares."),
	})
	.meta({ id: "Jobs" });

export const jobsRoute = createRoute({
	method: "get",
	path: "/jobs",
	summary: "The health of the background jobs",
	description:
		"Each background job with its last start, success and failure, whether it is overdue, and one state of `never_ran`, `failing`, `overdue` and `ok`. Read from the database each time, so every server gives the same answer, whether it runs jobs or not. A server that is down gives none, so check `/health` from outside too. Needs the owner's session, or an API key with the `read` scope in `Authorization: Bearer`. A key restricted to one site is refused, because the jobs belong to the install. It answers 500 when the database does not answer.",
	responses: {
		200: {
			description: "One entry for each job.",
			content: { "application/json": { schema: jobsSchema } },
			headers: requestIdHeader,
		},
		401: errorResponse(
			"No live session of the owner and no live API key. Sign in first, or send a key.",
		),
		403: errorResponse(
			"Signed in with the cookie but the CSRF token is wrong, or an API key without the `read` scope, or a key restricted to one site.",
		),
		500: errorResponse(
			"An unexpected error, such as a database that does not answer. Every route can answer this.",
		),
	},
});

export interface JobRouteDeps {
	definitions: readonly Pick<
		JobDefinition,
		"name" | "summary" | "everyMs" | "graceMs"
	>[];
	store: JobStore;
	email?: () => Promise<MailHealth[]>;
	/** Whether this process runs a job runner (`METRICS_JOBS`). */
	runsHere: boolean;
	/**
	 * Judge with the database's clock, the one every stored time of the jobs
	 * is written with in the server. Without it, `now`, which a test holds.
	 */
	databaseClock?: boolean;
	now: () => Date;
}

const iso = (at: Date | null) => at?.toISOString() ?? null;

export function mountJobRoutes(v1: OpenAPIHono<AppEnv>, deps: JobRouteDeps) {
	v1.openapi(jobsRoute, async (c) => {
		const rows = new Map((await deps.store.list()).map((r) => [r.name, r]));
		const snapshot = await deps.store.snapshot();
		const now = deps.databaseClock === true ? snapshot.now : deps.now();
		const runner = runnerHealth(snapshot.seenAt, now);
		return c.json(
			{
				as_of: now.toISOString(),
				email_outbox: deps.email ? await deps.email() : null,
				this_server_runs_jobs: deps.runsHere,
				runner: {
					state: runner.state,
					last_seen_at: iso(runner.lastSeenAt),
					stale_after_seconds: RUNNER_STALE_MS / 1000,
				},
				jobs: deps.definitions.map((definition) => {
					const h = healthOf(definition, rows.get(definition.name), now);
					return {
						name: h.name,
						summary: h.summary,
						every_seconds: Math.round(h.everyMs / 1000),
						state: h.state,
						overdue: h.overdue,
						running: h.running,
						attempts: h.attempts,
						next_run_at: iso(h.nextRunAt),
						last_started_at: iso(h.lastStartedAt),
						last_success_at: iso(h.lastSuccessAt),
						last_failure_at: iso(h.lastFailureAt),
						last_error_class: h.lastErrorClass,
						last_error_code: h.lastErrorCode,
					};
				}),
			},
			200,
		);
	});
}
