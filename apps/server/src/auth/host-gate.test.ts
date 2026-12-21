import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { upstreamPath } from "../forward.js";
import {
	captureLogger,
	closeServer,
	fakeOwnerStore,
	get,
	listen,
	ownerSession,
	serveApp,
	testOptions,
} from "../test-helpers.js";

/**
 * The Host check through the real listener (#164). A name that DNS rebinding
 * could point at this machine is refused on /v1, on a form post and on a
 * dashboard path, before anything else runs. Loopback names and the public
 * address pass. Ingest, the tracker and the health probe take any Host.
 */

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

const PUBLIC = "https://metrics.example.org";

async function boot() {
	const seen: string[] = [];
	const up = await listen((req, res) => {
		seen.push(req.url ?? "");
		res.writeHead(200, { "content-type": "text/html" });
		res.end("<html>page</html>");
	});
	cleanups.push(() => closeServer(up.server));
	const owners = fakeOwnerStore();
	const session = await ownerSession(owners);
	const { logger, lines } = captureLogger();
	const served = await serveApp(
		createApp(
			testOptions({
				dashboardOrigin: `http://127.0.0.1:${up.port}`,
				owners,
				logger,
				publicUrl: PUBLIC,
				bootstrapToken: randomBytes(24).toString("base64url"),
			}),
		),
		logger,
	);
	cleanups.push(served.close);
	return { port: served.port, seen, session, lines, owners };
}

const rebound = (port: number) => `evil.example:${port}`;

describe("a request that names a host this server is not", () => {
	it("is refused on /v1 with 403 forbidden, also with a live session", async () => {
		const s = await boot();
		for (const path of ["/v1/sites", "/v1/claim", "/v1/auth/session"]) {
			const res = await get(s.port, path, {
				headers: { host: rebound(s.port), ...s.session.headers },
			});
			expect(res.status, path).toBe(403);
			expect(JSON.parse(res.body.toString()).error.code).toBe("forbidden");
		}
		const routes = s.lines
			.map((line) => JSON.parse(line))
			.filter((e) => e.event === "request")
			.map((e) => e.route);
		expect(new Set(routes)).toEqual(new Set(["(host)"]));
	});

	it("is refused on a form post, though its Origin matches its Host", async () => {
		const s = await boot();
		const origin = `http://${rebound(s.port)}`;
		const res = await get(s.port, "/v1/auth/sign-in", {
			method: "POST",
			headers: {
				host: rebound(s.port),
				origin,
				"content-type": "application/x-www-form-urlencoded",
			},
			body: new URLSearchParams({
				email: "a@example.test",
				password: "x".repeat(16),
			}).toString(),
		});
		expect(res.status).toBe(403);
		expect(res.headers["set-cookie"]).toBeUndefined();
	});

	it("is refused on a dashboard path, and the dashboard never sees it", async () => {
		const s = await boot();
		for (const path of ["/", "/sign-in", "/_next/static/a.js", "/up.txt"]) {
			const res = await get(s.port, path, {
				headers: { host: rebound(s.port), cookie: s.session.cookie },
			});
			expect(res.status, path).toBe(403);
		}
		expect(s.seen).toEqual([]);
	});
});

describe("a request that names this server", () => {
	it("passes by a loopback name or the public address", async () => {
		const s = await boot();
		for (const host of [
			`127.0.0.1:${s.port}`,
			`localhost:${s.port}`,
			"metrics.example.org",
			"metrics.example.org:443",
		]) {
			const res = await get(s.port, "/v1/sites", {
				headers: { host, ...s.session.headers },
			});
			expect(res.status, host).toBe(200);
			const page = await get(s.port, "/", {
				headers: { host, cookie: s.session.cookie },
			});
			expect(page.status, host).toBe(200);
		}
	});

	it("leaves ingest, the tracker and the health probe open to any host", async () => {
		const s = await boot();
		const headers = { host: rebound(s.port) };
		const event = await get(s.port, "/api/event", {
			method: "POST",
			headers: { ...headers, "content-type": "text/plain" },
			body: "{}",
		});
		expect(event.status).toBe(202);
		const preflight = await get(s.port, "/api/event", {
			method: "OPTIONS",
			headers,
		});
		expect(preflight.status).toBe(204);
		expect((await get(s.port, "/script.js", { headers })).status).toBe(200);
		expect((await get(s.port, "/health", { headers })).status).toBe(200);
	});
});

describe("a target with a dot segment (#164)", () => {
	it("is refused before anything else, so an exempt prefix cannot lead into /v1 or the dashboard", async () => {
		const s = await boot();
		const host = rebound(s.port);
		const cases: [string, string, Record<string, string>, string?][] = [
			["GET", "/health/../v1/sites", s.session.headers],
			[
				"POST",
				"/api/event/../../v1/claim",
				{ "content-type": "application/json" },
				"{}",
			],
			[
				"POST",
				"/script.js/../v1/auth/sign-in",
				{
					"content-type": "application/x-www-form-urlencoded",
					origin: `http://${host}`,
				},
				"email=a%40example.test&password=xxxxxxxxxxxxxxxx",
			],
			["GET", "/health/../", { cookie: s.session.cookie }],
			["GET", "/health/%2e%2e/v1/sites", s.session.headers],
			["GET", "/health/%2E%2e/", { cookie: s.session.cookie }],
			["GET", "/api/event/./../../v1/sites", s.session.headers],
		];
		for (const [method, path, headers, body] of cases) {
			const res = await get(s.port, path, {
				method,
				headers: { host, ...headers },
				...(body === undefined ? {} : { body }),
			});
			expect(res.status, `${method} ${path}`).toBe(400);
			expect(JSON.parse(res.body.toString()).error.code).toBe("bad_request");
			expect(res.headers["set-cookie"], path).toBeUndefined();
		}
		expect(s.seen).toEqual([]);
		expect(s.owners.owner?.email).not.toBe("a@example.test");
	});

	it("leaves the real ingest, tracker and health paths open to any host", async () => {
		const s = await boot();
		const headers = { host: rebound(s.port) };
		expect(
			(
				await get(s.port, "/api/event", {
					method: "POST",
					headers: { ...headers, "content-type": "text/plain" },
					body: "{}",
				})
			).status,
		).toBe(202);
		expect((await get(s.port, "/script.js", { headers })).status).toBe(200);
		expect((await get(s.port, "/health", { headers })).status).toBe(200);
		// A dot inside a segment, or in the query, is not a dot segment.
		expect((await get(s.port, "/health?x=../v1", { headers })).status).toBe(
			200,
		);
	});

	it("is a shape the raw target check knows", () => {
		for (const target of [
			"/health/../v1/sites",
			"/..",
			"/.",
			"/a/./b",
			"/a/%2e%2e/b",
			"/a/%2E/b",
			"/a/.%2e/b",
			"/a/%2e./b?x=1",
		]) {
			expect(upstreamPath(target), target).toBeNull();
		}
		for (const target of [
			"/a.b/c",
			"/.well-known/x",
			"/a/...",
			"/a/..b",
			"/x?y=../z",
			"/_next/static/chunks/a.js",
		]) {
			expect(upstreamPath(target), target).toBe(target);
		}
	});
});
