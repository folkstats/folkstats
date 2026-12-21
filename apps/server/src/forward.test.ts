import { randomBytes } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { connect } from "node:net";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import {
	closeServer,
	fakeOwnerStore,
	listen,
	ownerSession,
	get as plainGet,
	rawSend as plainRawSend,
	serveApp,
	testOptions,
} from "./test-helpers.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

interface Seen {
	method: string | undefined;
	url: string | undefined;
	headers: IncomingHttpHeaders;
	body: string;
}

/** An upstream that records requests and answers through `respond`. */
async function upstream(
	respond: (
		req: import("node:http").IncomingMessage,
		res: import("node:http").ServerResponse,
		body: string,
	) => void,
) {
	const seen: Seen[] = [];
	const { server, port } = await listen((req, res) => {
		let body = "";
		req.setEncoding("utf8");
		req.on("data", (part: string) => {
			body += part;
		});
		req.on("end", () => {
			seen.push({
				method: req.method,
				url: req.url,
				headers: req.headers,
				body,
			});
			respond(req, res, body);
		});
	});
	cleanups.push(() => closeServer(server));
	return { seen, port };
}

/**
 * Since #47 a dashboard page is passed on only for the signed-in owner. Each
 * front gets a session, and the requests of this file carry its cookie. The
 * gate itself is tested in auth/dashboard-gate.test.ts.
 */
const cookies = new Map<number, string>();
const csrf = new Map<number, string>();

async function front(dashboardPort: number) {
	const owners = fakeOwnerStore();
	const session = await ownerSession(owners);
	const app = createApp(
		testOptions({
			dashboardOrigin: `http://127.0.0.1:${dashboardPort}`,
			owners,
		}),
	);
	const served = await serveApp(app);
	cleanups.push(served.close);
	cookies.set(served.port, session.cookie);
	csrf.set(served.port, session.csrf);
	return served.port;
}

const get: typeof plainGet = (port, path, options = {}) =>
	plainGet(port, path, {
		...options,
		headers: { cookie: cookies.get(port) ?? "", ...options.headers },
	});

/** The raw request with the session's Cookie line added after the request line. */
const rawSend: typeof plainRawSend = (port, text) => {
	const at = text.indexOf("\r\n");
	return plainRawSend(
		port,
		`${text.slice(0, at)}\r\nCookie: ${cookies.get(port) ?? ""}${text.slice(at)}`,
	);
};

const text = (res: import("node:http").ServerResponse, body: string) => {
	res.writeHead(200, { "content-type": "text/plain" });
	res.end(body);
};

describe("forwarder: streaming", () => {
	it("hands a streamed body to the client in pieces as it arrives", async () => {
		// The upstream cannot finish until the client sees the first part.
		// A buffering forwarder would never deliver it to the waiting client.
		let finish: (() => void) | undefined;
		const up = await upstream((_req, res) => {
			res.writeHead(200, { "content-type": "text/html" });
			finish = () => res.end("second");
			res.write("first");
		});
		cleanups.unshift(async () => {
			finish?.();
		});
		const port = await front(up.port);
		const response = await fetch(`http://127.0.0.1:${port}/page`, {
			headers: { cookie: cookies.get(port) ?? "" },
		});
		expect(response.status).toBe(200);
		const reader = response.body?.getReader();
		if (!reader) throw new Error("Missing streamed body");
		let body = "";
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			body += Buffer.from(value).toString();
			if (finish && body.length >= "first".length) {
				expect(body).toBe("first");
				finish();
				finish = undefined;
			}
		}
		expect(finish).toBeUndefined();
		expect(body).toBe("firstsecond");
	});
});

describe("forwarder: compression", () => {
	const page = "<html>".concat("compressible ".repeat(400), "</html>");
	const gzipping = (
		req: import("node:http").IncomingMessage,
		res: import("node:http").ServerResponse,
	) => {
		if (String(req.headers["accept-encoding"] ?? "").includes("gzip")) {
			res.writeHead(200, {
				"content-type": "text/html",
				"content-encoding": "gzip",
				vary: "accept-encoding",
			});
			res.end(gzipSync(page));
		} else {
			res.writeHead(200, { "content-type": "text/html" });
			res.end(page);
		}
	};

	it("returns gzip that decodes when the client asks for gzip", async () => {
		const up = await upstream(gzipping);
		const port = await front(up.port);
		const res = await get(port, "/", {
			headers: { "accept-encoding": "gzip" },
		});
		expect(res.headers["content-encoding"]).toBe("gzip");
		expect(gunzipSync(res.body).toString()).toBe(page);
	});

	it("returns a plain body that reads as is when the client asks for none", async () => {
		const up = await upstream(gzipping);
		const port = await front(up.port);
		const res = await get(port, "/");
		expect(res.headers["content-encoding"]).toBeUndefined();
		expect(res.body.toString()).toBe(page);
	});
});

