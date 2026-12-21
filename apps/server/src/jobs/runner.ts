import { describeError, type Logger } from "../log.js";
import {
	backoffMs,
	DEFAULT_LEASE_MS,
	DEFAULT_MAX_ATTEMPTS,
	JOB_NAME,
	type JobDefinition,
} from "./definition.js";
import {
	type Claim,
	type ClaimRules,
	type JobStore,
	LEASE_EXPIRED,
	type StoreClock,
} from "./job-store.js";

/**
 * The job runner (#63). It runs inside the server process, one job at a time,
 * on the `jobs` table. Each tick it adds a row for a schedule that has none,
 * then claims and runs due jobs until none is due. Between ticks it waits
 * `pollMs`. A second server with `METRICS_JOBS=off` starts no runner.
 *
 * The clock is injected, so a test holds it. Nothing here reads the real time
 * when a clock is given.
 */

export interface JobRunnerOptions {
	store: JobStore;
	jobs: readonly JobDefinition[];
	logger: Logger;
	now?: () => Date;
	/** The wait between ticks. Default 10 seconds. */
	pollMs?: number;
}

export interface JobRunner {
	/**
	 * Runs every due job, one at a time, and gives how many ran. A tick that
	 * is already running is joined, not started twice.
	 */
	tick(): Promise<number>;
	/** Ticks now, then every `pollMs` until `halt` or `stop`. */
	start(): void;
	/** Takes no new claim from now on. Returns at once. */
	halt(): void;
	/**
	 * Waits up to `limitMs` for the job in hand. A job still running then gives
	 * its claim back, so another server or a restart takes it at once, and
	 * `cut_off` is returned.
	 */
	settle(limitMs: number): Promise<"done" | "cut_off">;
	/** `halt`, then waits for the job in hand with no limit. For tests. */
	stop(): Promise<void>;
}

export const DEFAULT_POLL_MS = 10_000;
/**
 * A running runner writes that it ticked at most this often, at the start of
 * a tick and after each job, so the health route can tell a runner that
 * stopped from one that has nothing due.
 */
export const HEARTBEAT_EVERY_MS = 60_000;

export function createJobRunner(options: JobRunnerOptions): JobRunner {
	const { store, logger, jobs } = options;
	// The time every stored time of the jobs is written with. With no clock
	// given, null, which the store reads as the database's own clock, so a
	// server whose clock is wrong writes nothing wrong. A test gives one.
	const injected = options.now;
	const stored = (): StoreClock => (injected === undefined ? null : injected());
	// This process's own time, for the heartbeat's pace, a duration in a log
	// line. Job cutoffs use the claim time recorded by the store (#236).
	const now = injected ?? (() => new Date());
	const pollMs = options.pollMs ?? DEFAULT_POLL_MS;

	const byName = new Map<string, JobDefinition>();
	const rules = new Map<string, ClaimRules>();
	for (const job of jobs) {
		if (!JOB_NAME.test(job.name)) {
			throw new Error(`A job name must match ${JOB_NAME}.`);
		}
		if (byName.has(job.name)) {
			throw new Error("Two jobs have the same name.");
		}
		if (!(job.everyMs > 0)) {
			throw new Error("A job's interval must be more than zero.");
		}
		byName.set(job.name, job);
		rules.set(job.name, {
			maxAttempts: job.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
			leaseMs: job.leaseMs ?? DEFAULT_LEASE_MS,
			everyMs: job.everyMs,
		});
	}
	const names = [...byName.keys()];

	let stopped = false;
	let current: Promise<number> | null = null;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let held: Claim | null = null;
	let lastBeat: number | null = null;

	async function beat(): Promise<void> {
		const at = now();
		if (lastBeat !== null && at.getTime() - lastBeat < HEARTBEAT_EVERY_MS) {
			return;
		}
		await store.beat(stored());
		lastBeat = at.getTime();
	}

	async function runOne(claim: Claim): Promise<void> {
		const job = byName.get(claim.name) as JobDefinition;
		const rule = rules.get(claim.name) as ClaimRules;
		const started = now();
		try {
			await job.run({ now: claim.startedAt });
		} catch (error) {
			const dead = claim.attempts >= rule.maxAttempts;
			// The class and the code only. The message of an error is never kept.
			const described = describeError(error);
			const written = await store.fail(claim, stored(), {
				state: dead ? "dead" : "pending",
				afterMs: dead ? rule.everyMs : backoffMs(claim.attempts),
				errorClass: described.error_class,
				errorCode: described.error_code ?? null,
			});
			if (!written) {
				logger.log({
					level: "error",
					event: "job_claim_lost",
					job: claim.name,
				});
				return;
			}
			logger.log({
				level: "warn",
				event: "job_failed",
				job: claim.name,
				count: claim.attempts,
				...described,
			});
			if (dead) {
				logger.log({
					level: "error",
					event: "job_dead",
					job: claim.name,
					count: claim.attempts,
					...described,
				});
			}
			return;
		}
		const at = now();
		const written = await store.succeed(claim, stored(), rule.everyMs);
		if (!written) {
			logger.log({ level: "error", event: "job_claim_lost", job: claim.name });
			return;
		}
		logger.log({
			level: "info",
			event: "job_done",
			job: claim.name,
			duration_ms: Math.max(0, at.getTime() - started.getTime()),
		});
	}

	async function runDue(): Promise<number> {
		if (names.length === 0) return 0;
		await beat();
		await store.ensure(names, stored());
		let ran = 0;
		while (!stopped) {
			const result = await store.claim(rules, stored());
			if (result === null) break;
			if (result.kind === "expired") {
				// Its holder died or overran on the last attempt.
				logger.log({
					level: "error",
					event: "job_dead",
					job: result.name,
					count: result.attempts,
					error_class: LEASE_EXPIRED,
				});
				continue;
			}
			ran++;
			held = result.claim;
			try {
				await runOne(result.claim);
			} finally {
				held = null;
			}
			await beat();
		}
		return ran;
	}

	function tick(): Promise<number> {
		if (stopped) return Promise.resolve(0);
		if (current === null) {
			current = runDue().finally(() => {
				current = null;
			});
		}
		return current;
	}

	async function loop(): Promise<void> {
		try {
			await tick();
		} catch (error) {
			// A database that does not answer. Tried again at the next tick.
			logger.log({
				level: "error",
				event: "jobs_tick_failed",
				...describeError(error),
			});
		}
		if (stopped) return;
		timer = setTimeout(() => void loop(), pollMs);
		timer.unref();
	}

	return {
		tick,
		start() {
			if (stopped || timer !== undefined || current !== null) return;
			void loop();
		},
		halt() {
			stopped = true;
			if (timer !== undefined) clearTimeout(timer);
		},
		async settle(limitMs) {
			const running = current;
			if (running === null) return "done";
			let bound: ReturnType<typeof setTimeout> | undefined;
			const finished = await Promise.race([
				running.then(
					() => true,
					() => true,
				),
				new Promise<false>((done) => {
					bound = setTimeout(() => done(false), limitMs);
				}),
			]);
			if (bound !== undefined) clearTimeout(bound);
			if (finished) return "done";
			const claim = held;
			if (claim !== null) {
				const given = await store.release(claim, stored()).catch(() => false);
				if (given) {
					logger.log({ level: "warn", event: "job_released", job: claim.name });
				}
			}
			return "cut_off";
		},
		async stop() {
			stopped = true;
			if (timer !== undefined) clearTimeout(timer);
			await current?.catch(() => {});
		},
	};
}
