import { resolve } from "node:path";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { createApp } from "../app.js";
import { runMigrations } from "../db/migrate.js";
import {
	captureLogger,
	fakeKeyStore,
	fakeOwnerStore,
	ownerSession,
	testOptions,
} from "../test-helpers.js";
import { useScratchDatabase } from "../testing/scratch.js";
import type { JobDefinition } from "./definition.js";
import { PgJobStore } from "./pg-job-store.js";
import { createJobRunner } from "./runner.js";

/**
 * One clock for the jobs (#63, review). In the server, the runner writes every
 * stored time of the jobs with the database's clock, and the health route
 * judges them with it, so a server whose own clock is wrong can neither keep
 * a dead runner `seen` nor call a live one `not_seen`, and the route and the
 * claims agree on what is overdue and what is held.
 *
 * Only the server's `Date` is faked here, which is what a wrong clock on one
 * machine is. The database's clock is real. Time passing is written into the
 * table by SQL on the database's own clock, never waited for.
 *
 * Before the fix, each test failed: the tick of a server 30 days ahead kept
 * the runner `seen`, the tick of a server an hour behind read `not_seen`,
 * a job run an hour ago read `overdue` to a server two hours ahead, and a held
 * job read as not running to a server an hour ahead.
 */

const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
});
beforeEach(async () => {
	await scratch().pool.query("delete from jobs");
	await scratch().pool.query("delete from job_runner");
});
afterEach(() => {
	vi.useRealTimers();
});

/** The server's own clock is `offsetMs` off. The database's is not. */
function serverClockOff(offsetMs: number) {
	vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + offsetMs });
}

const tidy = (run: JobDefinition["run"] = async () => {}): JobDefinition => ({
	name: "tidy",
	summary: "Tidies.",
	everyMs: HOUR,
	run,
});

/** A runner as the server makes one, with no clock of its own given. */
function serverRunner(job: JobDefinition) {
	return createJobRunner({
		store: new PgJobStore(scratch().pool),
		jobs: [job],
		logger: captureLogger().logger,
		pollMs: HOUR,
	});
}

/** `GET /v1/jobs` as the server answers it, with no clock given either. */
async function readJobs() {
	const owners = fakeOwnerStore();
	const session = await ownerSession(owners, new Date());
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			owners,
			keys: fakeKeyStore(),
			jobs: {
				definitions: [tidy()],
				store: new PgJobStore(scratch().pool),
				runsHere: true,
				databaseClock: true,
			},
		}),
	);
	const res = await app.request(
		"/v1/jobs",
		{ method: "GET", headers: { host: "127.0.0.1", ...session.headers } },
		{
			incoming: { url: "/v1/jobs", socket: { remoteAddress: "127.0.0.1" } },
			outgoing: {},
		},
	);
	expect(res.status).toBe(200);
	return (await res.json()) as {
		runner: { state: string };
		jobs: { name: string; state: string; overdue: boolean; running: boolean }[];
	};
}

describe("the runner's heartbeat on the database's clock", () => {
	it("does not stay seen after ticks stop, when the last tick came from a server whose clock ran 30 days ahead", async () => {
		serverClockOff(30 * DAY);
		await serverRunner(tidy()).tick();
		vi.useRealTimers();
		// Every runner stops. Four minutes pass on the database's clock.
		await scratch().pool.query(
			"update job_runner set seen_at = seen_at - interval '4 minutes'",
		);
		expect((await readJobs()).runner.state).toBe("not_seen");
	});

	it("reads a live runner as seen when the runner's own clock runs an hour behind", async () => {
		serverClockOff(-HOUR);
		await serverRunner(tidy()).tick();
		vi.useRealTimers();
		expect((await readJobs()).runner.state).toBe("seen");
	});
});

describe("overdue and running on the database's clock", () => {
	it("does not call a job that ran a moment ago overdue when the answering server's clock runs two hours ahead", async () => {
		await serverRunner(tidy()).tick();
		serverClockOff(2 * HOUR);
		const tidyHealth = (await readJobs()).jobs.find((j) => j.name === "tidy");
		expect(tidyHealth).toMatchObject({ state: "ok", overdue: false });
	});

	it("calls a held job running when the answering server's clock runs an hour ahead", async () => {
		let open: () => void = () => {};
		const held = new Promise<void>((done) => {
			open = done;
		});
		let entered: () => void = () => {};
		const inside = new Promise<void>((done) => {
			entered = done;
		});
		const runner = serverRunner(
			tidy(async () => {
				entered();
				await held;
			}),
		);
		const ticking = runner.tick();
		await inside;
		serverClockOff(HOUR);
		const tidyHealth = (await readJobs()).jobs.find((j) => j.name === "tidy");
		vi.useRealTimers();
		open();
		await ticking;
		expect(tidyHealth?.running).toBe(true);
	});
});