describe("forwarder: the upstream cannot be steered", () => {
	function rawRequest(port: number, target: string): Promise<string> {
		return new Promise((resolve, reject) => {
			const socket = connect(port, "127.0.0.1");
			let data = "";
			socket.setEncoding("utf8");
			socket.on("data", (part: string) => {
				data += part;
			});
			socket.on("error", reject);
			socket.on("close", () => resolve(data));
			socket.write(
				`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nCookie: ${cookies.get(port) ?? ""}\r\nConnection: close\r\n\r\n`,
			);
		});
	}

	it("refuses targets that could name another host and calls nobody", async () => {
		const up = await upstream((_req, res) => text(res, "dashboard"));
		const decoy = await upstream((_req, res) => text(res, "decoy"));
		const port = await front(up.port);
		const targets = [
			`//127.0.0.1:${decoy.port}/x`,
			`/\\127.0.0.1:${decoy.port}/x`,
			`/\\\\127.0.0.1:${decoy.port}/x`,
			`http://127.0.0.1:${decoy.port}/x`,
			`//other.invalid/x`,
		];
		for (const target of targets) {
			const reply = await rawRequest(port, target);
			expect(reply.split("\r\n")[0]).toMatch(/ 400 /);
		}
		expect(up.seen).toEqual([]);
		expect(decoy.seen).toEqual([]);
	});

	it("passes an ordinary path and query to the dashboard unchanged", async () => {
		const up = await upstream((_req, res) => text(res, "dashboard"));
		const port = await front(up.port);
		const res = await get(port, "/sites/a%2Fb?range=7d&x=%5C");
		expect(res.status).toBe(200);
		expect(up.seen.map((s) => s.url)).toEqual(["/sites/a%2Fb?range=7d&x=%5C"]);
	});
});

describe("forwarder: headers", () => {
	it("strips hop-by-hop headers and adds no header that carries the client's address", async () => {
		const up = await upstream((_req, res, _body) => {
			res.setHeader("content-type", "text/plain");
			res.setHeader("keep-alive", "timeout=77");
			res.setHeader("proxy-authenticate", "Basic");
			res.setHeader("connection", "x-up-hop");
			res.setHeader("x-up-hop", "1");
			res.setHeader("x-kept", "yes");
			res.setHeader("set-cookie", ["a=1", "b=2"]);
			res.end("ok");
		});
		const port = await front(up.port);
		const res = await get(port, "/h", {
			headers: {
				connection: "keep-alive, x-hop",
				"x-hop": "1",
				"keep-alive": "timeout=9",
				te: "trailers",
				"proxy-authorization": `Basic ${randomBytes(6).toString("base64")}`,
				"x-forwarded-for": "203.0.113.9",
				"x-forwarded-host": "evil.example",
				forwarded: "for=203.0.113.9",
				"x-real-ip": "203.0.113.9",
				"x-custom": "kept",
			},
		});
		const sent = Object.keys(up.seen[0]?.headers ?? {});
		for (const name of [
			"x-hop",
			"keep-alive",
			"te",
			"proxy-authorization",
			"x-forwarded-for",
			"x-forwarded-host",
			"x-forwarded-proto",
			"forwarded",
			"x-real-ip",
			"via",
		]) {
			expect(sent).not.toContain(name);
		}
		expect(up.seen[0]?.headers["x-custom"]).toBe("kept");
		expect(res.headers["x-kept"]).toBe("yes");
		expect(res.headers["x-up-hop"]).toBeUndefined();
		// Node adds its own Keep-Alive header. The upstream one must not cross.
		expect(res.headers["keep-alive"]).not.toBe("timeout=77");
		expect(res.headers["proxy-authenticate"]).toBeUndefined();
		expect(res.headers["set-cookie"]).toEqual(["a=1", "b=2"]);
	});

	it("carries a request body to the dashboard", async () => {
		const up = await upstream((_req, res, body) => text(res, `got ${body}`));
		const port = await front(up.port);
		const payload = randomBytes(6).toString("hex");
		const res = await get(port, "/form", {
			method: "POST",
			headers: { "content-type": "text/plain" },
			body: payload,
		});
		expect(res.body.toString()).toBe(`got ${payload}`);
	});
});

