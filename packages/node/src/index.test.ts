import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import {
	createServer as createHttpServer,
	type IncomingMessage,
	type Server,
} from "node:http";
import { createServer as createTcpServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient, type Problem } from "./index.js";

/**
 * The Node SDK (#73) against fakes of the server on loopback ports: one that
 * answers, one that hangs, one that resets the connection, one that answers
 * garbage, and a port where nothing listens. Nothing here leaves 127.0.0.1.
 */

/** Shaped like an API key and made at run time, never a literal. */
const apiKey = () =>
	[
		"mmk",
		randomBytes(6).toString("hex"),
		randomBytes(32).toString("base64url"),
	].join("_");
const SITE = `mm_${randomBytes(16).toString("hex")}`;

interface Received {
	headers: IncomingMessage["headers"];
	body: { events: Record<string, unknown>[] };
	raw: string;
	bytes: number;
}

const servers: { close: () => void }[] = [];
afterEach(() => {
	for (const server of servers.splice(0)) server.close();
	vi.restoreAllMocks();
});

type Reply =
	| { status: number; body?: string; headers?: Record<string, string> }
	| "hang"
	| "reset";

/** An HTTP fake. `answer` decides each reply, by the number of the request. */
async function fake(
	answer: (n: number) => Reply,
): Promise<{ url: string; received: Received[] }> {
	const received: Received[] = [];
	const sockets = new Set<Socket>();
	const server: Server = createHttpServer((req, res) => {
		const parts: Buffer[] = [];
		req.on("data", (part: Buffer) => parts.push(part));
		req.on("end", () => {
			const raw = Buffer.concat(parts);
			received.push({
				headers: req.headers,
				body: JSON.parse(raw.toString()),
				raw: raw.toString(),
				bytes: raw.length,
			});
			const reply = answer(received.length);
			if (reply === "hang") return;
			if (reply === "reset") {
				req.socket.destroy();
				return;
			}
			res.writeHead(reply.status, {
				"content-type": "application/json",
				...reply.headers,
			});
			res.end(reply.body ?? "");
		});
	});
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	servers.push({
		close: () => {
			for (const socket of sockets) socket.destroy();
			server.close();
		},
	});
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	return { url: `http://127.0.0.1:${port}`, received };
}

