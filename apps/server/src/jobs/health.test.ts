import { describe, expect, it } from "vitest";
import { healthOf, RUNNER_STALE_MS, runnerHealth } from "./health.js";
import type { JobRow } from "./job-store.js";
import { DEFAULT_POLL_MS, HEARTBEAT_EVERY_MS } from "./runner.js";

/**
 * What the health route says of one schedule (#63). Pure, so every state is
 * driven here with a clock the test holds. The overdue logic was removed
 * once on purpose, and the stopped schedule below was seen to read `ok`.
 */

const NOW = new Date("2026-12-10T12:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const ago = (ms: number) => new Date(NOW.getTime() - ms);

const definition = {
	name: "tidy",
	summary: "Tidies.",
	everyMs: HOUR,
	graceMs: 15 * MINUTE,
};

function row(overrides: Partial<JobRow> = {}): JobRow {
	return {
		name: "tidy",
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

describe("the health of a job", () => {
	it("is ok when the last attempt succeeded and the next run is not late", () => {
		const health = healthOf(definition, row(), NOW);
		expect(health.state).toBe("ok");
		expect(health.overdue).toBe(false);
		expect(health.nextRunAt).toEqual(row().runAt);
		expect(health.lastSuccessAt).toEqual(ago(30 * MINUTE));
	});

	it("is never_ran, and never ok, for a schedule with no row", () => {
		const health = healthOf(definition, undefined, NOW);
		expect(health.state).toBe("never_ran");
		expect(health.overdue).toBe(false);
		expect(health.nextRunAt).toBeNull();
		expect(health.lastSuccessAt).toBeNull();
	});

	it("is never_ran for a row no attempt has finished, and says it is overdue when it was due long ago", () => {
		const fresh = row({
			runAt: ago(MINUTE),
			lastStartedAt: null,
			lastSuccessAt: null,
		});
		expect(healthOf(definition, fresh, NOW).state).toBe("never_ran");
		expect(healthOf(definition, fresh, NOW).overdue).toBe(false);
		const stuck = { ...fresh, runAt: ago(HOUR) };
		expect(healthOf(definition, stuck, NOW)).toMatchObject({
			state: "never_ran",
			overdue: true,
		});
	});

	it("is overdue when its schedule stopped: it succeeded once and its run was due longer ago than the grace", () => {
		const stopped = row({
			runAt: ago(15 * MINUTE + 1),
			lastSuccessAt: ago(HOUR + 15 * MINUTE + 1),
		});
		expect(healthOf(definition, stopped, NOW)).toMatchObject({
			state: "overdue",
			overdue: true,
		});
		const withinGrace = { ...stopped, runAt: ago(15 * MINUTE) };
		expect(healthOf(definition, withinGrace, NOW)).toMatchObject({
			state: "ok",
			overdue: false,
		});
	});

	it("is failing when the last attempt failed after the last success, while it waits for a retry", () => {
		const retrying = row({
			attempts: 2,
			runAt: new Date(NOW.getTime() + MINUTE),
			lastFailureAt: ago(MINUTE),
			lastErrorClass: "PartitionStrayRowsError",
		});
		expect(healthOf(definition, retrying, NOW)).toMatchObject({
			state: "failing",
			attempts: 2,
			lastErrorClass: "PartitionStrayRowsError",
		});
	});

	it("is failing when it is dead, and when it never succeeded at all", () => {
		const dead = row({
			state: "dead",
			attempts: 5,
			lastFailureAt: ago(MINUTE),
		});
		expect(healthOf(definition, dead, NOW).state).toBe("failing");
		const neverOk = row({ lastSuccessAt: null, lastFailureAt: ago(MINUTE) });
		expect(healthOf(definition, neverOk, NOW).state).toBe("failing");
	});

	it("is ok again once a success follows a failure", () => {
		const recovered = row({
			lastFailureAt: ago(40 * MINUTE),
			lastSuccessAt: ago(30 * MINUTE),
		});
		expect(healthOf(definition, recovered, NOW).state).toBe("ok");
	});

	it("is failing before overdue when both hold, and keeps the overdue flag", () => {
		const both = row({
			runAt: ago(HOUR),
			lastFailureAt: ago(2 * HOUR),
			lastSuccessAt: ago(3 * HOUR),
		});
		expect(healthOf(definition, both, NOW)).toMatchObject({
			state: "failing",
			overdue: true,
		});
	});

	it("says a job is running only while its holder's lease lasts", () => {
		const held = row({
			state: "running",
			runAt: ago(MINUTE),
			lockedUntil: new Date(NOW.getTime() + MINUTE),
		});
		expect(healthOf(definition, held, NOW).running).toBe(true);
		const lapsed = { ...held, lockedUntil: ago(1) };
		expect(healthOf(definition, lapsed, NOW).running).toBe(false);
	});

	it("uses a grace of 15 minutes when the schedule names none", () => {
		const { graceMs: _, ...plain } = definition;
		expect(
			healthOf(plain, row({ runAt: ago(15 * MINUTE + 1) }), NOW).overdue,
		).toBe(true);
		expect(healthOf(plain, row({ runAt: ago(15 * MINUTE) }), NOW).overdue).toBe(
			false,
		);
	});
});

describe("whether a runner is alive (#63, review)", () => {
	it("says never_seen before any runner has ticked, so a fresh install is never ok", () => {
		expect(runnerHealth(null, NOW)).toEqual({
			state: "never_seen",
			lastSeenAt: null,
		});
	});

	it("says seen while the last tick is within the limit, and not_seen once it is older", () => {
		const limit = RUNNER_STALE_MS;
		expect(runnerHealth(ago(limit), NOW).state).toBe("seen");
		expect(runnerHealth(ago(limit + 1), NOW)).toEqual({
			state: "not_seen",
			lastSeenAt: ago(limit + 1),
		});
	});

	it("allows a few ticks and a heartbeat interval before it says not_seen", () => {
		expect(RUNNER_STALE_MS).toBeGreaterThanOrEqual(
			HEARTBEAT_EVERY_MS + 3 * DEFAULT_POLL_MS,
		);
		expect(RUNNER_STALE_MS).toBeLessThanOrEqual(5 * MINUTE);
	});
});
