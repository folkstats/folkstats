import { randomBytes } from "node:crypto";
import { errorBodySchema } from "@folkstats/core";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import {
	captureLogger,
	rawSend,
	serveApp,
	testOptions,
} from "./test-helpers.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

const mk = () => `mk${randomBytes(8).toString("hex")}`;

async function start() {
	const { logger, lines } = captureLogger();
	const app = createApp(
		testOptions({ dashboardOrigin: "http://127.0.0.1:9", logger }),
	);
	const served = await serveApp(app, logger);
	cleanups.push(served.close);
	return { port: served.port, lines };
}

/** Requests the Node HTTP parser refuses before the adapter or the app runs. */
function cases(marker: string): Record<string, string> {
	return {
		"no Host header": `GET /${marker}?q=${marker} HTTP/1.1\r\nUser-Agent: ${marker}\r\nCookie: ${marker}\r\nConnection: close\r\n\r\n`,
		"unknown method": `${marker.toUpperCase()} /${marker} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`,
		garbage: `${marker}\r\n${marker}\r\n\r\n`,
		"70 KB header": `GET /x HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Big: ${marker}${"a".repeat(70_000)}\r\n\r\n`,
	};
}

describe("requests the HTTP parser refuses", () => {
	for (const label of [
		"no Host header",
		"unknown method",
		"garbage",
		"70 KB header",
	]) {
		it(`answers ${label} with the error shape, an id and one log line`, async () => {
			const { port, lines } = await start();
			const marker = mk();
			const reply = await rawSend(port, cases(marker)[label] as string);
			expect(reply.status).toBe(400);
			expect(reply.headers["content-type"]).toBe("application/json");
			expect(reply.headers.connection).toBe("close");
			const body = JSON.parse(reply.body);
			expect(errorBodySchema.safeParse(body).success).toBe(true);
			expect(body.error.code).toBe("bad_request");
			expect(reply.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
			expect(body.error.request_id).toBe(reply.headers["x-request-id"]);
			expect(lines).toHaveLength(1);
			const line = JSON.parse(lines[0] as string);
			expect(line.event).toBe("request");
			// No Host header reaches the adapter, which refuses it. The rest never get that far.
			expect(line.route).toBe(
				label === "no Host header" ? "(refused)" : "(malformed)",
			);
			expect(line.status).toBe(400);
			expect(line.method).toBeUndefined();
			expect(line.request_id).toBe(reply.headers["x-request-id"]);
			const everything = `${JSON.stringify(reply)}\n${lines.join("\n")}`;
			expect(everything).not.toContain(marker);
			expect(everything).not.toContain(marker.toUpperCase());
		});
	}
});
