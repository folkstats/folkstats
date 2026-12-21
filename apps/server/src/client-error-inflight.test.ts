import { connect } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { type App, createApp } from "./app.js";
import { createHttpServer } from "./listener.js";
import { captureLogger, testOptions } from "./test-helpers.js";

/**
 * A parser error on a socket that has a response in flight. Node's own
 * default handler never writes an error into such a response. Ours must not
 * either, and a request that was accepted must not be answered with a 400.
 */
const servers: { close: () => void }[] = [];
afterEach(() => {
	for (const server of servers.splice(0)) server.close();
});

async function start() {
	const { logger, lines } = captureLogger();
	const mount = (app: App) => {
		app.get("/__test/stream", async (c) => {
			const stream = new ReadableStream({
				async start(controller) {
					const encoder = new TextEncoder();
					controller.enqueue(encoder.encode("first-piece "));
					await new Promise((resolve) => setTimeout(resolve, 400));
					controller.enqueue(encoder.encode("last-piece"));
					controller.close();
				},
			});
			return c.body(stream, 200, { "content-type": "text/plain" });
		});
	};
	const app = createApp(
		testOptions({ dashboardOrigin: "http://127.0.0.1:9", logger, mount }),
	);
	const server = createHttpServer(app, logger);
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	servers.push({
		close: () => {
			server.closeAllConnections();
			server.close();
		},
	});
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	return { port, lines };
}

function converse(
	port: number,
	steps: { send: string; wait: number }[],
): Promise<{ data: string; closed: boolean }> {
	return new Promise((resolve) => {
		const socket = connect(port, "127.0.0.1");
		let data = "";
		socket.setEncoding("utf8");
		socket.on("data", (part: string) => {
			data += part;
		});
		socket.on("error", () => {});
		socket.on("close", () => resolve({ data, closed: true }));
		socket.setTimeout(3_000, () => {
			socket.destroy();
		});
		(async () => {
			for (const step of steps) {
				socket.write(step.send);
				await new Promise((r) => setTimeout(r, step.wait));
			}
		})();
	});
}

const statusLines = (data: string) => data.match(/HTTP\/1\.1 \d{3}/g) ?? [];

describe("a parser error with a response in flight", () => {
	it("writes nothing into a response that has started, and closes the socket", async () => {
		const { port, lines } = await start();
		const { data, closed } = await converse(port, [
			{
				send: "GET /__test/stream HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
				wait: 150,
			},
			{ send: "\x00\x01garbage\r\n\r\n", wait: 800 },
		]);
		expect(closed).toBe(true);
		expect(statusLines(data)).toEqual(["HTTP/1.1 200"]);
		expect(data).not.toContain("bad_request");
		expect(data).toContain("first-piece");
		// The refusal is still logged, under the fixed route name.
		const entry = lines
			.map((l) => JSON.parse(l))
			.find((e) => e.route === "(malformed)");
		expect(entry.status).toBe(400);
	});

	it("still answers the shaped 400 with an id when nothing is in flight", async () => {
		const { port } = await start();
		for (const raw of [
			"GET / HTTP/1.1\r\nConnection: close\r\n\r\n",
			"XGET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
			"\x00\x01garbage\r\n\r\n",
			`GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Big: ${"a".repeat(70_000)}\r\n\r\n`,
		]) {
			const { data } = await converse(port, [{ send: raw, wait: 200 }]);
			expect(statusLines(data)).toEqual(["HTTP/1.1 400"]);
			expect(data).toContain("bad_request");
			expect(data).toMatch(/x-request-id: [0-9a-f-]{36}/);
		}
	});

	it("does not answer 400 to an accepted event when extra bytes follow on the same socket", async () => {
		const { port } = await start();
		const body = '{"type":"pageview"}';
		const { data, closed } = await converse(port, [
			{
				send: `POST /api/event HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\n\r\n${body}\x00\x01garbage\r\n\r\n`,
				wait: 600,
			},
		]);
		expect(closed).toBe(true);
		expect(statusLines(data)).toEqual(["HTTP/1.1 202"]);
		expect(data).not.toContain("bad_request");
	});
});
