import { randomBytes } from "node:crypto";
import {
	createServer as createHttpServer,
	request as httpRequest,
	type IncomingMessage,
	type Server,
} from "node:http";
import { createServer as createTcpServer, type Socket } from "node:net";
import { identifyProof as coreProof } from "@folkstats/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient, identifyProof } from "./index.js";

/**
 * Proven identify in the Node SDK (#83): the proof a site's backend puts in a
 * signed-in page, and the request helper that links the session of an
 * incoming request. The server is a fake on a loopback port that answers,
 * hangs, answers garbage or refuses. Nothing here leaves 127.0.0.1. Every key,
 * secret and site key is made at run time.
 */

const apiKey = () =>
	[
		"mmk",
		randomBytes(6).toString("hex"),
		randomBytes(32).toString("base64url"),
	].join("_");
const newSecret = () => `mmis_${randomBytes(32).toString("base64url")}`;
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

const linked: Reply = {
	status: 200,
	body: JSON.stringify({ outcome: "linked" }),
};

/** An incoming request as Node's `http` gives one, with only what the helper reads. */
const incoming = (
	remoteAddress: string | undefined,
	headers: Record<string, string> = {},
) =>
	({
		socket: { remoteAddress },
		headers: Object.fromEntries(
			Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
		),
	}) as unknown as IncomingMessage;

describe("identifyProof", () => {
	it("makes the proof the server checks, the same as the definition in packages/core", () => {
		const secret = newSecret();
		const at = new Date("2026-12-09T10:00:00.000Z");
		for (const userId of ["acct_1", "ünïcode-ø", "a".repeat(256)]) {
			expect(identifyProof(userId, { secret, siteKey: SITE, now: at })).toBe(
				coreProof(secret, SITE, userId, at),
			);
		}
	});

	it("uses the clock when no time is given", () => {
		const secret = newSecret();
		const proof = identifyProof("acct_1", { secret, siteKey: SITE });
		const seconds = Number(proof?.split(".")[1]);
		expect(Math.abs(seconds - Date.now() / 1000)).toBeLessThan(5);
	});

	it("gives null and throws nothing for a user id the server would refuse, a missing secret or site key, and odd input", () => {
		const secret = newSecret();
		for (const userId of ["", "a".repeat(257), "a\u0000", "a\n", 7, null]) {
			expect(
				identifyProof(userId as string, { secret, siteKey: SITE }),
				String(userId),
			).toBeNull();
		}
		expect(identifyProof("acct_1", { secret: "", siteKey: SITE })).toBeNull();
		expect(identifyProof("acct_1", { secret, siteKey: "" })).toBeNull();
		expect(identifyProof("acct_1", undefined as never)).toBeNull();
		const hostile = {
			get secret(): string {
				throw new Error("getter");
			},
			siteKey: SITE,
		};
		expect(identifyProof("acct_1", hostile)).toBeNull();
		expect(
			identifyProof("acct_1", {
				secret,
				siteKey: SITE,
				now: new Date(Number.NaN),
			}),
		).toBeNull();
	});
});

