import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createShutdown } from "./shutdown.js";
import { captureLogger } from "./test-helpers.js";

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

function setup(
	options: { timeoutMs?: number; stopAccepting?: () => Promise<void> } = {},
) {
	const events: string[] = [];
	const exits: number[] = [];
	const { logger, lines } = captureLogger();
	const shutdown = createShutdown({
		logger,
		timeoutMs: options.timeoutMs ?? 1_000,
		exit: (code) => {
			exits.push(code);
		},
		stopAccepting:
			options.stopAccepting ??
			(async () => {
				events.push("stop accepting");
			}),
	});
	return { shutdown, events, exits, lines };
}

describe("shutdown", () => {
	it("stops accepting, then runs each handler once in reverse order of registration, then exits 0", async () => {
		const { shutdown, events, exits } = setup();
		shutdown.register("database pool", async () => {
			events.push("pool");
		});
		shutdown.register("event buffer", async () => {
			events.push("buffer");
		});
		shutdown.register("jobs", () => {
			events.push("jobs");
		});
		await shutdown.run("SIGTERM");
		expect(events).toEqual(["stop accepting", "jobs", "buffer", "pool"]);
		expect(exits).toEqual([0]);
	});

	it("waits for a handler to finish before it starts the next one", async () => {
		const { shutdown, events } = setup();
		shutdown.register("first", async () => {
			events.push("first done");
		});
		shutdown.register("second", async () => {
			events.push("second start");
			await new Promise((resolve) => setTimeout(resolve, 100));
			events.push("second done");
		});
		const done = shutdown.run("SIGINT");
		await vi.advanceTimersByTimeAsync(200);
		await done;
		expect(events).toEqual([
			"stop accepting",
			"second start",
			"second done",
			"first done",
		]);
	});

	it("runs nothing again on a second signal", async () => {
		const { shutdown, events, exits, lines } = setup();
		let calls = 0;
		shutdown.register("slow", async () => {
			calls += 1;
			await new Promise((resolve) => setTimeout(resolve, 100));
		});
		const first = shutdown.run("SIGTERM");
		await shutdown.run("SIGTERM");
		await shutdown.run("SIGINT");
		await vi.advanceTimersByTimeAsync(200);
		await first;
		expect(calls).toBe(1);
		expect(events).toEqual(["stop accepting"]);
		expect(exits).toEqual([0]);
		const logged = lines.map((line) => JSON.parse(line).event);
		expect(
			logged.filter((event) => event === "shutdown_repeated"),
		).toHaveLength(2);
	});

	it("runs the remaining handlers when one fails, logs its class and exits 1", async () => {
		const { shutdown, events, exits, lines } = setup();
		shutdown.register("last", async () => {
			events.push("last");
		});
		shutdown.register("broken", async () => {
			throw new Error("secret detail from a driver");
		});
		await shutdown.run("SIGTERM");
		expect(events).toContain("last");
		expect(exits).toEqual([1]);
		const text = lines.join("\n");
		expect(text).toContain("shutdown_handler_failed");
		expect(text).toContain('"handler":"broken"');
		expect(text).not.toContain("secret detail");
	});

	it("forces the exit at the time limit when a handler hangs", async () => {
		const { shutdown, events, exits, lines } = setup({ timeoutMs: 500 });
		shutdown.register("last", async () => {
			events.push("last");
		});
		shutdown.register("hangs", () => new Promise<void>(() => {}));
		void shutdown.run("SIGTERM");
		await vi.advanceTimersByTimeAsync(499);
		expect(exits).toEqual([]);
		await vi.advanceTimersByTimeAsync(2);
		expect(exits).toEqual([1]);
		expect(events).not.toContain("last");
		expect(lines.map((line) => JSON.parse(line).event)).toContain(
			"shutdown_forced",
		);
	});

	it("forces the exit when the server never stops accepting", async () => {
		const { shutdown, exits } = setup({
			timeoutMs: 500,
			stopAccepting: () => new Promise<void>(() => {}),
		});
		void shutdown.run("SIGTERM");
		await vi.advanceTimersByTimeAsync(600);
		expect(exits).toEqual([1]);
	});

	it("does not force the exit after a clean run", async () => {
		const { shutdown, exits } = setup({ timeoutMs: 500 });
		await shutdown.run("SIGTERM");
		await vi.advanceTimersByTimeAsync(5_000);
		expect(exits).toEqual([0]);
	});

	it("refuses a registration after shutdown has started", async () => {
		const { shutdown } = setup();
		await shutdown.run("SIGTERM");
		expect(() => shutdown.register("late", async () => {})).toThrow();
	});

	it("listens for SIGTERM and SIGINT and runs on each once", async () => {
		const { shutdown, events } = setup();
		const handlers = new Map<string, () => void>();
		shutdown.listen({
			on: (signal: string, handler: () => void) => {
				handlers.set(signal, handler);
			},
		});
		expect([...handlers.keys()].sort()).toEqual(["SIGINT", "SIGTERM"]);
		handlers.get("SIGTERM")?.();
		handlers.get("SIGINT")?.();
		await vi.advanceTimersByTimeAsync(10);
		expect(events).toEqual(["stop accepting"]);
	});
});
