import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import {
	fakeKeyStore,
	fakeOwnerStore,
	fakeSiteStore,
	ownerSession,
	testKey,
	testOptions,
} from "../test-helpers.js";
import type { JobRow, JobStore } from "./job-store.js";

/**
 * `GET /v1/jobs` (#63) with no database. The statement is the integration
 * test's. This file holds what the route answers: the four states as
 * distinct values, never `ok` for a job that never ran, a stopped schedule
 * as `overdue`, the switch, and the scope and the site wall. The `read` rule
 * was taken out once on purpose, and the key tests were seen to fail.
 */

const NOW = new Date("2026-12-10T12:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const ago = (ms: number) => new Date(NOW.getTime() - ms);

const definitions = [
	{ name: "fine", summary: "Is fine.", everyMs: HOUR },
	{ name: "stopped", summary: "Was stopped.", everyMs: HOUR },
	{ name: "broken", summary: "Throws.", everyMs: HOUR },
	{ name: "brand_new", summary: "Never ran.", everyMs: 24 * HOUR },
];

function row(name: string, overrides: Partial<JobRow> = {}): JobRow {
	return {
		name,
		state: "pending",
		runAt: new Date(NOW.getTime() + 30 * MINUTE),
		attempts: 0,
		lockedUntil: null,
		lastStartedAt: ago(30 * MINUTE),
		lastSuccessAt: ago(30 * MINUTE),
		lastFailureAt: null,
		lastErrorClass: null,
		lastErrorCode: null,
		...overrides,
	};
}

const ROWS: JobRow[] = [
	row("fine"),
	// Its runner stopped: the run was due an hour ago and nothing took it.
	row("stopped", { runAt: ago(HOUR), lastSuccessAt: ago(2 * HOUR) }),
	row("broken", {
		state: "dead",
		attempts: 5,
		lastFailureAt: ago(MINUTE),
		lastErrorClass: "PartitionStrayRowsError",
		lastErrorCode: "23514",
	}),
	// A row of a schedule this code no longer declares.
	row("retired"),
];

function jobStore(
	list: () => Promise<JobRow[]>,
	seenAt: Date | null = ago(MINUTE),
): JobStore {
	const never = () => Promise.reject(new Error("not in this test"));
	return {
		ensure: never,
		claim: never,
		succeed: never,
		fail: never,
		release: never,
		beat: never,
		list,
		// Its clock is never read here: the route is given the test's.
		snapshot: async () => ({ now: new Date(0), seenAt }),
	};
}

async function boot(
	options: {
		runsHere?: boolean;
		list?: () => Promise<JobRow[]>;
		seenAt?: Date | null;
	} = {},
) {
	const sites = fakeSiteStore();
	const site = await sites.create({
		slug: "a",
		name: "A",
		hostnames: ["a.test"],
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: {},
	});
	const owners = fakeOwnerStore();
	const keys = fakeKeyStore();
	const session = await ownerSession(owners);
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			sites,
			owners,
			keys,
			now: () => NOW,
			jobs: {
				definitions,
				email: async () => [
					{
						site_id: site.id,
						kind: "sale",
						state: "cap",
						daily_cap: 3,
						count: 4,
					},
				],
				store: jobStore(
					options.list ?? (async () => ROWS),
					options.seenAt === undefined ? ago(MINUTE) : options.seenAt,
				),
				runsHere: options.runsHere ?? true,
			},
		}),
	);
	const call = (headers: Record<string, string>) =>
		app.request(
			"/v1/jobs",
			{ method: "GET", headers: { host: "127.0.0.1", ...headers } },
			{
				incoming: { url: "/v1/jobs", socket: { remoteAddress: "127.0.0.1" } },
				outgoing: {},
			},
		);
	return { call, session, keys, site };
}

type Answer = {
	as_of: string;
	this_server_runs_jobs: boolean;
	runner: {
		state: string;
		last_seen_at: string | null;
		stale_after_seconds: number;
	};
	jobs: {
		name: string;
		state: string;
		overdue: boolean;
		next_run_at: string | null;
		last_success_at: string | null;
		last_failure_at: string | null;
		last_error_class: string | null;
		last_error_code: string | null;
		attempts: number;
		every_seconds: number;
	}[];
};