describe("forwarder: the server's own paths", () => {
	it("answers 404 itself and forwards nothing for the reserved prefixes", async () => {
		const up = await upstream((_req, res) => text(res, "dashboard"));
		const port = await front(up.port);
		for (const path of [
			"/v1",
			"/v1/",
			"/v1/nothing?x=1",
			"/api/event/extra",
			"/script.js/extra",
			"/health/deep",
		]) {
			const res = await get(port, path);
			expect(res.status, path).toBe(404);
		}
		for (const method of ["POST", "PUT", "DELETE"]) {
			for (const path of ["/v1/nothing-here", "/health"]) {
				// Signed in, with the CSRF token, so the 404 is the router's answer.
				const res = await get(port, path, {
					method,
					headers: { "x-csrf-token": csrf.get(port) ?? "" },
				});
				expect(res.status, `${method} ${path}`).toBe(404);
			}
		}
		// GET /api/event (#54) is a route, and without a site key it is refused
		// with 400 and not forwarded.
		expect((await get(port, "/api/event")).status).toBe(400);
		// POST /api/event and GET /script.js are routes now. Any other method on
		// them is still not forwarded.
		for (const [method, path] of [
			["PUT", "/api/event"],
			["DELETE", "/api/event"],
			["POST", "/script.js"],
			["PUT", "/script.js"],
		] as const) {
			const res = await get(port, path, { method });
			expect(res.status, `${method} ${path}`).toBe(404);
		}
		expect(up.seen).toEqual([]);
	});

	it("still forwards paths that only share a prefix", async () => {
		const up = await upstream((_req, res) => text(res, "dashboard"));
		const port = await front(up.port);
		for (const path of ["/v10", "/healthz", "/script.json", "/api/events"]) {
			const res = await get(port, path);
			expect(res.status, path).toBe(200);
		}
		expect(up.seen).toHaveLength(4);
	});
});

describe("forwarder: a dashboard that is down", () => {
	it("answers 502 with no detail", async () => {
		const { server, port: closedPort } = await listen(() => {});
		await closeServer(server);
		const port = await front(closedPort);
		const res = await get(port, "/");
		expect(res.status).toBe(502);
		expect(res.headers["content-type"]).toContain("application/json");
		const body = JSON.parse(res.body.toString());
		expect(body.error.code).toBe("bad_gateway");
		expect(body.error.request_id).toBe(res.headers["x-request-id"]);
		expect(Object.keys(body.error).sort()).toEqual([
			"code",
			"message",
			"request_id",
		]);
	});
});

