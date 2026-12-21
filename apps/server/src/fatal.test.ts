import { describe, expect, it } from "vitest";
import { installFatalHandlers } from "./fatal.js";
import { captureLogger } from "./test-helpers.js";

function setup() {
	const handlers = new Map<string, (error: unknown) => void>();
	const exits: number[] = [];
	const { logger, lines } = captureLogger();
	installFatalHandlers({
		logger,
		target: {
			on: (event: string, handler: (error: unknown) => void) => {
				handlers.set(event, handler);
			},
		},
		exit: (code) => {
			exits.push(code);
		},
	});
	return { handlers, exits, lines };
}

class DriverError extends Error {
	code = "57P01";
}

describe("errors outside a request", () => {
	it("listens for both kinds", () => {
		expect([...setup().handlers.keys()].sort()).toEqual([
			"uncaughtException",
			"unhandledRejection",
		]);
	});

	for (const kind of ["uncaughtException", "unhandledRejection"]) {
		it(`logs ${kind} by class and code only, then exits 1`, () => {
			const { handlers, exits, lines } = setup();
			handlers.get(kind)?.(new DriverError("row 7 holds secret-value"));
			expect(exits).toEqual([1]);
			expect(lines).toHaveLength(1);
			const line = JSON.parse(lines[0] as string);
			expect(line.event).toBe("fatal_error");
			expect(line.level).toBe("error");
			expect(line.error_class).toBe("DriverError");
			expect(line.error_code).toBe("57P01");
			expect(lines[0]).not.toContain("secret-value");
		});
	}

	it("logs a thrown string without its text", () => {
		const { handlers, lines } = setup();
		handlers.get("unhandledRejection")?.("secret-value");
		expect(lines[0]).not.toContain("secret-value");
	});

	it("logs once when a second error follows", () => {
		const { handlers, lines } = setup();
		handlers.get("uncaughtException")?.(new Error("a"));
		handlers.get("unhandledRejection")?.(new Error("b"));
		expect(lines).toHaveLength(1);
	});
});
