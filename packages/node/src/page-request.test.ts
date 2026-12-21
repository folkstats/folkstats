import { randomBytes } from "node:crypto";
import {
	createServer as createHttpServer,
	type IncomingMessage,
	type Server,
} from "node:http";
import { createServer as createTcpServer, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient } from "./index.js";

/**
 * Page requests a site's server reports (#89), from the Node SDK: the helper
 * reads an incoming request and sends it to `POST /v1/page-requests`. The
 * server is a fake on a loopback port that answers, hangs, answers garbage or
 * refuses. Nothing here leaves 127.0.0.1. Every key and site key is made at
 * run time.
 */

const apiKey = () =>
	[
		"mmk",
		randomBytes(6).toString("hex"),
		randomBytes(32).toString("base64url"),
	].join("_");
const SITE = `mm_${randomBytes(16).toString("hex")}`;

const servers: { close: () => void }[] = [];
afterEach(() => {
	for (const server of servers.splice(0)) server.close();
	vi.restoreAllMocks();
});

interface Received {
	path: string | undefined;
	headers: IncomingMessage["headers"];
	body: Record<string, unknown>;
}

type Reply = { status: number; body?: string } | "hang";

async function fake(
	answer: (n: number) => Reply,
): Promise<{ url: string; received: Received[] }> {
	const received: Received[] = [];
	const sockets = new Set<Socket>();
	const server: Server = createHttpServer((req, res) => {
		const parts: Buffer[] = [];
		req.on("data", (part: Buffer) => parts.push(part));
		req.on("end", () => {
			received.push({
				path: req.url,
				headers: req.headers,
				body: JSON.parse(Buffer.concat(parts).toString()),
			});
			const reply = answer(received.length);
			if (reply === "hang") return;
			res.writeHead(reply.status, { "content-type": "application/json" });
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

async function garbage(): Promise<string> {
	const server = createTcpServer((socket) => {
		socket.on("data", () => socket.end("\u0000this is not http\r\n\r\n"));
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	servers.push({ close: () => server.close() });
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	return `http://127.0.0.1:${port}`;
}

const stored: Reply = {
	status: 202,
	body: JSON.stringify({ outcome: "stored", reason: null }),
};

/** An incoming request as Node's `http` gives one, with only what the helper reads. */
const incoming = (
	remoteAddress: string | undefined,
	headers: Record<string, string> = {},
	extra: { url?: string; method?: string; encrypted?: boolean } = {},
) =>
	({
		socket: { remoteAddress, encrypted: extra.encrypted },
		method: extra.method ?? "GET",
		url: extra.url ?? "/pricing?plan=pro",
		headers: Object.fromEntries(
			Object.entries({ host: "shop.test", ...headers }).map(([k, v]) => [
				k.toLowerCase(),
				v,
			]),
		),
	}) as unknown as IncomingMessage;

describe("client.pageRequest", () => {
	it("sends the page, the referrer, the socket address, the user agent and Global Privacy Control to POST /v1/page-requests with the key", async () => {
		const server = await fake(() => stored);
		const key = apiKey();
		const client = createClient({ url: server.url, apiKey: key, site: SITE });
		const result = await client.pageRequest(
			incoming("203.0.113.5", {
				"user-agent": "Mozilla/5.0 (helper)",
				referer: "https://search.test/?q=x",
				"sec-gpc": "1",
			}),
		);
		expect(result).toEqual({ outcome: "stored" });
		expect(server.received).toHaveLength(1);
		const [sent] = server.received;
		expect(sent?.path).toBe("/v1/page-requests");
		expect(sent?.headers.authorization).toBe(`Bearer ${key}`);
		expect(sent?.body).toEqual({
			site: SITE,
			url: "http://shop.test/pricing?plan=pro",
			referrer: "https://search.test/?q=x",
			address: "203.0.113.5",
			user_agent: "Mozilla/5.0 (helper)",
			gpc: true,
		});
	});

	it("reads a Fetch Request's own address, the address from a header the caller names, and passes consent on", async () => {
		const server = await fake(() => stored);
		const client = createClient({
			url: server.url,
			apiKey: apiKey(),
			site: SITE,
		});
		const request = new Request("https://shop.test/docs#part", {
			headers: {
				"user-agent": "AgentClient/1.0",
				"x-forwarded-for": "198.51.100.1, 203.0.113.9",
			},
		});
		expect(
			await client.pageRequest(request, {
				addressHeader: "x-forwarded-for",
				consent: true,
				marker: "e2e-run",
			}),
		).toEqual({ outcome: "stored" });
		expect(server.received[0]?.body).toEqual({
			site: SITE,
			url: "https://shop.test/docs#part",
			address: "203.0.113.9",
			user_agent: "AgentClient/1.0",
			consent: true,
			// The marker of the page's tag, passed on so a marker rule matches
			// the report as it matches the script's page view (#114).
			marker: "e2e-run",
		});
	});

	it("builds the address from the Host header and the socket, and takes a page address the caller gives", async () => {
		const server = await fake(() => stored);
		const client = createClient({
			url: server.url,
			apiKey: apiKey(),
			site: SITE,
		});
		await client.pageRequest(
			incoming("203.0.113.5", {}, { url: "/a", encrypted: true }),
		);
		await client.pageRequest(incoming("203.0.113.5"), {
			url: "https://shop.test/from-the-caller",
		});
		expect(server.received.map((r) => r.body.url)).toEqual([
			"https://shop.test/a",
			"https://shop.test/from-the-caller",
		]);
	});

	it("sends nothing for a request that is not a page view: a method other than GET, or a prefetch", async () => {
		const server = await fake(() => stored);
		const client = createClient({
			url: server.url,
			apiKey: apiKey(),
			site: SITE,
		});
		const skipped = [
			incoming("203.0.113.5", {}, { method: "POST" }),
			// HEAD is mostly uptime monitors and link checkers, not a person.
			incoming("203.0.113.5", {}, { method: "HEAD" }),
			incoming("203.0.113.5", { purpose: "prefetch" }),
			incoming("203.0.113.5", { "sec-purpose": "prefetch;prerender" }),
			incoming("203.0.113.5", { "next-router-prefetch": "1" }),
		];
		for (const request of skipped) {
			expect(await client.pageRequest(request)).toEqual({
				outcome: "skipped",
			});
		}
		expect(await client.pageRequest(incoming("203.0.113.5"))).toEqual({
			outcome: "stored",
		});
		expect(server.received).toHaveLength(1);
	});

	it("sends nothing and says so when there is no address, or no page address it can read", async () => {
		const server = await fake(() => stored);
		const client = createClient({
			url: server.url,
			apiKey: apiKey(),
			site: SITE,
		});
		expect(await client.pageRequest(incoming(undefined))).toEqual({
			outcome: "no_address",
		});
		expect(await client.pageRequest(new Request("https://shop.test/"))).toEqual(
			{ outcome: "no_address" },
		);
		expect(
			await client.pageRequest(incoming("203.0.113.5", { host: "" })),
		).toEqual({ outcome: "no_url" });
		expect(server.received).toEqual([]);
	});

	it("gives every outcome the server answers, with a drop reason only when it is a plain word", async () => {
		const answers = [
			{ outcome: "duplicate", reason: "duplicate_page_view" },
			{ outcome: "bot", reason: null },
			{ outcome: "internal", reason: null },
			{ outcome: "dropped", reason: "excluded_path" },
			{ outcome: "dropped", reason: "<b>owned</b>" },
		];
		const server = await fake((n) => ({
			status: 202,
			body: JSON.stringify(answers[n - 1]),
		}));
		const client = createClient({
			url: server.url,
			apiKey: apiKey(),
			site: SITE,
		});
		const results = [];
		for (let i = 0; i < answers.length; i++) {
			results.push(await client.pageRequest(incoming("203.0.113.5")));
		}
		expect(results).toEqual([
			{ outcome: "duplicate", reason: "duplicate_page_view" },
			{ outcome: "bot" },
			{ outcome: "internal" },
			{ outcome: "dropped", reason: "excluded_path" },
			{ outcome: "dropped" },
		]);
	});

	it("gives a page request the server's full buffer refused as dropped with buffer_full, from one request and no retry (#320)", async () => {
		const server = await fake(() => ({
			status: 202,
			body: JSON.stringify({ outcome: "dropped", reason: "buffer_full" }),
		}));
		const client = createClient({
			url: server.url,
			apiKey: apiKey(),
			site: SITE,
			retryDelayMs: 0,
		});
		expect(await client.pageRequest(incoming("203.0.113.5"))).toEqual({
			outcome: "dropped",
			reason: "buffer_full",
		});
		expect(server.received).toHaveLength(1);
	});

	it("never rejects, and reports a server that hangs, refuses, fails or answers garbage", async () => {
		const hang = await fake(() => "hang");
		expect(
			await createClient({
				url: hang.url,
				apiKey: apiKey(),
				site: SITE,
				timeoutMs: 100,
			}).pageRequest(incoming("203.0.113.5")),
		).toEqual({ outcome: "timeout" });
		const refusing = await fake(() => ({ status: 403, body: "{}" }));
		expect(
			await createClient({
				url: refusing.url,
				apiKey: apiKey(),
				site: SITE,
			}).pageRequest(incoming("203.0.113.5")),
		).toEqual({ outcome: "refused", status: 403 });
		const failing = await fake(() => ({ status: 503 }));
		expect(
			await createClient({
				url: failing.url,
				apiKey: apiKey(),
				site: SITE,
			}).pageRequest(incoming("203.0.113.5")),
		).toEqual({ outcome: "server_error", status: 503 });
		const odd = await fake(() => ({
			status: 202,
			body: '{"outcome":"<b>owned</b>"}',
		}));
		expect(
			await createClient({
				url: odd.url,
				apiKey: apiKey(),
				site: SITE,
			}).pageRequest(incoming("203.0.113.5")),
		).toEqual({ outcome: "bad_answer" });
		expect(
			await createClient({
				url: await garbage(),
				apiKey: apiKey(),
				site: SITE,
			}).pageRequest(incoming("203.0.113.5")),
		).toEqual({ outcome: "network" });
		// A request object that throws when it is read.
		const hostile = new Proxy(
			{},
			{
				get() {
					throw new Error("boom");
				},
			},
		) as unknown as IncomingMessage;
		expect(
			await createClient({
				url: odd.url,
				apiKey: apiKey(),
				site: SITE,
			}).pageRequest(hostile),
		).toEqual({ outcome: "no_address" });
	});

	it("gives invalid_options from a client whose options are not usable, and prints nothing", async () => {
		const out = vi.spyOn(process.stdout, "write");
		const err = vi.spyOn(process.stderr, "write");
		const client = createClient({ url: "ftp://x", apiKey: "", site: "" });
		expect(await client.pageRequest(incoming("203.0.113.5"))).toEqual({
			outcome: "invalid_options",
		});
		expect(out).not.toHaveBeenCalled();
		expect(err).not.toHaveBeenCalled();
	});
});