/** A TCP server that answers every connection with bytes that are not HTTP. */
async function garbage(): Promise<string> {
	const server = createTcpServer((socket) => {
		socket.on("data", () => {
			socket.end("\u0000ÿthis is not http\r\n\r\n");
		});
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	servers.push({ close: () => server.close() });
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	return `http://127.0.0.1:${port}`;
}

/** A port that was free a moment ago, with nothing listening on it. */
async function refusedPort(): Promise<string> {
	const server = createTcpServer();
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	await new Promise<void>((done) => server.close(() => done()));
	return `http://127.0.0.1:${port}`;
}

const accepted = (n: number): Reply => ({
	status: 202,
	body: JSON.stringify({ accepted: n, duplicates: 0, dropped: 0 }),
});

function collect(): { problems: Problem[]; onError: (p: Problem) => void } {
	const problems: Problem[] = [];
	return { problems, onError: (problem) => problems.push(problem) };
}

describe("track and flush", () => {
	it("batches events and sends each batch with the key as a bearer token", async () => {
		const server = await fake(() => accepted(2));
		const key = apiKey();
		const client = createClient({
			url: server.url,
			apiKey: key,
			site: SITE,
			batchSize: 2,
			flushIntervalMs: 60_000,
		});
		for (let i = 0; i < 5; i++) {
			client.track({
				name: "signup",
				userId: `acct_${i}`,
				properties: { plan: "pro", seats: i, trial: false },
			});
		}
		await client.flush();
		await client.shutdown();
		expect(server.received.map((r) => r.body.events.length)).toEqual([2, 2, 1]);
		const first = server.received[0];
		expect(first?.headers.authorization).toBe(`Bearer ${key}`);
		expect(first?.headers["content-type"]).toBe("application/json");
		expect(first?.body.events[0]).toEqual({
			site: SITE,
			type: "event",
			name: "signup",
			user_id: "acct_0",
			idempotency_key: expect.stringMatching(/^[0-9a-f-]{36}$/),
			properties: { plan: "pro", seats: 0, trial: false },
		});
		const keys = server.received.flatMap((r) =>
			r.body.events.map((e) => e.idempotency_key),
		);
		expect(new Set(keys).size).toBe(5);
	});

	it("sends on its interval without a flush, and takes a time, a url, a site and a key of the caller's", async () => {
		const server = await fake(() => accepted(1));
		const client = createClient({
			url: `${server.url}/`,
			apiKey: apiKey(),
			site: SITE,
			flushIntervalMs: 20,
		});
		const other = `mm_${randomBytes(16).toString("hex")}`;
		client.track({
			name: "job_done",
			userId: "u1",
			url: "https://shop.example/jobs",
			time: new Date("2026-12-09T10:00:00.000Z"),
			site: other,
			idempotencyKey: "job:1:done",
		});
		await vi.waitFor(() => expect(server.received).toHaveLength(1), {
			timeout: 2_000,
		});
		expect(server.received[0]?.body.events[0]).toMatchObject({
			site: other,
			url: "https://shop.example/jobs",
			time: "2026-12-09T10:00:00.000Z",
			idempotency_key: "job:1:done",
		});
		await client.shutdown();
	});

	it("sends a batch as soon as it is full", async () => {
		const server = await fake(() => accepted(3));
		const client = createClient({
			url: server.url,
			apiKey: apiKey(),
			site: SITE,
			batchSize: 3,
			flushIntervalMs: 60_000,
		});
		for (let i = 0; i < 3; i++) client.track({ name: "n", userId: "u" });
		await vi.waitFor(() => expect(server.received).toHaveLength(1), {
			timeout: 2_000,
		});
		await client.shutdown();
	});
});

describe("a server that fails", () => {
	it("retries a batch with the same idempotency keys, and stops when it is taken", async () => {
		const server = await fake((n) => (n < 3 ? { status: 503 } : accepted(2)));
		const { problems, onError } = collect();
		const client = createClient({
			url: server.url,
			apiKey: apiKey(),
			site: SITE,
			retries: 2,
			retryDelayMs: 5,
			onError,
		});
		client.track({ name: "a", userId: "u" });
		client.track({ name: "b", userId: "u" });
		await client.flush();
		await client.shutdown();
		expect(server.received).toHaveLength(3);
		const keysOf = (r: Received | undefined) =>
			r?.body.events.map((e) => e.idempotency_key);
		expect(keysOf(server.received[1])).toEqual(keysOf(server.received[0]));
		expect(keysOf(server.received[2])).toEqual(keysOf(server.received[0]));
		expect(problems).toEqual([]);
	});

	it("drops the batch after a hang, without throwing, once each request's time is up", async () => {
		// A busy test runner must not consume the 100 ms before the server
		// sees the request. Fire each timeout only once its attempt arrives.
		const attempts: AbortController[] = [];
		const timeouts = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
			const timeout = new AbortController();
			attempts.push(timeout);
			return timeout.signal;
		});
		const server = await fake((n) => {
			attempts[n - 1]?.abort();
			return "hang";
		});
		const { problems, onError } = collect();
		const client = createClient({
			url: server.url,
			apiKey: apiKey(),
			site: SITE,
			timeoutMs: 100,
			retries: 1,
			retryDelayMs: 5,
			onError,
		});
		client.track({ name: "a", userId: "u" });
		await expect(client.flush()).resolves.toBeUndefined();
		expect(server.received).toHaveLength(2);
		expect(timeouts.mock.calls).toEqual([[100], [100]]);
		expect(problems).toEqual([{ reason: "timeout", dropped: 1 }]);
		await client.shutdown();
	});

	it("drops the batch after the connection is reset", async () => {
		const server = await fake(() => "reset");
		const { problems, onError } = collect();
		const client = createClient({
			url: server.url,
			apiKey: apiKey(),
			site: SITE,
			retries: 1,
			retryDelayMs: 5,
			onError,
		});
		client.track({ name: "a", userId: "u" });
		await client.flush();
		expect(server.received).toHaveLength(2);
		expect(problems).toEqual([{ reason: "network", dropped: 1 }]);
		await client.shutdown();
	});

	it("drops the batch when the answer is not HTTP, and when it is a 500 with garbage", async () => {
		const { problems, onError } = collect();
		const client = createClient({
			url: await garbage(),
			apiKey: apiKey(),
			site: SITE,
			retries: 1,
			retryDelayMs: 5,
			onError,
		});
		client.track({ name: "a", userId: "u" });
		await client.flush();
		await client.shutdown();
		const server = await fake(() => ({ status: 500, body: "<html>\u0000" }));
		const second = createClient({
			url: server.url,
			apiKey: apiKey(),
			site: SITE,
			retries: 0,
			onError,
		});
		second.track({ name: "a", userId: "u" });
		await second.flush();
		await second.shutdown();
		expect(problems).toEqual([
			{ reason: "network", dropped: 1 },
			{ reason: "server_error", dropped: 1, status: 500 },
		]);
	});

	it("takes a 2xx with a body it cannot read as sent", async () => {
		const server = await fake(() => ({ status: 202, body: "{not json" }));
		const { problems, onError } = collect();
		const client = createClient({
			url: server.url,
			apiKey: apiKey(),
			site: SITE,
			onError,
		});
		client.track({ name: "a", userId: "u" });
		await client.flush();
		await client.shutdown();
		expect(server.received).toHaveLength(1);
		expect(problems).toEqual([]);
	});

	it("does not retry a refusal, such as a key without the ingest scope", async () => {
		const server = await fake(() => ({
			status: 403,
			body: JSON.stringify({ error: { code: "forbidden" } }),
		}));
		const { problems, onError } = collect();
		const client = createClient({
			url: server.url,
			apiKey: apiKey(),
			site: SITE,
			retries: 3,
			onError,
		});
		client.track({ name: "a", userId: "u" });
		await client.flush();
		await client.shutdown();
		expect(server.received).toHaveLength(1);
		expect(problems).toEqual([{ reason: "refused", dropped: 1, status: 403 }]);
	});

	it("drops the batch when nothing listens at the address", async () => {
		const { problems, onError } = collect();
		const client = createClient({
			url: await refusedPort(),
			apiKey: apiKey(),
			site: SITE,
			retries: 1,
			retryDelayMs: 5,
			onError,
		});
		client.track({ name: "a", userId: "u" });
		await expect(client.flush()).resolves.toBeUndefined();
		await client.shutdown();
		expect(problems).toEqual([{ reason: "network", dropped: 1 }]);
	});
});

