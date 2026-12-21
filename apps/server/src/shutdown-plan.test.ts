import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createShutdown } from "./shutdown.js";
import { JOB_WAIT_LIMIT_MS, registerShutdown } from "./shutdown-plan.js";
import { captureLogger } from "./test-helpers.js";

/**
 * The order of the server's shutdown handlers (#63, review). The job runner
 * stops claiming first, the event buffer drains as it always did, and only
 * then does the server wait for the job in hand, with a bound of its own, just
 * before the pools close. A job waiting on a lock can no longer eat the time
 * the buffer needs.
 *
 * The order was broken once on purpose, with the wait registered last as
 * before review, and the first test failed.
 */

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

function parts(events: string[], jobsDone: Promise<void>) {
	const step = (name: string) => async (): Promise<void> => {
		events.push(name);
	};
	return {
		pool: { end: step("database pool") },
		queryPool: { end: step("query pool") },
		drops: { drain: step("drop counts") },
		botCounts: { drain: step("bot counts") },
		trafficCounts: { drain: step("traffic counts") },
		buffer: { drain: step("event buffer") },
		testMarks: { drain: step("test event marks") },
		keyUses: { drain: step("key last-used writes") },
		stripeFailures: { drain: step("stripe failed-signature writes") },
		plans: { stop: () => void events.push("tracking plans") },
		jobs: {
			halt: () => void events.push("jobs stop claiming"),
			settle: async (limitMs: number) => {
				events.push(`jobs wait ${limitMs}`);
				const bound = new Promise<"cut_off">((done) =>
					setTimeout(() => done("cut_off"), limitMs),
				);
				const result = await Promise.race([
					jobsDone.then(() => "done" as const),
					bound,
				]);
				events.push(`jobs ${result}`);
				return result;
			},
		},
	};
}

function shutdownWith(timeoutMs = 8_000) {
	const exits: number[] = [];
	const shutdown = createShutdown({
		logger: captureLogger().logger,
		timeoutMs,
		exit: (code) => void exits.push(code),
		stopAccepting: async () => {},
	});
	return { shutdown, exits };
}

describe("the shutdown order", () => {
	it("stops claiming first, drains the event buffer, and waits for the job in hand last, before the pools close", async () => {
		const events: string[] = [];
		const { shutdown, exits } = shutdownWith();
		registerShutdown(shutdown, parts(events, Promise.resolve()));
		await shutdown.run("SIGTERM");
		expect(events).toEqual([
			"jobs stop claiming",
			"tracking plans",
			"stripe failed-signature writes",
			"key last-used writes",
			"test event marks",
			"event buffer",
			"traffic counts",
			"bot counts",
			"drop counts",
			`jobs wait ${JOB_WAIT_LIMIT_MS}`,
			"jobs done",
			"query pool",
			"database pool",
		]);
		expect(exits).toEqual([0]);
	});

	it("drains the buffer even when the job in hand never ends, and cuts the job off within its own bound under the limit", async () => {
		const events: string[] = [];
		const { shutdown, exits } = shutdownWith();
		registerShutdown(shutdown, parts(events, new Promise(() => {})));
		const done = shutdown.run("SIGTERM");
		await vi.advanceTimersByTimeAsync(JOB_WAIT_LIMIT_MS);
		await done;
		expect(events.indexOf("event buffer")).toBeLessThan(
			events.indexOf(`jobs wait ${JOB_WAIT_LIMIT_MS}`),
		);
		expect(events).toContain("jobs cut_off");
		expect(events.at(-1)).toBe("database pool");
		expect(exits).toEqual([0]);
		expect(JOB_WAIT_LIMIT_MS).toBeLessThan(8_000 / 2);
	});

	it("registers no job handler for a server that runs no jobs", async () => {
		const events: string[] = [];
		const { shutdown } = shutdownWith();
		registerShutdown(shutdown, {
			...parts(events, Promise.resolve()),
			jobs: null,
		});
		await shutdown.run("SIGTERM");
		expect(events.some((e) => e.startsWith("jobs"))).toBe(false);
	});
});
