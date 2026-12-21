import { request } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app.js";
import { createHttpServer } from "./listener.js";
import { createLogger } from "./log.js";
import {
	closeServer,
	fakeOwnerStore,
	listen,
	ownerSession,
	get as plainGet,
	type RawResponse,
	testOptions,
} from "./test-helpers.js";

/**
 * Nothing the server prints may come from anywhere but the logger. A dependency
 * that catches an error may call console.error, and the adapter does, so this
 * test starts the real listener with the real logger (which writes to stderr),
 * captures the raw stderr and stdout streams and the console, sends the same
 * request with HEAD and with GET to every kind of answer, and asserts that each
 * captured line is a JSON object of the logger with an `event` field.
 */
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

function capture() {
	const out: string[] = [];
	const take = (chunk: unknown) => {
		out.push(String(chunk));
		return true;
	};
	vi.spyOn(process.stderr, "write").mockImplementation(take);
	vi.spyOn(process.stdout, "write").mockImplementation(take);
	for (const name of ["error", "warn", "info", "log", "debug"] as const) {
		vi.spyOn(console, name).mockImplementation((...args: unknown[]) => {
			out.push(args.map((arg) => String(arg)).join(" "));
		});
	}
	return () =>
		out
			.join("")
			.split("\n")
			.filter((line) => line !== "");
}

async function start(open: boolean) {
	const page = await listen((req, res) => {
		if (req.url === "/redir") {
			res.writeHead(307, { location: "/", "content-type": "text/plain" });
			res.end("moved");
		} else if (req.url === "/missing") {
			res.writeHead(404, { "content-type": "text/plain" });
			res.end("no page");
		} else if (req.url === "/stream") {
			res.writeHead(200, { "content-type": "text/plain" });
			res.write("first ");
			setTimeout(() => res.end("last"), 50);
		} else {
			res.writeHead(200, { "content-type": "text/html" });
			res.end("<p>page</p>");
		}
	});
	const port = page.port;
	if (!open) await closeServer(page.server);
	else cleanups.push(() => closeServer(page.server));
	const logger = createLogger();
	const owners = fakeOwnerStore();
	const session = await ownerSession(owners);
	const app = createApp(
		testOptions({
			dashboardOrigin: `http://127.0.0.1:${port}`,
			logger,
			owners,
		}),
	);
	const server = createHttpServer(app, logger);
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	cleanups.push(() => closeServer(server));
	const address = server.address();
	const served = typeof address === "object" && address ? address.port : 0;
	sessions.set(served, session.headers);
	return served;
}

/** The owner's cookie and CSRF token of each server (#47), sent by `get`. */
const sessions = new Map<number, Record<string, string>>();
const get: typeof plainGet = (port, path, options = {}) =>
	plainGet(port, path, {
		...options,
		headers: { ...sessions.get(port), ...options.headers },
	});

const MATTERS = [
	"content-security-policy",
	"x-content-type-options",
	"referrer-policy",
	"x-request-id",
];

function same(head: RawResponse, getAnswer: RawResponse) {
	expect(head.status).toBe(getAnswer.status);
	for (const name of MATTERS) {
		expect(head.headers[name], name).toBeDefined();
		expect(getAnswer.headers[name], name).toBeDefined();
	}
	for (const name of ["x-content-type-options", "referrer-policy"]) {
		expect(head.headers[name]).toBe(getAnswer.headers[name]);
	}
	expect(head.body.length).toBe(0);
}

describe("nothing is printed outside the logger", () => {
	const forwarded = ["/", "/redir", "/missing", "/stream", "/x/y?z=1"];
	const own = ["/health", "/v1/sites"];

	it("answers HEAD and GET alike and prints only logger lines", async () => {
		const port = await start(true);
		const lines = capture();
		const answers: [string, RawResponse, RawResponse][] = [];
		for (const path of [...forwarded, ...own]) {
			const head = await get(port, path, { method: "HEAD" });
			const got = await get(port, path, { method: "GET" });
			answers.push([path, head, got]);
		}
		const printed = lines();
		for (const line of printed) {
			const parsed = JSON.parse(line);
			expect(typeof parsed.event, line).toBe("string");
		}
		// One request line for each of the requests, 7 paths with 2 methods.
		expect(printed.length).toBe(answers.length * 2);
		for (const [path, head, got] of answers) {
			expect(head.status, path).toBe(got.status);
			expect(head.body.length, path).toBe(0);
			if (forwarded.includes(path)) same(head, got);
			else expect(head.headers["x-request-id"]).toBeDefined();
		}
		expect(answers.find(([p]) => p === "/redir")?.[1].status).toBe(307);
		expect(answers.find(([p]) => p === "/missing")?.[1].status).toBe(404);
		expect(answers.find(([p]) => p === "/health")?.[1].status).toBe(200);
		expect(answers.find(([p]) => p === "/v1/sites")?.[1].status).toBe(200);
	});

	it("answers HEAD and GET alike without a session, for a page and for /v1, and prints only logger lines", async () => {
		const port = await start(true);
		const lines = capture();
		for (const [path, status] of [
			["/", 303],
			["/x/y?z=1", 303],
			["/v1/sites", 401],
		] as const) {
			const head = await plainGet(port, path, { method: "HEAD" });
			const got = await plainGet(port, path, { method: "GET" });
			expect(head.status, path).toBe(status);
			expect(got.status, path).toBe(status);
			expect(head.body.length, path).toBe(0);
			expect(head.headers["x-request-id"], path).toBeDefined();
		}
		for (const line of lines()) {
			expect(typeof JSON.parse(line).event, line).toBe("string");
		}
	});

	it("prints only logger lines for the 502 and for other methods", async () => {
		const port = await start(false);
		const lines = capture();
		const head = await get(port, "/", { method: "HEAD" });
		const got = await get(port, "/", { method: "GET" });
		same(head, got);
		expect(head.status).toBe(502);
		const options = await get(port, "/", { method: "OPTIONS" });
		const post = await get(port, "/", { method: "POST", body: "a=1" });
		expect(options.status).toBe(502);
		expect(post.status).toBe(502);
		for (const line of lines()) {
			expect(typeof JSON.parse(line).event, line).toBe("string");
		}
	});

	it("prints only logger lines for other methods to a page", async () => {
		const port = await start(true);
		const lines = capture();
		for (const method of ["OPTIONS", "POST", "PUT", "DELETE", "PATCH"]) {
			const res = await get(port, "/", { method, body: "a=1" });
			expect(res.status, method).toBe(200);
		}
		for (const line of lines()) {
			expect(typeof JSON.parse(line).event, line).toBe("string");
		}
	});

	it("prints only logger lines when the client leaves in the middle of an answer", async () => {
		const port = await start(true);
		const lines = capture();
		for (const method of ["GET", "HEAD"]) {
			await new Promise<void>((done) => {
				const req = request(
					{ host: "127.0.0.1", port, path: "/stream", method, agent: false },
					(res) => {
						res.once("data", () => req.destroy());
						res.on("close", () => done());
						res.resume();
					},
				);
				req.on("error", () => done());
				req.on("close", () => done());
				req.end();
			});
		}
		await new Promise((resolve) => setTimeout(resolve, 150));
		for (const line of lines()) {
			expect(typeof JSON.parse(line).event, line).toBe("string");
		}
	});
});
