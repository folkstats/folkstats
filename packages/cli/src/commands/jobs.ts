import type { components } from "@folkstats/api-client";
import { answer } from "../client.js";
import type { CommandContext } from "../command.js";
import { fields, printJson, table } from "../output.js";

/**
 * `folkstats jobs` (#63), a client of `GET /v1/jobs`. It shows each
 * background job and judges nothing beyond what the server says. `doctor`
 * judges, in its `jobs` check.
 */

type Jobs = components["schemas"]["Jobs"];
type JobRunner = components["schemas"]["JobRunner"];

/**
 * What is wrong with the runner, in one sentence, or null when one ticked
 * within the limit. Shared with `doctor`. It never says another server runs
 * the jobs, which nothing can know.
 */
export function runnerProblem(runner: JobRunner): string | null {
	if (runner.state === "seen") return null;
	if (runner.state === "never_seen" || runner.last_seen_at === null) {
		return "No server has run jobs on this database yet.";
	}
	return `No server has run jobs since ${runner.last_seen_at}, longer ago than ${Math.round(runner.stale_after_seconds / 60)} minutes.`;
}

/** An interval in the largest whole unit, such as 24h or 90s. */
export function everyText(seconds: number): string {
	if (seconds % 86_400 === 0 && seconds >= 86_400 * 2)
		return `${seconds / 86_400}d`;
	if (seconds % 3_600 === 0) return `${seconds / 3_600}h`;
	if (seconds % 60 === 0) return `${seconds / 60}m`;
	return `${seconds}s`;
}

export async function jobs(context: CommandContext): Promise<void> {
	const found: Jobs = await answer(context.api().GET("/v1/jobs"));
	if (context.json) {
		printJson(context.io, found);
		return;
	}
	context.io.out(
		fields([
			["runner", found.runner.state],
			["last seen", found.runner.last_seen_at ?? "never"],
		]),
	);
	context.io.out("");
	context.io.out(
		table(
			[
				"NAME",
				"STATE",
				"OVERDUE",
				"EVERY",
				"LAST SUCCESS",
				"LAST FAILURE",
				"ERROR",
				"NEXT RUN",
			],
			found.jobs.map((job) => [
				job.name,
				job.state,
				job.overdue ? "yes" : "no",
				everyText(job.every_seconds),
				job.last_success_at ?? "never",
				job.last_failure_at ?? "never",
				job.last_error_class === null
					? ""
					: [job.last_error_class, job.last_error_code ?? ""].join(" ").trim(),
				job.next_run_at ?? "not yet",
			]),
		),
	);
	if (found.email_outbox?.length) {
		context.io.out("");
		context.io.out(
			table(
				["EMAIL SITE", "KIND", "STATE", "DAILY CAP", "COUNT"],
				found.email_outbox.map((row) => [
					row.site_id,
					row.kind,
					row.state,
					row.daily_cap?.toString() ?? "unknown",
					String(row.count),
				]),
			),
		);
	}
	const notes: string[] = [];
	const problem = runnerProblem(found.runner);
	if (problem !== null) {
		notes.push(
			`${problem} Until a server with METRICS_JOBS on runs, every job's state above can read ok while nothing runs.`,
		);
	}
	if (found.jobs.some((job) => job.state === "never_ran")) {
		notes.push(
			"A job that never_ran is not healthy. On a server that started a minute ago it means nothing yet. Later it means no server runs jobs.",
		);
	}
	if (!found.this_server_runs_jobs) {
		notes.push(
			"The server that answered runs no jobs, because its METRICS_JOBS is off.",
		);
	}
	if (notes.length > 0) {
		context.io.out("");
		for (const note of notes) context.io.out(note);
	}
}
