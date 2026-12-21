import { resolve } from "node:path";
import pg from "pg";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { runMigrations } from "../db/migrate.js";
import { silence } from "../db/pool.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import { captureLogger } from "../test-helpers.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { createVisitorResolver } from "../visitors.js";
import type { JobDefinition } from "./definition.js";
import { PgJobStore } from "./pg-job-store.js";
import { createJobRunner } from "./runner.js";
import { maintenanceJobs } from "./schedules.js";

/**
 * The job runner on a real Postgres (#63). Most tests supply their own
 * clock. Clock skew tests read Postgres itself as the reference. Two
 * runners on two pools stand for two server processes.
 *
 * Guards broken once on purpose, each seen to fail its test here: the
 * `skip locked` claim (two runners), the retry limit (dead after the limit),
 * the lease takeover (a holder that died) and the claim token (a finish after
 * a takeover).
 */

const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");
let second: pg.Pool;

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	// A lock this pool waits for longer than a few seconds is an error, so a
	// claim that waits for another server's lock fails its test instead of
	// hanging it. A correct claim never waits for one.
	second = new pg.Pool({
		connectionString: scratch().url,
		max: 4,
		options: "-c lock_timeout=5000",
	});
	silence(second);
});
afterAll(async () => {
	await second.end();
});
beforeEach(async () => {
	await scratch().pool.query("delete from jobs");
	await scratch().pool.query("delete from job_runner");
});

it("handles an idle disconnect and still surfaces a failed query", async () => {
	const client = await second.connect();
	try {
		second.emit("error", new Error("Synthetic idle disconnect."));
		client.emit("error", new Error("Synthetic checkout disconnect."));
		await expect(client.query("select 1/0")).rejects.toMatchObject({
			code: "22012",
		});
	} finally {
		client.release(true);
	}
});

