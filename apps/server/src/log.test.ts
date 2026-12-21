import { describe, expect, it } from "vitest";
import {
	createLogger,
	describeError,
	type LogEntry,
	safeMethod,
} from "./log.js";

function capture() {
	const lines: string[] = [];
	return { lines, logger: createLogger((line) => lines.push(line)) };
}

describe("the logger", () => {
	it("writes one JSON object per line with a time and a level", () => {
		const { logger, lines } = capture();
		logger.log({ level: "info", event: "listening", port: 3210 });
		expect(lines).toHaveLength(1);
		expect(lines[0]?.endsWith("\n")).toBe(true);
		const entry = JSON.parse(lines[0] as string);
		expect(entry.level).toBe("info");
		expect(entry.event).toBe("listening");
		expect(entry.port).toBe(3210);
		expect(new Date(entry.time).toISOString()).toBe(entry.time);
	});

	it("writes only the fields it names, even when a caller sneaks another in", () => {
		const { logger, lines } = capture();
		const sneaky = {
			level: "info",
			event: "request",
			status: 200,
			cookie: "sneaky-cookie",
			"user-agent": "sneaky-agent",
		} as unknown as LogEntry;
		logger.log(sneaky);
		const text = lines.join("");
		expect(text).not.toContain("sneaky");
		expect(Object.keys(JSON.parse(text)).sort()).toEqual([
			"event",
			"level",
			"status",
			"time",
		]);
	});
});

describe("describeError", () => {
	it("keeps the class name and a driver code and drops the message", () => {
		class DriverError extends Error {
			code = "23505";
		}
		const result = describeError(new DriverError("row 42 holds secret-value"));
		expect(result).toEqual({ error_class: "DriverError", error_code: "23505" });
		expect(JSON.stringify(result)).not.toContain("secret-value");
	});

	it("does not trust a code or a name that is not plain", () => {
		const odd = Object.assign(new Error("x"), {
			code: "has space and \n lines",
		});
		expect(describeError(odd)).toEqual({ error_class: "Error" });
		expect(describeError("a thrown string")).toEqual({ error_class: "Error" });
		expect(describeError(null)).toEqual({ error_class: "Error" });
	});
});

describe("safeMethod", () => {
	it("passes a standard method and hides any other", () => {
		expect(safeMethod("GET")).toBe("GET");
		expect(safeMethod("DELETE")).toBe("DELETE");
		expect(safeMethod("sk_live_abc")).toBe("OTHER");
		expect(safeMethod("get")).toBe("OTHER");
	});
});