describe("client.identify", () => {
	it("sends the site, the user id, the request's socket address and user agent to POST /v1/identify with the key, and gives the server's outcome", async () => {
		const server = await fake(() => linked);
		const key = apiKey();
		const client = createClient({ url: server.url, apiKey: key, site: SITE });
		const result = await client.identify(
			incoming("::ffff:198.51.100.7", { "User-Agent": "Browser/1" }),
			"acct_1",
		);
		expect(result).toEqual({ outcome: "linked" });
		expect(server.received).toHaveLength(1);
		const sent = server.received[0] as Received;
		expect(sent.path).toBe("/v1/identify");
		expect(sent.headers.authorization).toBe(`Bearer ${key}`);
		expect(sent.body).toEqual({
			site: SITE,
			user_id: "acct_1",
			address: "::ffff:198.51.100.7",
			user_agent: "Browser/1",
		});
	});

	it("links the session of a real incoming request to a site's backend that has signed the person in", async () => {
		const metrics = await fake(() => linked);
		const client = createClient({
			url: metrics.url,
			apiKey: apiKey(),
			site: SITE,
		});
		const results: unknown[] = [];
		// The site's backend: it has a signed-in user for this request.
		const backend = createHttpServer(async (req, res) => {
			results.push(await client.identify(req, "acct_signed_in"));
			res.end("ok");
		});
		await new Promise<void>((done) => backend.listen(0, "127.0.0.1", done));
		servers.push({ close: () => backend.close() });
		const address = backend.address();
		const port = typeof address === "object" && address ? address.port : 0;
		await new Promise<void>((done, fail) => {
			const req = httpRequest(
				{
					host: "127.0.0.1",
					port,
					path: "/account",
					headers: { "user-agent": "RealBrowser/2", cookie: "session=yes" },
				},
				(res) => {
					res.resume();
					res.on("end", done);
				},
			);
			req.on("error", fail);
			req.end();
		});
		expect(results).toEqual([{ outcome: "linked" }]);
		expect(metrics.received[0]?.body).toEqual({
			site: SITE,
			user_id: "acct_signed_in",
			address: "127.0.0.1",
			user_agent: "RealBrowser/2",
		});
		// Nothing but the four fields leaves, so no cookie of the request does.
		expect(JSON.stringify(metrics.received[0])).not.toContain("session=yes");
	});

	it("reads the address from a header the caller names, the last entry, and from a Fetch Request", async () => {
		const server = await fake(() => linked);
		const client = createClient({
			url: server.url,
			apiKey: apiKey(),
			site: SITE,
		});
		await client.identify(
			incoming("10.0.0.1", {
				"x-forwarded-for": "203.0.113.1, 198.51.100.8",
				"user-agent": "B/1",
			}),
			"acct_1",
			{ addressHeader: "X-Forwarded-For" },
		);
		await client.identify(
			new Request("https://shop.example/account", {
				headers: {
					"x-real-ip": "[2001:db8::9]:443",
					"user-agent": "C/1",
				},
			}),
			"acct_2",
			{ addressHeader: "x-real-ip" },
		);
		await client.identify(
			new Request("https://shop.example/account", {
				headers: { "x-real-ip": "198.51.100.9:8080" },
			}),
			"acct_3",
			{ addressHeader: "x-real-ip" },
		);
		expect(
			server.received.map((r) => [r.body.address, r.body.user_agent]),
		).toEqual([
			["198.51.100.8", "B/1"],
			["2001:db8::9", "C/1"],
			["198.51.100.9", ""],
		]);
	});

	it("reads the entry your proxies name from the right, behind two proxies, and refuses a count the header does not hold (review of #83)", async () => {
		const server = await fake(() => linked);
		const client = createClient({
			url: server.url,
			apiKey: apiKey(),
			site: SITE,
		});
		// The browser, then the first proxy, as the second proxy saw them. A
		// browser can put anything before them.
		const headers = {
			"x-forwarded-for": "203.0.113.66, 198.51.100.8, 10.0.0.2",
			"user-agent": "B/1",
		};
		const request = () =>
			new Request("https://shop.example/account", { headers });
		await client.identify(request(), "acct_1", {
			addressHeader: "x-forwarded-for",
			proxies: 2,
		});
		expect(server.received.map((r) => r.body.address)).toEqual([
			"198.51.100.8",
		]);
		for (const proxies of [4, 0, -1, 1.5]) {
			expect(
				await client.identify(request(), "acct_1", {
					addressHeader: "x-forwarded-for",
					proxies,
				}),
				String(proxies),
			).toEqual({ outcome: "no_address" });
		}
		expect(server.received).toHaveLength(1);
	});

	it("sends nothing and says so when there is no address to send, or the user id would be refused", async () => {
		const server = await fake(() => linked);
		const client = createClient({
			url: server.url,
			apiKey: apiKey(),
			site: SITE,
		});
		expect(
			await client.identify(new Request("https://shop.example/"), "acct_1"),
		).toEqual({ outcome: "no_address" });
		expect(await client.identify(incoming(undefined), "acct_1")).toEqual({
			outcome: "no_address",
		});
		expect(
			await client.identify(
				incoming("10.0.0.1", { "x-forwarded-for": "not an address" }),
				"acct_1",
				{
					addressHeader: "x-forwarded-for",
				},
			),
		).toEqual({ outcome: "no_address" });
		expect(await client.identify(incoming("10.0.0.1"), "")).toEqual({
			outcome: "invalid_user_id",
		});
		expect(await client.identify(null as never, "acct_1")).toEqual({
			outcome: "no_address",
		});
		expect(server.received).toEqual([]);
	});

	it("sends the traits it is given and gives the counts the server answered (#178)", async () => {
		const server = await fake(() => ({
			status: 200,
			body: JSON.stringify({
				outcome: "linked",
				traits: {
					stored: 2,
					dropped: { trait_not_allowed: 1, trait_email: 0 },
				},
			}),
		}));
		const client = createClient({
			url: server.url,
			apiKey: apiKey(),
			site: SITE,
		});
		const traits = { plan: "pro", seats: 3, stray: true };
		const result = await client.identify(incoming("10.0.0.1"), "acct_1", {
			traits,
		});
		expect(result).toEqual({
			outcome: "linked",
			traits: { stored: 2, notAllowed: 1, email: 0 },
		});
		expect(server.received[0]?.body.traits).toEqual(traits);
	});

	it("sends the identify without traits the server would refuse, and says they were left out (#178)", async () => {
		const server = await fake(() => linked);
		const client = createClient({
			url: server.url,
			apiKey: apiKey(),
			site: SITE,
		});
		const refused = [
			{ nested: { a: 1 } },
			{ long: "x".repeat(201) },
			{ nul: "a\u0000b" },
			{ nan: Number.NaN },
			Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${i}`, i])),
			["a"],
			"plan=pro",
		];
		for (const traits of refused) {
			const result = await client.identify(incoming("10.0.0.1"), "acct_1", {
				traits: traits as unknown as Record<string, string>,
			});
			expect(result).toEqual({ outcome: "linked", traitsLeftOut: true });
		}
		expect(server.received).toHaveLength(refused.length);
		for (const sent of server.received) {
			expect(sent.body).not.toHaveProperty("traits");
		}
	});

	it("gives every outcome word the server answers", async () => {
		const words = [
			"linked",
			"already_linked",
			"shared",
			"no_session",
			"session_ended",
			"session_not_stored",
			"shared_visitor",
			"invalid_user_id",
		];
		let i = 0;
		const server = await fake(() => ({
			status: 200,
			body: JSON.stringify({ outcome: words[i++] }),
		}));
		const client = createClient({
			url: server.url,
			apiKey: apiKey(),
			site: SITE,
		});
		for (const word of words) {
			expect(await client.identify(incoming("10.0.0.1"), "acct_1")).toEqual({
				outcome: word,
			});
		}
	});

	it("never rejects, and reports a server that hangs, refuses, fails or answers garbage", async () => {
		const hang = await fake(() => "hang");
		const slow = createClient({
			url: hang.url,
			apiKey: apiKey(),
			site: SITE,
			timeoutMs: 100,
		});
		expect(await slow.identify(incoming("10.0.0.1"), "acct_1")).toEqual({
			outcome: "timeout",
		});
		const refusing = await fake(() => ({ status: 403, body: "{}" }));
		expect(
			await createClient({
				url: refusing.url,
				apiKey: apiKey(),
				site: SITE,
			}).identify(incoming("10.0.0.1"), "acct_1"),
		).toEqual({ outcome: "refused", status: 403 });
		const failing = await fake(() => ({ status: 503 }));
		expect(
			await createClient({
				url: failing.url,
				apiKey: apiKey(),
				site: SITE,
			}).identify(incoming("10.0.0.1"), "acct_1"),
		).toEqual({ outcome: "server_error", status: 503 });
		const odd = await fake(() => ({
			status: 200,
			body: '{"outcome":"<b>owned</b>"}',
		}));
		expect(
			await createClient({
				url: odd.url,
				apiKey: apiKey(),
				site: SITE,
			}).identify(incoming("10.0.0.1"), "acct_1"),
		).toEqual({ outcome: "bad_answer" });
		const notJson = await fake(() => ({ status: 200, body: "not json" }));
		expect(
			await createClient({
				url: notJson.url,
				apiKey: apiKey(),
				site: SITE,
			}).identify(incoming("10.0.0.1"), "acct_1"),
		).toEqual({ outcome: "bad_answer" });
		expect(
			await createClient({
				url: await garbage(),
				apiKey: apiKey(),
				site: SITE,
			}).identify(incoming("10.0.0.1"), "acct_1"),
		).toEqual({ outcome: "network" });
	});

	it("gives invalid_options from a client whose options are not usable, and prints nothing", async () => {
		const out = vi.spyOn(process.stdout, "write");
		const err = vi.spyOn(process.stderr, "write");
		const log = vi.spyOn(console, "log");
		const client = createClient({
			url: "ftp://x",
			apiKey: apiKey(),
			site: SITE,
		});
		expect(await client.identify(incoming("10.0.0.1"), "acct_1")).toEqual({
			outcome: "invalid_options",
		});
		identifyProof("acct_1", { secret: newSecret(), siteKey: SITE });
		expect(out).not.toHaveBeenCalled();
		expect(err).not.toHaveBeenCalled();
		expect(log).not.toHaveBeenCalled();
	});
});

it("only sends the explicit agent kind on a backend identify (#250)", async () => {
	const server = await fake(() => linked);
	const client = createClient({
		url: server.url,
		apiKey: apiKey(),
		site: SITE,
	});
	const request = incoming("198.51.100.55");
	await client.identify(request, "acct_1", { kind: "agent" });
	expect(server.received[0]?.body.kind).toBe("agent");
	expect(
		await client.identify(request, "acct_1", { kind: "bot" as never }),
	).toEqual({ outcome: "invalid_options" });
	expect(server.received).toHaveLength(1);
	await client.shutdown();
});