describe("never throwing into the host", () => {
	it("survives hostile input, bad options and an onError that throws, and never prints", async () => {
		const writes: string[] = [];
		for (const stream of [process.stdout, process.stderr]) {
			vi.spyOn(stream, "write").mockImplementation((chunk: unknown) => {
				writes.push(String(chunk));
				return true;
			});
		}
		for (const method of ["log", "info", "warn", "error", "debug"] as const) {
			vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
				writes.push(args.map(String).join(" "));
			});
		}
		const key = apiKey();
		const { problems, onError } = collect();
		const bad = [
			{},
			{ url: "not a url", apiKey: key, site: SITE },
			{ url: "ftp://127.0.0.1", apiKey: key, site: SITE },
			null,
			undefined,
			{ url: await refusedPort(), apiKey: key, site: SITE, batchSize: -1 },
		];
		for (const options of bad) {
			const client = createClient(options as never);
			client.track({ name: "a", userId: "u" });
			await client.flush();
			await client.shutdown();
		}
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		const client = createClient({
			url: await refusedPort(),
			apiKey: key,
			site: SITE,
			retries: 0,
			onError: (problem) => {
				onError(problem);
				throw new Error("the host's own bug");
			},
		});
		const hostile = [
			null,
			undefined,
			42,
			"signup",
			{ name: "", userId: "u" },
			{ name: "a", userId: "" },
			{ name: "a".repeat(121), userId: "u" },
			{ name: "a", userId: "u".repeat(257) },
			{ name: "a", userId: "u", properties: circular },
			{ name: "a", userId: "u", properties: { k: { nested: true } } },
			{ name: "a", userId: "u", idempotencyKey: "has space" },
			{ name: "a", userId: "u", time: new Date(Number.NaN) },
			{
				name: "a",
				userId: "u",
				get properties(): never {
					throw new Error("a getter that throws");
				},
			},
		];
		for (const event of hostile) {
			expect(() => client.track(event as never)).not.toThrow();
		}
		await expect(client.flush()).resolves.toBeUndefined();
		await expect(client.shutdown()).resolves.toBeUndefined();
		expect(() => client.track({ name: "late", userId: "u" })).not.toThrow();
		expect(problems.filter((p) => p.reason === "invalid_event")).toHaveLength(
			hostile.length,
		);
		expect(problems.at(-1)).toEqual({ reason: "closed", dropped: 1 });
		expect(writes).toEqual([]);
		expect(JSON.stringify(problems)).not.toContain(key);
	});

	it("drops what does not fit in the queue and says so", async () => {
		const { problems, onError } = collect();
		const client = createClient({
			url: await refusedPort(),
			apiKey: apiKey(),
			site: SITE,
			maxQueue: 2,
			batchSize: 100,
			flushIntervalMs: 60_000,
			retries: 0,
			onError,
		});
		for (let i = 0; i < 4; i++) client.track({ name: "a", userId: "u" });
		expect(problems).toEqual([
			{ reason: "queue_full", dropped: 1 },
			{ reason: "queue_full", dropped: 1 },
		]);
		await client.shutdown();
	});
});

