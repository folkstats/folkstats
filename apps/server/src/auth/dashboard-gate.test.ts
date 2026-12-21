import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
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
import { hashToken } from "./tokens.js";

/**
 * The forwarder's gate (#47). A dashboard path is passed on only with a live
 * session of the owner. The sign-in page and the files it needs are the
 * exceptions. Everything else is a 303 to the sign-in page, and the
 * dashboard never sees the request.
 */

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function boot() {
	const seen: { method: string; url: string; cookie?: string }[] = [];
	const up = await listen((req, res) => {
		seen.push({
			method: req.method ?? "",
			url: req.url ?? "",
			...(req.headers.cookie === undefined
				? {}
				: { cookie: req.headers.cookie }),
		});
		res.writeHead(200, { "content-type": "text/html" });
		res.end("<html>page</html>");
	});
	cleanups.push(() => closeServer(up.server));
	const owners = fakeOwnerStore();
	const { logger, lines } = captureLogger();
	const served = await serveApp(
		createApp(
			testOptions({
				dashboardOrigin: `http://127.0.0.1:${up.port}`,
				owners,
				logger,
			}),
		),
		logger,
	);
	cleanups.push(served.close);
	return { port: served.port, seen, owners, lines };
}

describe("the dashboard behind the owner's session", () => {
	it("sends a request with no session to the sign-in page, and the dashboard never sees it", async () => {
		const app = await boot();
		for (const [method, path] of [
			["GET", "/"],
			["GET", "/s/demo"],
			["GET", "/s/demo?range=7d"],
			["HEAD", "/"],
			["POST", "/s/demo"],
			["GET", "/kit/hostile"],
			["GET", "/_next/data/x.json"],
			["GET", "/sign-in/"],
		] as const) {
			const res = await get(app.port, path, { method });
			expect(res.status, `${method} ${path}`).toBe(303);
			expect(res.headers.location, path).toBe("/sign-in");
			expect(res.headers["cache-control"], path).toBe("no-store");
		}
		// A dot segment is refused before the gate, since #164.
		const dotted = await get(app.port, "/_next/static/../../s/demo");
		expect(dotted.status).toBe(400);
		expect(app.seen).toEqual([]);
		const routes = app.lines
			.map((line) => JSON.parse(line))
			.filter((entry) => entry.event === "request")
			.map((entry) => entry.route);
		expect(new Set(routes)).toEqual(new Set(["(sign-in)", "(refused)"]));
	});

	it("passes the sign-in page and the files it needs on without a session", async () => {
		const app = await boot();
		for (const path of [
			"/sign-in",
			"/sign-in?error=claim",
			"/_next/static/chunks/app.js",
			"/up.txt",
			"/favicon.ico",
		]) {
			const res = await get(app.port, path);
			expect(res.status, path).toBe(200);
		}
		expect(app.seen.map((entry) => entry.url)).toEqual([
			"/sign-in",
			"/sign-in?error=claim",
			"/_next/static/chunks/app.js",
			"/up.txt",
			"/favicon.ico",
		]);
	});

	it("passes every page on with a live session, and the cookie goes with it", async () => {
		const app = await boot();
		const session = await ownerSession(app.owners);
		const res = await get(app.port, "/s/demo", {
			headers: { cookie: session.cookie },
		});
		expect(res.status).toBe(200);
		expect(app.seen).toEqual([
			{ method: "GET", url: "/s/demo", cookie: session.cookie },
		]);
	});

	it("refuses a cookie whose session is gone or never was", async () => {
		const app = await boot();
		const session = await ownerSession(app.owners);
		await app.owners.deleteSession(
			hashToken(session.cookie.slice("mm_session=".length)),
		);
		for (const cookie of [session.cookie, "mm_session=nothing", "other=1"]) {
			const res = await get(app.port, "/", { headers: { cookie } });
			expect(res.status, cookie).toBe(303);
		}
		expect(app.seen).toEqual([]);
	});
});