describe("GET /v1/jobs", () => {
	it("reports ok, overdue, failing and never_ran as four distinct states, one entry for each declared schedule", async () => {
		const t = await boot();
		const res = await t.call(t.session.headers);
		expect(res.status).toBe(200);
		const body = (await res.json()) as Answer;
		expect(body.as_of).toBe(NOW.toISOString());
		expect(body.jobs.map((j) => [j.name, j.state, j.overdue])).toEqual([
			["fine", "ok", false],
			["stopped", "overdue", true],
			["broken", "failing", false],
			["brand_new", "never_ran", false],
		]);
		const broken = body.jobs.find((j) => j.name === "broken");
		expect(broken).toMatchObject({
			attempts: 5,
			last_error_class: "PartitionStrayRowsError",
			last_error_code: "23514",
			last_failure_at: ago(MINUTE).toISOString(),
			every_seconds: 3600,
		});
	});

	it("never says ok for a schedule that never ran, and gives it no times", async () => {
		const t = await boot({ list: async () => [] });
		const body = (await (await t.call(t.session.headers)).json()) as Answer;
		for (const job of body.jobs) {
			expect(job.state).toBe("never_ran");
			expect(job.next_run_at).toBeNull();
			expect(job.last_success_at).toBeNull();
		}
	});

	it("says whether the server that answered runs jobs, and answers the same from one that does not", async () => {
		const o = await boot({ runsHere: true });
		const on = (await (await o.call(o.session.headers)).json()) as Answer;
		const t = await boot({ runsHere: false });
		const off = (await (await t.call(t.session.headers)).json()) as Answer;
		expect(on.this_server_runs_jobs).toBe(true);
		expect(off.this_server_runs_jobs).toBe(false);
		expect(off.jobs).toEqual(on.jobs);
	});

	it("answers 500 with the fixed error, never the driver's text, when the table cannot be read", async () => {
		const t = await boot({
			list: async () => {
				throw new Error("connect ECONNREFUSED 10.9.8.7:5432");
			},
		});
		const res = await t.call(t.session.headers);
		expect(res.status).toBe(500);
		const text = JSON.stringify(await res.json());
		expect(text).not.toContain("10.9.8.7");
		expect(text).toContain("internal");
	});

	it("says a runner was seen when one ticked within the limit", async () => {
		const t = await boot();
		const body = (await (await t.call(t.session.headers)).json()) as Answer;
		expect(body.runner).toEqual({
			state: "seen",
			last_seen_at: ago(MINUTE).toISOString(),
			stale_after_seconds: 180,
		});
	});

	it("reports a runner that stopped once its last tick is older than the limit, while every job row still looks ok", async () => {
		const t = await boot({
			seenAt: ago(3 * MINUTE + 1),
			list: async () => [row("fine")],
		});
		const body = (await (await t.call(t.session.headers)).json()) as Answer;
		expect(body.runner.state).toBe("not_seen");
		expect(body.runner.last_seen_at).toBe(ago(3 * MINUTE + 1).toISOString());
		// The rows alone cannot tell, which is why the runner has its own state.
		expect(body.jobs.find((j) => j.name === "fine")?.state).toBe("ok");
	});

	it("says never_seen on a fresh install before the first tick, and no job says ok", async () => {
		const t = await boot({ seenAt: null, list: async () => [] });
		const body = (await (await t.call(t.session.headers)).json()) as Answer;
		expect(body.runner).toEqual({
			state: "never_seen",
			last_seen_at: null,
			stale_after_seconds: 180,
		});
		expect(body.jobs.some((j) => j.state === "ok")).toBe(false);
	});

	it("needs a session or a key", async () => {
		const t = await boot();
		expect((await t.call({})).status).toBe(401);
	});

	it("lets a read key that reaches every site read it, and refuses a key restricted to one site and a key without read", async () => {
		const t = await boot();
		const read = await testKey(t.keys, { scopes: ["read"] });
		expect((await t.call(read.headers)).status).toBe(200);
		const onlyOne = await testKey(t.keys, {
			scopes: ["read"],
			siteId: t.site.id,
		});
		expect((await t.call(onlyOne.headers)).status).toBe(403);
		const ingest = await testKey(t.keys, { scopes: ["ingest"] });
		expect((await t.call(ingest.headers)).status).toBe(403);
	});
});

it("shows the site, kind, hold and cap without message data", async () => {
	const t = await boot();
	const result = await (await t.call(t.session.headers)).json();
	expect(result).toHaveProperty("email_outbox", [
		{ site_id: t.site.id, kind: "sale", state: "cap", daily_cap: 3, count: 4 },
	]);
});