describe("process exit", () => {
	it("flushes what is queued when the process runs out of work, and lets it exit", async () => {
		const server = await fake(() => accepted(1));
		const key = apiKey();
		// The host tracks one event and does nothing else, so the process runs
		// out of work at once.
		const result = await host(
			[
				"const client = sdk.createClient({ url: process.env.MM_URL, apiKey: process.env.MM_KEY, site: process.env.MM_SITE, flushIntervalMs: 60000 });",
				'client.track({ name: "exit_test", userId: "u" });',
			],
			{ MM_URL: server.url, MM_KEY: key, MM_SITE: SITE },
		);
		expect(result.code, result.output).toBe(0);
		expect(server.received).toHaveLength(1);
		expect(server.received[0]?.body.events[0]?.name).toBe("exit_test");
		expect(result.output).not.toContain(key);
	});
});

/** Runs a host script in its own Node process. It imports the SDK as `sdk`. */
async function host(
	lines: string[],
	env: Record<string, string>,
	options: { flags?: string[]; killAfterMs?: number } = {},
): Promise<{ code: number | null; output: string }> {
	const dir = mkdtempSync(join(tmpdir(), "mm-node-host-"));
	try {
		const entry = resolve(import.meta.dirname, "index.ts");
		const script = join(dir, "host.mjs");
		writeFileSync(
			script,
			[
				// Node runs the TypeScript source itself. The source imports its
				// modules as `.js`, as the build needs, so those are read as `.ts`.
				'import { registerHooks } from "node:module";',
				"registerHooks({ resolve(specifier, context, next) { try { return next(specifier, context); } catch (error) { if (specifier.startsWith('.') && specifier.endsWith('.js')) return next(specifier.slice(0, -3) + '.ts', context); throw error; } } });",
				`const sdk = await import(${JSON.stringify(entry)});`,
				...lines,
			].join("\n"),
		);
		const child = spawn(process.execPath, [...(options.flags ?? []), script], {
			env: { PATH: process.env.PATH ?? "", ...env },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let output = "";
		child.stdout.on("data", (chunk: Buffer) => {
			output += chunk.toString();
		});
		child.stderr.on("data", (chunk: Buffer) => {
			output += chunk.toString();
		});
		const code = await new Promise<number | null>((done, fail) => {
			const timer = setTimeout(() => {
				child.kill("SIGKILL");
				fail(new Error(`The host did not exit. ${output}`));
			}, options.killAfterMs ?? 10_000);
			child.on("exit", (exitCode) => {
				clearTimeout(timer);
				done(exitCode);
			});
		});
		return { code, output };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const good = (i: number) => ({ name: "signup", userId: `acct_${i}` });

describe("an event the server would refuse (review of #73)", () => {
	// Each of these passed the old check, went out with 19 good events, and
	// the server refused the whole batch with 400.
	const bad: [string, Record<string, unknown>][] = [
		["a key that is a number", { idempotencyKey: 12345 }],
		["a relative url", { url: "/signup" }],
		[
			"a property value of 501 characters",
			{ properties: { k: "v".repeat(501) } },
		],
		[
			"a property key of 65 characters",
			{ properties: { ["k".repeat(65)]: 1 } },
		],
		["a name with a line break", { name: "sign\nup" }],
		["a user id with a control character", { userId: "acct\u0007" }],
		["a user id with a lone surrogate", { userId: "acct\ud800" }],
		["a time past the year 9999", { time: new Date(Date.now() * 1000) }],
		["a time with no offset", { time: "2026-12-09T10:00:00" }],
		["a property key with a NUL", { properties: { "k\u0000": 1 } }],
		[
			"an event over 8192 bytes",
			{
				properties: Object.fromEntries(
					Array.from({ length: 30 }, (_, i) => [`k${i}`, "\u0001".repeat(500)]),
				),
			},
		],
	];
	for (const [what, change] of bad) {
		it(`drops ${what} alone at track, and sends the other 19`, async () => {
			const server = await fake(() => accepted(19));
			const { problems, onError } = collect();
			const client = createClient({
				url: server.url,
				apiKey: apiKey(),
				site: SITE,
				batchSize: 100,
				flushIntervalMs: 60_000,
				onError,
			});
			for (let i = 0; i < 19; i++) client.track(good(i));
			client.track({ ...good(19), ...change } as never);
			await client.flush();
			await client.shutdown();
			const sent = server.received.flatMap((r) => r.body.events);
			expect(sent).toHaveLength(19);
			expect(problems).toEqual([{ reason: "invalid_event", dropped: 1 }]);
		});
	}

	it("keeps a property named __proto__ as a property", async () => {
		const server = await fake(() => accepted(1));
		const client = createClient({
			url: server.url,
			apiKey: apiKey(),
			site: SITE,
		});
		const properties = JSON.parse('{"__proto__":"x","plan":"pro"}');
		client.track({ ...good(0), properties });
		await client.flush();
		await client.shutdown();
		expect(server.received[0]?.raw).toContain('"__proto__":"x"');
	});
});

describe("the size of a request (review of #73)", () => {
	it("never sends a body over 1 MiB, with 100 events to a batch near the cap of one event", async () => {
		const server = await fake(() => accepted(100));
		const { problems, onError } = collect();
		const client = createClient({
			url: server.url,
			apiKey: apiKey(),
			site: SITE,
			batchSize: 100,
			flushIntervalMs: 60_000,
			onError,
		});
		// About 8,000 bytes each: 16 properties of 480 characters.
		const properties = Object.fromEntries(
			Array.from({ length: 16 }, (_, i) => [`p${i}`, "x".repeat(480)]),
		);
		for (let i = 0; i < 250; i++) client.track({ ...good(i), properties });
		// And 100 events that are each about 90 kB of JSON.
		const wide = Object.fromEntries(
			Array.from({ length: 30 }, (_, i) => [`k${i}`, "\u0001".repeat(500)]),
		);
		for (let i = 0; i < 100; i++)
			client.track({ ...good(i), properties: wide });
		await client.flush();
		await client.shutdown();
		for (const r of server.received) {
			expect(r.bytes).toBeLessThanOrEqual(1024 * 1024);
			expect(r.body.events.length).toBeLessThanOrEqual(100);
		}
		expect(server.received.flatMap((r) => r.body.events)).toHaveLength(250);
		expect(problems).toHaveLength(100);
	});
});

describe("the answer of a request (review of #73)", () => {
	it("reports events the server dropped from a 202", async () => {
		const server = await fake(() => ({
			status: 202,
			body: JSON.stringify({ accepted: 1, duplicates: 1, dropped: 3 }),
		}));
		const { problems, onError } = collect();
		const client = createClient({
			url: server.url,
			apiKey: apiKey(),
			site: SITE,
			onError,
		});
		for (let i = 0; i < 5; i++) client.track(good(i));
		await client.flush();
		await client.shutdown();
		expect(server.received).toHaveLength(1);
		expect(problems).toEqual([{ reason: "dropped", dropped: 3 }]);
	});

	it("reports what the tracking plan and the caps refused or removed, by the server's reason (#196)", async () => {
		const server = await fake(() => ({
			status: 202,
			body: JSON.stringify({
				accepted: 2,
				duplicates: 0,
				dropped: 1,
				refused: { undeclared_event: 2, event_name_cap: 1, internal: 1 },
				properties_removed: {
					undeclared_property: 1,
					property_type: 0,
					property_key_cap: 3,
					property_key_reserved: 2,
				},
			}),
		}));
		const { problems, onError } = collect();
		const client = createClient({
			url: server.url,
			apiKey: apiKey(),
			site: SITE,
			onError,
		});
		for (let i = 0; i < 6; i++) client.track(good(i));
		await client.flush();
		await client.shutdown();
		expect(problems).toEqual([
			{ reason: "dropped", dropped: 1 },
			{ reason: "refused", dropped: 2, cause: "undeclared_event" },
			{ reason: "refused", dropped: 1, cause: "event_name_cap" },
			{ reason: "refused", dropped: 1, cause: "internal" },
			{
				reason: "properties_removed",
				dropped: 0,
				events: 1,
				cause: "undeclared_property",
			},
			{
				reason: "properties_removed",
				dropped: 0,
				events: 3,
				cause: "property_key_cap",
			},
			{
				reason: "properties_removed",
				dropped: 0,
				events: 2,
				cause: "property_key_reserved",
			},
		]);
	});

	it("reports no count it does not know, and never throws for an answer or a callback that fails (#196)", async () => {
		const odd = await fake(() => ({
			status: 202,
			body: JSON.stringify({
				accepted: 1,
				duplicates: 0,
				dropped: 0,
				refused: {
					invented_reason: 4,
					undeclared_event: "2",
					event_name_cap: -1,
				},
				properties_removed: [3],
			}),
		}));
		let calls = 0;
		const onError = () => {
			calls++;
			throw new Error("the host's callback failed");
		};
		const first = createClient({
			url: odd.url,
			apiKey: apiKey(),
			site: SITE,
			onError,
		});
		first.track(good(0));
		await first.flush();
		await first.shutdown();
		expect(calls).toBe(0);
		const refusing = await fake(() => ({
			status: 202,
			body: JSON.stringify({
				accepted: 0,
				duplicates: 0,
				dropped: 0,
				refused: { undeclared_event: 1, event_name_cap: 0 },
			}),
		}));
		const second = createClient({
			url: refusing.url,
			apiKey: apiKey(),
			site: SITE,
			onError,
		});
		second.track(good(1));
		await expect(second.flush()).resolves.toBeUndefined();
		await second.shutdown();
		expect(calls).toBe(1);
	});

	it("refuses a redirect without a retry and never follows it", async () => {
		const elsewhere = await fake(() => accepted(1));
		const server = await fake(() => ({
			status: 307,
			headers: { location: `${elsewhere.url}/v1/events` },
		}));
		const { problems, onError } = collect();
		const client = createClient({
			url: server.url,
			apiKey: apiKey(),
			site: SITE,
			retries: 3,
			retryDelayMs: 5,
			onError,
		});
		client.track(good(0));
		await client.flush();
		await client.shutdown();
		expect(server.received).toHaveLength(1);
		expect(elsewhere.received).toHaveLength(0);
		expect(problems).toEqual([{ reason: "refused", dropped: 1, status: 307 }]);
	});
});

describe("the host's process (review of #73)", () => {
	it("survives an onError that returns a rejected promise", async () => {
		const result = await host(
			[
				"const client = sdk.createClient({ url: 'http://127.0.0.1:9', apiKey: 'x', site: 'mm_x', onError: async () => { throw new Error('the host handler failed'); } });",
				"client.track({ name: '', userId: 'u' });",
				"await client.shutdown();",
				"await new Promise((done) => setTimeout(done, 50));",
				"console.log('still here');",
			],
			{},
		);
		expect(result.code, result.output).toBe(0);
		expect(result.output).toContain("still here");
	});

	it("times out on exit when the server never answers, and reports every event", async () => {
		const server = await fake(() => "hang");
		const result = await host(
			[
				"let dropped = 0;",
				"process.on('exit', () => process.stdout.write('dropped=' + dropped));",
				"const client = sdk.createClient({ url: process.env.MM_URL, apiKey: 'x', site: 'mm_x', flushIntervalMs: 60000, onError: (p) => { if (p.reason === 'timeout') dropped += p.dropped; } });",
				"for (let i = 0; i < 100; i++) client.track({ name: 'n', userId: 'u' + i });",
			],
			{ MM_URL: server.url },
			{ killAfterMs: 15_000 },
		);
		expect(result.code, result.output).toBe(0);
		// The shared shutdown deadline is checked on a controlled clock below.
		expect(result.output).toContain("dropped=100");
	}, 20_000);

	// shutdown and beforeExit both call close(). Start a real request first
	// so its own deadline cannot stand in for the shorter close deadline.
	it.each([
		{ options: {}, deadline: 2_000 },
		{ options: { closeTimeoutMs: 300 }, deadline: 300 },
	])(
		"aborts an in-flight batch at the $deadline ms close deadline",
		async ({ options, deadline }) => {
			let received!: () => void;
			const arrived = new Promise<void>((done) => {
				received = done;
			});
			const server = await fake(() => {
				received();
				return "hang";
			});
			const { problems, onError } = collect();
			vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
			try {
				// Node's native AbortSignal.timeout is outside the fake clock.
				vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
					const timeout = new AbortController();
					setTimeout(() => timeout.abort(), ms);
					return timeout.signal;
				});
				const client = createClient({
					url: server.url,
					apiKey: apiKey(),
					site: SITE,
					flushIntervalMs: 60_000,
					timeoutMs: 5_000,
					...options,
					onError,
				});
				for (let i = 0; i < 100; i++) client.track(good(i));
				await arrived;
				const abort = vi.spyOn(AbortController.prototype, "abort");
				const closing = client.shutdown();
				await vi.advanceTimersByTimeAsync(deadline - 1);
				expect(abort).not.toHaveBeenCalled();
				expect(problems).toEqual([]);
				await vi.advanceTimersByTimeAsync(1);
				expect(abort).toHaveBeenCalled();
				await closing;
				expect(problems.every((p) => p.reason === "timeout")).toBe(true);
				expect(problems.reduce((sum, p) => sum + p.dropped, 0)).toBe(100);
				expect(server.received).toHaveLength(1);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it("adds one exit listener for any number of clients, warns about none, and lets a client go", async () => {
		const result = await host(
			[
				"const warnings = [];",
				"process.on('warning', (w) => warnings.push(w.name));",
				"const before = process.listenerCount('beforeExit');",
				"let handler = () => {};",
				"const watch = new WeakRef(handler);",
				"for (let i = 0; i < 20; i++) sdk.createClient({ url: 'http://127.0.0.1:9', apiKey: 'x', site: 'mm_x', onError: handler });",
				"handler = null;",
				"await new Promise((done) => setTimeout(done, 20));",
				"globalThis.gc();",
				"await new Promise((done) => setTimeout(done, 20));",
				"globalThis.gc();",
				"console.log(JSON.stringify({ added: process.listenerCount('beforeExit') - before, warnings, kept: watch.deref() !== undefined }));",
			],
			{},
			{ flags: ["--expose-gc"] },
		);
		expect(result.code, result.output).toBe(0);
		const line = result.output.trim().split("\n").at(-1) ?? "";
		const seen = JSON.parse(line) as {
			added: number;
			warnings: string[];
			kept: boolean;
		};
		expect(seen.added).toBeLessThanOrEqual(1);
		expect(seen.warnings).toEqual([]);
		expect(seen.kept).toBe(false);
	});
});

describe("the package", () => {
	it("has no runtime dependencies", () => {
		const manifest = JSON.parse(
			readFileSync(resolve(import.meta.dirname, "../package.json"), "utf8"),
		);
		expect(manifest.dependencies).toBeUndefined();
		expect(manifest.peerDependencies).toBeUndefined();
		expect(manifest.optionalDependencies).toBeUndefined();
	});
});

it("marks just one server event in a batch as an agent (#250)", async () => {
	const server = await fake(() => accepted(2));
	const client = createClient({
		url: server.url,
		apiKey: apiKey(),
		site: SITE,
	});
	client.track({ userId: "acct_1", name: "signup", kind: "agent" });
	client.track({ userId: "acct_1", name: "login" });
	client.track({ userId: "acct_1", name: "invalid", kind: "person" as never });
	await client.shutdown();
	expect(server.received[0]?.body.events.map((e) => e.kind)).toEqual([
		"agent",
		undefined,
	]);
});

it("sends a marker on one server event and refuses an invalid marker locally (#255)", async () => {
	const server = await fake(() => accepted(2));
	const client = createClient({
		url: server.url,
		apiKey: apiKey(),
		site: SITE,
	});
	for (const marker of ["bot-test", "bad value", "a".repeat(65)])
		client.track({ userId: "a", name: "signup", marker });
	client.track({ userId: "a", name: "login" });
	await client.shutdown();
	expect(server.received[0]?.body.events.map((e) => e.marker)).toEqual([
		"bot-test",
		undefined,
	]);
});
