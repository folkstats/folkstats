import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { resolveMigrationsDirectory, runMigrations } from "../db/migrate.js";
import { PgOwnerStore } from "../store/pg-owner-store.js";
import { ownerSession } from "../test-helpers.js";
import { useScratchDatabase } from "../testing/scratch.js";

/**
 * The jobs switch (#63) on the built server. A server with `METRICS_JOBS=off`
 * starts no runner, makes no row and registers no `jobs` handler, and its API
 * answers, health route included. A server with it on runs the eleven jobs,
 * which the route then reports `ok`, and stops its runner at shutdown.
 *
 * What decides each result is the server's own log and the table, never how
 * fast the machine is. The waits below only wait for a server to start, to
 * run its jobs or to exit, and fail when it never does.
 */

const scratch = useScratchDatabase();
const serverEntry = resolve(import.meta.dirname, "../../dist/main.js");
/** The inner deadlines, which report what did not happen. */
const READY_MS = 30_000;
const JOBS_MS = 30_000;
const EXIT_MS = 15_000;
/**
 * The test's own timeout, above the sum of its inner deadlines, so a slow
 * machine meets one of those and its message, never vitest's generic one.
 */
const TEST_MS = READY_MS + JOBS_MS + EXIT_MS + 15_000;

let running: ChildProcess | undefined;
afterEach(() => {
	if (running && running.exitCode === null) running.kill("SIGKILL");
	running = undefined;
});

beforeAll(async () => {
	if (!existsSync(serverEntry)) {
		throw new Error("Build the server first, `pnpm build`.");
	}
	await runMigrations({
		pool: scratch().pool,
		directory: resolveMigrationsDirectory(),
	});
});

function freePort(): Promise<number> {
	return new Promise((done, reject) => {
		const probe = createServer();
		probe.on("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			const address = probe.address();
			const port = typeof address === "object" && address ? address.port : 0;
			probe.close(() => done(port));
		});
	});
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function start(jobs: "on" | "off") {
	const port = await freePort();
	const url = `http://127.0.0.1:${port}`;
	const lines: string[] = [];
	const child = spawn(process.execPath, [serverEntry], {
		env: {
			PATH: process.env.PATH ?? "",
			METRICS_DATABASE_URL: scratch().url,
			METRICS_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
			METRICS_BOOTSTRAP_TOKEN: randomBytes(24).toString("base64url"),
			METRICS_LISTEN_HOST: "127.0.0.1",
			METRICS_LISTEN_PORT: String(port),
			METRICS_DASHBOARD_URL: "http://127.0.0.1:9",
			METRICS_JOBS: jobs,
		},
		stdio: ["ignore", "ignore", "pipe"],
	});
	running = child;
	let buffered = "";
	child.stderr?.on("data", (chunk: Buffer) => {
		buffered += chunk.toString("utf8");
		const parts = buffered.split("\n");
		buffered = parts.pop() ?? "";
		lines.push(...parts.filter((line) => line !== ""));
	});
	const exited = new Promise<number | null>((done) =>
		child.on("exit", (code) => done(code)),
	);
	const deadline = Date.now() + READY_MS;
	for (;;) {
		if (lines.some((line) => JSON.parse(line).event === "listening")) break;
		if (Date.now() > deadline || child.exitCode !== null) {
			throw new Error("The server did not start listening.");
		}
		await pause(50);
	}
	return {
		url,
		events: () =>
			lines.map((line) => JSON.parse(line) as Record<string, unknown>),
		stop: async () => {
			child.kill("SIGTERM");
			let timer: ReturnType<typeof setTimeout> | undefined;
			const late = new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("The server did not exit after SIGTERM.")),
					EXIT_MS,
				);
			});
			try {
				return await Promise.race([exited, late]);
			} finally {
				clearTimeout(timer);
			}
		},
	};
}

type Jobs = {
	this_server_runs_jobs: boolean;
	runner: { state: string };
	jobs: { name: string; state: string }[];
};

async function readJobs(url: string): Promise<{ status: number; body: Jobs }> {
	const session = await ownerSession(new PgOwnerStore(scratch().pool));
	const res = await fetch(`${url}/v1/jobs`, { headers: session.headers });
	return { status: res.status, body: (await res.json()) as Jobs };
}