describe("forwarder: the content security policy", () => {
	/** The nonce a policy names, or null. */
	const nonceOf = (policy: string | string[] | undefined) =>
		/'nonce-([A-Za-z0-9+/=]+)'/.exec(String(policy ?? ""))?.[1] ?? null;
	const html = (res: import("node:http").ServerResponse) => {
		res.writeHead(200, { "content-type": "text/html" });
		res.end("<html></html>");
	};

	it("gives the dashboard a policy with a nonce and puts the same policy on the answer", async () => {
		const up = await upstream((_req, res) => html(res));
		const port = await front(up.port);
		const res = await get(port, "/");
		const sent = up.seen[0]?.headers["content-security-policy"];
		const nonce = nonceOf(sent);
		expect(nonce).not.toBeNull();
		expect(String(nonce).length).toBeGreaterThanOrEqual(22);
		expect(res.headers["content-security-policy"]).toBe(sent);
		expect(res.headers["x-content-type-options"]).toBe("nosniff");
		expect(res.headers["referrer-policy"]).toBe("same-origin");
	});

	it("makes a new nonce for every request", async () => {
		const up = await upstream((_req, res) => html(res));
		const port = await front(up.port);
		const nonces = new Set<string | null>();
		for (let i = 0; i < 20; i++) {
			const res = await get(port, "/");
			nonces.add(nonceOf(res.headers["content-security-policy"]));
		}
		expect(nonces.size).toBe(20);
		expect(nonces.has(null)).toBe(false);
	});

	it("never lets a client choose the policy or the nonce", async () => {
		const up = await upstream((_req, res) => html(res));
		const port = await front(up.port);
		const res = await get(port, "/", {
			headers: {
				"content-security-policy":
					"script-src 'nonce-CHOSENBYSTRANGER00' 'unsafe-inline'",
				"content-security-policy-report-only": "script-src 'unsafe-inline'",
			},
		});
		const seen = up.seen[0]?.headers;
		expect(seen?.["content-security-policy-report-only"]).toBeUndefined();
		expect(String(seen?.["content-security-policy"])).not.toContain(
			"CHOSENBYSTRANGER00",
		);
		expect(String(seen?.["content-security-policy"])).not.toContain(
			"unsafe-inline",
		);
		expect(String(res.headers["content-security-policy"])).not.toContain(
			"CHOSENBYSTRANGER00",
		);
	});

	it("sends exactly one policy header to the dashboard however many the client sent", async () => {
		const up = await upstream((_req, res) => html(res));
		const port = await front(up.port);
		await rawSend(
			port,
			"GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Security-Policy: a\r\ncontent-security-policy: b\r\nCONTENT-SECURITY-POLICY: c\r\nConnection: close\r\n\r\n",
		);
		const raw = up.seen[0]?.headers["content-security-policy"];
		expect(typeof raw).toBe("string");
		expect(String(raw).startsWith("default-src 'self'")).toBe(true);
		expect(String(raw)).not.toMatch(/(^|, )[abc]($|,)/);
	});

	it("replaces a policy, a report only policy and a nosniff or referrer header the dashboard sets", async () => {
		const up = await upstream((_req, res) => {
			res.writeHead(200, {
				"content-type": "text/html",
				"content-security-policy": "script-src 'unsafe-inline' 'unsafe-eval'",
				"content-security-policy-report-only": "default-src *",
				"x-content-type-options": "sniff",
				"referrer-policy": "unsafe-url",
			});
			res.end("<html></html>");
		});
		const port = await front(up.port);
		const res = await get(port, "/");
		expect(String(res.headers["content-security-policy"])).not.toContain(
			"unsafe",
		);
		expect(res.headers["content-security-policy-report-only"]).toBeUndefined();
		expect(res.headers["x-content-type-options"]).toBe("nosniff");
		expect(res.headers["referrer-policy"]).toBe("same-origin");
		expect(
			String(res.headers["content-security-policy"]).startsWith(
				"default-src 'self'",
			),
		).toBe(true);
	});

	it("puts the policy on a redirect, a 404, an error page and a streamed page", async () => {
		const up = await upstream((req, res) => {
			if (req.url === "/moved") {
				res.writeHead(307, { location: "/", "content-type": "text/html" });
				res.end();
			} else if (req.url === "/missing") {
				res.writeHead(404, { "content-type": "text/html" });
				res.end("<html>missing</html>");
			} else if (req.url === "/broken") {
				res.writeHead(500, { "content-type": "text/html" });
				res.end("<html>broken</html>");
			} else {
				res.writeHead(200, { "content-type": "text/html" });
				res.write("first");
				setTimeout(() => res.end("second"), 100);
			}
		});
		const port = await front(up.port);
		for (const path of ["/moved", "/missing", "/broken", "/stream"]) {
			const res = await get(port, path);
			expect(
				String(res.headers["content-security-policy"]).startsWith(
					"default-src 'self'",
				),
				path,
			).toBe(true);
		}
	});

	it("puts a policy on its own 502 answer too", async () => {
		const { server, port: closedPort } = await listen(() => {});
		await closeServer(server);
		const port = await front(closedPort);
		const res = await get(port, "/");
		expect(res.status).toBe(502);
		expect(
			String(res.headers["content-security-policy"]).startsWith(
				"default-src 'self'",
			),
		).toBe(true);
		expect(res.headers["x-content-type-options"]).toBe("nosniff");
	});

	it("leaves the server's own JSON routes alone", async () => {
		const up = await upstream((_req, res) => html(res));
		const port = await front(up.port);
		const res = await get(port, "/health");
		expect(res.headers["content-security-policy"]).toBeUndefined();
	});
});
