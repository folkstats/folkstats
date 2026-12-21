import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { EXIT, run } from "./run.js";
import { type FakeApi, type Routes, startFakeApi } from "./testing/fake-api.js";
import { jobFixture, jobsFixture } from "./testing/fixtures.js";
import { fakeApiKey } from "./testing/secrets.js";

/** `folkstats jobs` (#63), against a fake of the API on a loopback port. */

let home = "";
let api: FakeApi | undefined;
const key = fakeApiKey();

beforeAll(() => {
	home = mkdtempSync(join(tmpdir(), "mm-cli-jobs-"));
});
afterAll(() => {
	rmSync(home, { recursive: true, force: true });
});
afterEach(async () => {
	await api?.close();
	api = undefined;
});

async function cli(argv: string[], routes: Routes) {
	api = await startFakeApi(routes);
	const out: string[] = [];
	const err: string[] = [];
	const code = await run(argv, {
		env: { HOME: home, METRICS_URL: api.url, METRICS_API_KEY: key },
		out: (text) => out.push(text),
		err: (text) => err.push(text),
	});
	return { code, out: out.join("\n"), err: err.join("\n"), fake: api };
}

describe("jobs", () => {
	it("prints each job with its state, whether it is overdue and its times, and the answer with --json", async () => {
		const answer = jobsFixture({
			jobs: [
				jobFixture({ name: "partitions_ahead", every_seconds: 86400 }),
				jobFixture({
					name: "old_salts",
					state: "failing",
					attempts: 2,
					last_failure_at: "2026-12-09T11:59:00.000Z",
					last_error_class: "DatabaseError",
					last_error_code: "57P01",
				}),
				jobFixture({
					name: "old_server_event_keys",
					state: "never_ran",
					overdue: true,
					last_started_at: null,
					last_success_at: null,
				}),
			],
		});
		const result = await cli(["jobs"], {
			"GET /v1/jobs": { status: 200, body: answer },
		});
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(result.fake.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
			"GET /v1/jobs",
		]);
		expect(result.out).toMatch(/partitions_ahead\s+ok\s+no\s+24h/);
		expect(result.out).toMatch(/old_salts\s+failing\s+no\s+1h/);
		expect(result.out).toMatch(/old_server_event_keys\s+never_ran\s+yes/);
		expect(result.out).toContain("DatabaseError 57P01");
		expect(result.out).toContain("never");
		const json = await cli(["jobs", "--json"], {
			"GET /v1/jobs": { status: 200, body: answer },
		});
		expect(JSON.parse(json.out)).toEqual(answer);
	});

	it("says when the server that answered runs no jobs", async () => {
		const result = await cli(["jobs"], {
			"GET /v1/jobs": {
				status: 200,
				body: jobsFixture({ this_server_runs_jobs: false }),
			},
		});
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(result.out).toContain(
			"The server that answered runs no jobs, because its METRICS_JOBS is off.",
		);
		expect(result.out).not.toContain("another server");
	});

	it("says when no runner has ticked within the limit, and when none ever has", async () => {
		const stopped = await cli(["jobs"], {
			"GET /v1/jobs": {
				status: 200,
				body: jobsFixture({
					runner: {
						state: "not_seen",
						last_seen_at: "2026-12-09T10:00:00.000Z",
						stale_after_seconds: 180,
					},
				}),
			},
		});
		expect(stopped.out).toMatch(/runner\s+not_seen/);
		expect(stopped.out).toContain(
			"No server has run jobs since 2026-12-09T10:00:00.000Z, longer ago than 3 minutes.",
		);
		const fresh = await cli(["jobs"], {
			"GET /v1/jobs": {
				status: 200,
				body: jobsFixture({
					runner: {
						state: "never_seen",
						last_seen_at: null,
						stale_after_seconds: 180,
					},
				}),
			},
		});
		expect(fresh.out).toContain("No server has run jobs on this database yet.");
		const live = await cli(["jobs"], {
			"GET /v1/jobs": { status: 200, body: jobsFixture() },
		});
		expect(live.out).toMatch(/runner\s+seen/);
	});

	it("says a job that never ran is not healthy", async () => {
		const result = await cli(["jobs"], {
			"GET /v1/jobs": {
				status: 200,
				body: jobsFixture({
					jobs: [jobFixture({ state: "never_ran", last_success_at: null })],
				}),
			},
		});
		expect(result.out).toContain("never_ran is not healthy");
	});

	it("fails with the API's error when the key may not read the jobs", async () => {
		const result = await cli(["jobs"], {
			"GET /v1/jobs": {
				status: 403,
				body: {
					error: {
						code: "forbidden",
						message: "This key may not do that.",
						request_id: "r",
					},
				},
			},
		});
		expect(result.code).toBe(EXIT.failure);
		expect(result.err).toContain("forbidden");
	});
});

it("reports capped mail alongside job health", async () => {
	const result = await cli(["jobs"], {
		"GET /v1/jobs": {
			status: 200,
			body: {
				...jobsFixture(),
				email_outbox: [
					{
						site_id: "00000000-0000-4000-8000-000000000033",
						kind: "sale",
						state: "cap",
						daily_cap: 3,
						count: 7,
					},
				],
			},
		},
	});
	expect(result.out).toMatch(/sale.*cap.*3.*7/);
});