async function jobRows(): Promise<number> {
	const found = await scratch().pool.query(
		"select count(*)::int as n from jobs",
	);
	return (found.rows[0] as { n: number }).n;
}

describe("METRICS_JOBS", () => {
	it(
		"off: the server runs no job and makes no row, and its API and health route answer",
		async () => {
			const server = await start("off");
			const { status, body } = await readJobs(server.url);
			expect(status).toBe(200);
			expect(body.this_server_runs_jobs).toBe(false);
			// No server runs jobs on this database, and the route says so.
			expect(body.runner.state).toBe("never_seen");
			expect(body.jobs.map((j) => [j.name, j.state])).toEqual([
				["partitions_ahead", "never_ran"],
				["old_salts", "never_ran"],
				["old_server_event_keys", "never_ran"],
				["purge", "never_ran"],
				["old_stripe_links", "never_ran"],
				["late_resolution", "never_ran"],
				["search_sync", "never_ran"],
				["email_outbox", "never_ran"],
				["weekly_digest", "never_ran"],
				["sale_notifications", "never_ran"],
				["silence_alerts", "never_ran"],
			]);
			expect(await server.stop()).toBe(0);
			const events = server.events();
			const handlers = events
				.filter((e) => e.event === "shutdown_handler_done")
				.map((e) => e.handler);
			expect(handlers).toContain("database pool");
			expect(handlers.some((h) => String(h).startsWith("jobs"))).toBe(false);
			expect(events.some((e) => String(e.event).startsWith("job"))).toBe(false);
			expect(await jobRows()).toBe(0);
		},
		TEST_MS,
	);

	it(
		"on: the server runs the eleven jobs, the route says ok, and its runner stops at shutdown",
		async () => {
			const server = await start("on");
			const deadline = Date.now() + JOBS_MS;
			let body: Jobs | undefined;
			for (;;) {
				body = (await readJobs(server.url)).body;
				if (body.jobs.every((j) => j.state === "ok")) break;
				if (Date.now() > deadline) {
					throw new Error("The jobs did not all reach ok in time.");
				}
				await pause(100);
			}
			expect(body?.this_server_runs_jobs).toBe(true);
			expect(body?.runner.state).toBe("seen");
			expect(body?.jobs.map((j) => [j.name, j.state])).toEqual([
				["partitions_ahead", "ok"],
				["old_salts", "ok"],
				["old_server_event_keys", "ok"],
				["purge", "ok"],
				["old_stripe_links", "ok"],
				["late_resolution", "ok"],
				["search_sync", "ok"],
				["email_outbox", "ok"],
				["weekly_digest", "ok"],
				["sale_notifications", "ok"],
				["silence_alerts", "ok"],
			]);
			expect(await server.stop()).toBe(0);
			const events = server.events();
			expect(
				events
					.filter((e) => e.event === "job_done")
					.map((e) => e.job)
					.sort(),
			).toEqual([
				"email_outbox",
				"late_resolution",
				"old_salts",
				"old_server_event_keys",
				"old_stripe_links",
				"partitions_ahead",
				"purge",
				"sale_notifications",
				"search_sync",
				"silence_alerts",
				"weekly_digest",
			]);
			expect(
				events
					.filter((e) => e.event === "shutdown_handler_done")
					.map((e) => e.handler),
			).toEqual(
				expect.arrayContaining([
					"jobs: stop claiming",
					"jobs: wait for the job in hand",
				]),
			);
			expect(await jobRows()).toBe(11);
			// Read the same database through a server with its runner stopped.
			await scratch().pool.query(
				"update jobs set run_at=now()-interval '16 minutes' where name='purge'",
			);
			const stopped = await start("off");
			const late = (await readJobs(stopped.url)).body.jobs.find(
				(j) => j.name === "purge",
			);
			expect(late).toMatchObject({
				state: "overdue",
				overdue: true,
				every_seconds: 86400,
				last_success_at: expect.any(String),
			});
			expect(await stopped.stop()).toBe(0);
		},
		TEST_MS,
	);
});