const T0 = new Date("2026-12-10T12:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const after = (ms: number) => new Date(T0.getTime() + ms);

/** A promise the test resolves when it chooses. */
function gate() {
	let open: () => void = () => {};
	const opened = new Promise<void>((done) => {
		open = done;
	});
	return { open, opened };
}

async function row(name: string) {
	const found = await scratch().pool.query(
		"select state, attempts, run_at, claim, last_success_at, last_failure_at, last_error_class from jobs where name = $1",
		[name],
	);
	return found.rows[0] as {
		state: string;
		attempts: number;
		run_at: Date;
		claim: string | null;
		last_success_at: Date | null;
		last_failure_at: Date | null;
		last_error_class: string | null;
	};
}

function job(overrides: Partial<JobDefinition> = {}): JobDefinition {
	return {
		name: "tidy",
		summary: "Tidies.",
		everyMs: HOUR,
		run: async () => {},
		...overrides,
	};
}

describe("a schedule", () => {
	it("runs a new job at once, then not again until its interval has passed", async () => {
		let clock = T0;
		let runs = 0;
		const runner = createJobRunner({
			store: new PgJobStore(scratch().pool),
			jobs: [job({ run: async () => void runs++ })],
			logger: captureLogger().logger,
			now: () => clock,
		});
		expect(await runner.tick()).toBe(1);
		expect(await runner.tick()).toBe(0);
		clock = after(HOUR - 1);
		expect(await runner.tick()).toBe(0);
		clock = after(HOUR);
		expect(await runner.tick()).toBe(1);
		expect(runs).toBe(2);
		const stored = await row("tidy");
		expect(stored.state).toBe("pending");
		expect(stored.attempts).toBe(0);
		expect(stored.run_at).toEqual(after(2 * HOUR));
		expect(stored.last_success_at).toEqual(after(HOUR));
		expect(stored.last_failure_at).toBeNull();
	});
});

describe("a job that throws", () => {
	it("is retried with backoff and ends dead after the limit, until its next slot", async () => {
		let clock = T0;
		let runs = 0;
		const { logger, lines } = captureLogger();
		class TidyFailed extends Error {}
		const runner = createJobRunner({
			store: new PgJobStore(scratch().pool),
			jobs: [
				job({
					maxAttempts: 3,
					run: async () => {
						runs++;
						throw new TidyFailed("a message that must not be logged");
					},
				}),
			],
			logger,
			now: () => clock,
		});
		// Attempt 1 fails, and the retry waits 30 seconds.
		expect(await runner.tick()).toBe(1);
		let stored = await row("tidy");
		expect(stored.state).toBe("pending");
		expect(stored.attempts).toBe(1);
		expect(stored.run_at).toEqual(after(30_000));
		expect(stored.last_error_class).toBe("TidyFailed");
		clock = after(29_999);
		expect(await runner.tick()).toBe(0);
		// Attempt 2 fails at 30 seconds, and the retry waits 60 more.
		clock = after(30_000);
		expect(await runner.tick()).toBe(1);
		stored = await row("tidy");
		expect(stored.attempts).toBe(2);
		expect(stored.run_at).toEqual(after(90_000));
		clock = after(89_999);
		expect(await runner.tick()).toBe(0);
		// Attempt 3 is the last. The run is dead until its next slot.
		clock = after(90_000);
		expect(await runner.tick()).toBe(1);
		stored = await row("tidy");
		expect(stored.state).toBe("dead");
		expect(stored.attempts).toBe(3);
		expect(stored.run_at).toEqual(after(90_000 + HOUR));
		expect(stored.last_failure_at).toEqual(after(90_000));
		expect(runs).toBe(3);
		clock = after(90_000 + HOUR - 1);
		expect(await runner.tick()).toBe(0);
		// The next slot starts a fresh run at attempt 1.
		clock = after(90_000 + HOUR);
		expect(await runner.tick()).toBe(1);
		stored = await row("tidy");
		expect(stored.state).toBe("pending");
		expect(stored.attempts).toBe(1);
		expect(runs).toBe(4);

		const logged = lines.map((line) => JSON.parse(line));
		// Four attempts failed: three of the first run and one of the next.
		expect(logged.filter((l) => l.event === "job_failed")).toHaveLength(4);
		const dead = logged.filter((l) => l.event === "job_dead");
		expect(dead).toHaveLength(1);
		expect(dead[0]).toMatchObject({
			level: "error",
			job: "tidy",
			count: 3,
			error_class: "TidyFailed",
		});
		expect(lines.join("\n")).not.toContain("must not be logged");
	});

	it("succeeds on a retry and clears its attempts", async () => {
		let clock = T0;
		let runs = 0;
		const runner = createJobRunner({
			store: new PgJobStore(scratch().pool),
			jobs: [
				job({
					run: async () => {
						runs++;
						if (runs === 1) throw new Error("once");
					},
				}),
			],
			logger: captureLogger().logger,
			now: () => clock,
		});
		await runner.tick();
		clock = after(30_000);
		expect(await runner.tick()).toBe(1);
		const stored = await row("tidy");
		expect(stored.state).toBe("pending");
		expect(stored.attempts).toBe(0);
		expect(stored.last_success_at).toEqual(after(30_000));
		expect(stored.last_failure_at).toEqual(T0);
		expect(stored.run_at).toEqual(after(30_000 + HOUR));
	});
});

describe("two servers", () => {
	it("do not start one job together: the second claims nothing while the first holds it", async () => {
		const clock = T0;
		const held = gate();
		const entered = gate();
		let runs = 0;
		const slow = job({
			run: async () => {
				runs++;
				entered.open();
				await held.opened;
			},
		});
		const a = createJobRunner({
			store: new PgJobStore(scratch().pool),
			jobs: [slow],
			logger: captureLogger().logger,
			now: () => clock,
		});
		const b = createJobRunner({
			store: new PgJobStore(second),
			jobs: [slow],
			logger: captureLogger().logger,
			now: () => clock,
		});
		const first = a.tick();
		await entered.opened;
		expect(await b.tick()).toBe(0);
		expect((await row("tidy")).state).toBe("running");
		held.open();
		expect(await first).toBe(1);
		expect(await b.tick()).toBe(0);
		expect(runs).toBe(1);
	});

	it("skip a job another server is claiming at that moment, without waiting for it", async () => {
		// The first server is inside its claim: it has written the claim and
		// not committed. The second must neither wait for that lock nor take
		// the row it read before. Without `skip locked` it waits, and this test
		// runs out of time.
		const first = new PgJobStore(scratch().pool);
		await first.ensure(["tidy"], T0);
		const client = await scratch().pool.connect();
		try {
			await client.query("begin");
			await client.query(
				"update jobs set state = 'running', claim = gen_random_uuid(), locked_until = $1 where name = 'tidy'",
				[after(HOUR)],
			);
			let runs = 0;
			const b = createJobRunner({
				store: new PgJobStore(second),
				jobs: [job({ run: async () => void runs++ })],
				logger: captureLogger().logger,
				now: () => T0,
			});
			expect(await b.tick()).toBe(0);
			expect(runs).toBe(0);
			await client.query("commit");
		} finally {
			client.release();
		}
		expect((await row("tidy")).state).toBe("running");
	});

	it("run a due job exactly once when eight runners tick at the same moment", async () => {
		const clock = T0;
		let runs = 0;
		let inside = 0;
		let most = 0;
		const once = job({
			run: async () => {
				runs++;
				inside++;
				most = Math.max(most, inside);
				// Lets the other runners reach the claim while this one holds it.
				await new Promise<void>((done) => setImmediate(done));
				inside--;
			},
		});
		const pools = [scratch().pool, second];
		const runners = Array.from({ length: 8 }, (_, i) =>
			createJobRunner({
				store: new PgJobStore(pools[i % 2] as pg.Pool),
				jobs: [once],
				logger: captureLogger().logger,
				now: () => clock,
			}),
		);
		const done = await Promise.all(runners.map((r) => r.tick()));
		expect(done.reduce((a, b) => a + b, 0)).toBe(1);
		expect(runs).toBe(1);
		expect(most).toBe(1);
	});
});

describe("a server that died mid-job", () => {
	it("keeps its claim until the lease passes, then another server runs the job and counts the lost attempt", async () => {
		let clock = T0;
		const lease = 10 * MINUTE;
		const definition = job({ leaseMs: lease });
		const dying = new PgJobStore(scratch().pool);
		await dying.ensure(["tidy"], T0);
		const claimed = await dying.claim(
			new Map([["tidy", { maxAttempts: 5, leaseMs: lease, everyMs: HOUR }]]),
			T0,
		);
		expect(claimed?.kind).toBe("claimed");
		// The process dies here and never writes an outcome.
		let runs = 0;
		const survivor = createJobRunner({
			store: new PgJobStore(second),
			jobs: [{ ...definition, run: async () => void runs++ }],
			logger: captureLogger().logger,
			now: () => clock,
		});
		clock = after(lease - 1);
		expect(await survivor.tick()).toBe(0);
		clock = after(lease);
		expect(await survivor.tick()).toBe(1);
		expect(runs).toBe(1);
		const stored = await row("tidy");
		expect(stored.state).toBe("pending");
		expect(stored.last_failure_at).toEqual(after(lease));
		expect(stored.last_error_class).toBe("LeaseExpired");
		expect(stored.last_success_at).toEqual(after(lease));
		// The dead process's claim is no longer good for anything.
		if (claimed?.kind !== "claimed") throw new Error("not claimed");
		expect(await dying.succeed(claimed.claim, after(lease), HOUR)).toBe(false);
		expect((await row("tidy")).last_success_at).toEqual(after(lease));
	});

	it("leaves the job dead when that was its last attempt", async () => {
		let clock = T0;
		const lease = 10 * MINUTE;
		const dying = new PgJobStore(scratch().pool);
		await dying.ensure(["tidy"], T0);
		await dying.claim(
			new Map([["tidy", { maxAttempts: 1, leaseMs: lease, everyMs: HOUR }]]),
			T0,
		);
		let runs = 0;
		const { logger, lines } = captureLogger();
		const survivor = createJobRunner({
			store: new PgJobStore(second),
			jobs: [
				job({ maxAttempts: 1, leaseMs: lease, run: async () => void runs++ }),
			],
			logger,
			now: () => clock,
		});
		clock = after(lease);
		expect(await survivor.tick()).toBe(0);
		expect(runs).toBe(0);
		const stored = await row("tidy");
		expect(stored.state).toBe("dead");
		expect(stored.claim).toBeNull();
		expect(stored.run_at).toEqual(after(lease + HOUR));
		expect(stored.last_error_class).toBe("LeaseExpired");
		expect(
			lines
				.map((line) => JSON.parse(line))
				.filter((l) => l.event === "job_dead"),
		).toHaveLength(1);
	});

	it("writes nothing when a holder that overran finishes after another took the job, and says so", async () => {
		let clock = T0;
		const lease = 10 * MINUTE;
		const held = gate();
		const entered = gate();
		const { logger, lines } = captureLogger();
		const slow = createJobRunner({
			store: new PgJobStore(scratch().pool),
			jobs: [
				job({
					leaseMs: lease,
					run: async () => {
						entered.open();
						await held.opened;
					},
				}),
			],
			logger,
			now: () => clock,
		});
		let runs = 0;
		const other = createJobRunner({
			store: new PgJobStore(second),
			jobs: [job({ leaseMs: lease, run: async () => void runs++ })],
			logger: captureLogger().logger,
			now: () => clock,
		});
		const first = slow.tick();
		await entered.opened;
		clock = after(lease);
		expect(await other.tick()).toBe(1);
		const taken = await row("tidy");
		clock = after(lease + MINUTE);
		held.open();
		await first;
		expect(runs).toBe(1);
		expect(await row("tidy")).toEqual(taken);
		const lost = lines
			.map((line) => JSON.parse(line))
			.filter((l) => l.event === "job_claim_lost");
		expect(lost).toEqual([
			expect.objectContaining({ level: "error", job: "tidy" }),
		]);
	});
});

describe("stopping", () => {
	it("waits for the job in hand and claims nothing after", async () => {
		const clock = T0;
		const held = gate();
		const entered = gate();
		let laterRuns = 0;
		const runner = createJobRunner({
			store: new PgJobStore(scratch().pool),
			jobs: [
				job({
					name: "first",
					run: async () => {
						entered.open();
						await held.opened;
					},
				}),
				job({ name: "second", run: async () => void laterRuns++ }),
			],
			logger: captureLogger().logger,
			now: () => clock,
			pollMs: HOUR,
		});
		runner.start();
		await entered.opened;
		let stopped = false;
		const stopping = runner.stop().then(() => {
			stopped = true;
		});
		await new Promise<void>((done) => setImmediate(done));
		expect(stopped).toBe(false);
		held.open();
		await stopping;
		expect(stopped).toBe(true);
		expect((await row("first")).state).toBe("pending");
		expect((await row("first")).last_success_at).toEqual(T0);
		expect(laterRuns).toBe(0);
		expect((await row("second")).state).toBe("pending");
	});
});

describe("the runner's heartbeat (#63, review)", () => {
	it("records that it ticked, at most once a minute, even with nothing due", async () => {
		await scratch().pool.query("delete from job_runner");
		let clock = T0;
		const store = new PgJobStore(scratch().pool);
		const runner = createJobRunner({
			store,
			jobs: [job()],
			logger: captureLogger().logger,
			now: () => clock,
		});
		expect((await store.snapshot()).seenAt).toBeNull();
		await runner.tick();
		expect((await store.snapshot()).seenAt).toEqual(T0);
		clock = after(MINUTE - 1);
		expect(await runner.tick()).toBe(0);
		expect((await store.snapshot()).seenAt).toEqual(T0);
		clock = after(MINUTE);
		await runner.tick();
		expect((await store.snapshot()).seenAt).toEqual(after(MINUTE));
	});

	it("never moves the time back when a runner with a slower clock ticks after", async () => {
		await scratch().pool.query("delete from job_runner");
		const store = new PgJobStore(scratch().pool);
		await store.beat(after(5 * MINUTE));
		await store.beat(T0);
		expect((await store.snapshot()).seenAt).toEqual(after(5 * MINUTE));
	});
});

describe("leases on the database's clock (#63, review)", () => {
	const rules = new Map([
		["tidy", { maxAttempts: 5, leaseMs: 10 * MINUTE, everyMs: HOUR }],
	]);

	it("takes no live claim in the server, whatever a server's own clock says, where a clock days ahead would", async () => {
		const holder = new PgJobStore(scratch().pool);
		const other = new PgJobStore(second);
		// Due long ago by any clock.
		await holder.ensure(["tidy"], new Date("2020-01-01T00:00:00Z"));
		const held = await holder.claim(rules, null);
		expect(held?.kind).toBe("claimed");
		expect(await other.claim(rules, null)).toBeNull();
		// A server that wrote and compared with its own clock, days ahead,
		// would take it.
		const days = new Date(Date.now() + 3 * 24 * HOUR);
		expect((await other.claim(rules, days))?.kind).toBe("claimed");
	});

	it("writes the lease from the database's clock", async () => {
		const store = new PgJobStore(scratch().pool);
		await store.ensure(["tidy"], new Date("2020-01-01T00:00:00Z"));
		// The server's own clock is not read. The database's gives the lease.
		await store.claim(rules, null);
		const left = await scratch().pool.query(
			"select extract(epoch from locked_until - clock_timestamp()) * 1000 as ms from jobs where name = 'tidy'",
		);
		const ms = Number((left.rows[0] as { ms: string }).ms);
		expect(ms).toBeGreaterThan(9 * MINUTE);
		expect(ms).toBeLessThanOrEqual(10 * MINUTE);
	});
});

describe("a job cut off at shutdown (#63, review)", () => {
	it("gives its claim back, so a restart does not wait out the lease, and the cut-off attempt does not count", async () => {
		const clock = T0;
		const held = gate();
		const entered = gate();
		const { logger, lines } = captureLogger();
		const runner = createJobRunner({
			store: new PgJobStore(scratch().pool),
			jobs: [
				job({
					run: async () => {
						entered.open();
						await held.opened;
					},
				}),
			],
			logger,
			now: () => clock,
			pollMs: HOUR,
		});
		runner.start();
		await entered.opened;
		runner.halt();
		expect(await runner.settle(0)).toBe("cut_off");
		const stored = await row("tidy");
		expect(stored.state).toBe("pending");
		expect(stored.claim).toBeNull();
		expect(stored.attempts).toBe(0);
		expect(stored.run_at).toEqual(T0);
		expect(
			lines.map((l) => JSON.parse(l)).filter((l) => l.event === "job_released"),
		).toEqual([expect.objectContaining({ job: "tidy", level: "warn" })]);
		// Another server takes it at once.
		let runs = 0;
		const other = createJobRunner({
			store: new PgJobStore(second),
			jobs: [job({ run: async () => void runs++ })],
			logger: captureLogger().logger,
			now: () => clock,
		});
		expect(await other.tick()).toBe(1);
		expect(runs).toBe(1);
		held.open();
	});
});

describe("maintenance with a server two days ahead (#236)", () => {
	const day = 24 * HOUR;
	const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
	it("keeps the active salts and unexpired keys while removing expired rows", async () => {
		const { pool } = scratch();
		const site = await new PgSiteStore(pool).create({
			slug: "clock",
			name: "Clock",
			hostnames: ["clock.test"],
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: { analytics_mode: "extended" },
		});
		const store = new PgEventStore(pool);
		const jobs = maintenanceJobs({ store }).filter((j) =>
			["old_salts", "old_server_event_keys"].includes(j.name),
		);
		const runner = createJobRunner({
			store: new PgJobStore(pool),
			jobs,
			logger: captureLogger().logger,
		});
		const now = (
			await pool.query("select clock_timestamp() as db_now")
		).rows[0].db_now.getTime();
		// Cover a tick spanning UTC midnight as well. Compare with the
		// actual start instant of the salt claim below.
		for (const offset of [-3, -1, 0, 1])
			await store.getOrCreateSalt(iso(now + offset * day), Buffer.alloc(32));
		await pool.query(
			"insert into server_event_keys(site_id,key,stored_at) values ($1,'recent',clock_timestamp()-interval '47 hours'),($1,'old',clock_timestamp()-interval '49 hours')",
			[site.id],
		);
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(new Date(now + 2 * day));
			expect(await runner.tick()).toBe(2);
		} finally {
			vi.useRealTimers();
		}
		const started = (
			await pool.query(
				"select last_started_at as started from jobs where name='old_salts'",
			)
		).rows[0].started.getTime();
		expect.soft(await store.findSalt(iso(started))).not.toBeNull();
		expect.soft(await store.findSalt(iso(started - day))).not.toBeNull();
		expect.soft(await store.findSalt(iso(now - 3 * day))).toBeNull();
		expect(
			(
				await pool.query("select key from server_event_keys where site_id=$1", [
					site.id,
				])
			).rows,
		).toEqual([{ key: "recent" }]);
	});

	it("also limits the resolver's daily salt delete to the database's UTC yesterday", async () => {
		const { pool } = scratch();
		const store = new PgEventStore(pool);
		const now = (
			await pool.query("select clock_timestamp() as db_now")
		).rows[0].db_now.getTime();
		for (const offset of [-3, 0])
			await store.getOrCreateSalt(iso(now + offset * day), Buffer.alloc(32));
		await createVisitorResolver({ store }).identify({
			siteId: "10000000-0000-4000-8000-000000000001",
			socketAddress: "198.51.100.1",
			headers: new Headers(),
			type: "pageview",
			url: "https://clock.test/",
			at: new Date(now + 2 * day),
		});
		expect(await store.findSalt(iso(now))).not.toBeNull();
		expect(await store.findSalt(iso(now - 3 * day))).toBeNull();
	});
});
