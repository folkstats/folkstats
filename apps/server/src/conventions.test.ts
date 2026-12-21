import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { errorBodySchema } from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { afterEach, describe, expect, it } from "vitest";
import { type AppEnv, createApp } from "./app.js";
import {
	closeServer,
	fakeOwnerStore,
	listen,
	ownerSession,
	get as plainGet,
	rawSend,
	rawTarget,
	serveApp,
	testOptions,
} from "./test-helpers.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

const marker = () => `mk${randomBytes(8).toString("hex")}`;

/** Routes that exist only in tests. No real route takes a body yet. */
function mountTestRoutes(app: OpenAPIHono<AppEnv>) {
	const item = createRoute({
		method: "post",
		path: "/__test/items/{id}",
		request: {
			params: z.object({ id: z.string().regex(/^[a-z0-9]+$/) }),
			query: z.object({ limit: z.coerce.number().int().max(10) }),
			body: {
				content: {
					"application/json": {
						schema: z
							.object({
								name: z.string().max(5),
								count: z.number(),
								kind: z.enum(["a", "b"]),
								nested: z.object({ x: z.number() }).strict().optional(),
								items: z.array(z.object({ y: z.number() }).strict()).optional(),
							})
							.strict(),
					},
				},
			},
		},
		responses: {
			200: {
				description: "ok",
				content: {
					"application/json": { schema: z.object({ ok: z.boolean() }) },
				},
			},
			400: {
				description: "bad",
				content: { "application/json": { schema: errorBodySchema } },
			},
		},
	});
	app.openapi(item, (c) => c.json({ ok: true }, 200));
	// No real route refuses an unknown query parameter today. This one does,
	// so the hook's answer for one is seen (#305).
	const search = createRoute({
		method: "get",
		path: "/__test/search",
		request: {
			query: z.object({ limit: z.coerce.number().int().max(10) }).strict(),
		},
		responses: {
			200: {
				description: "ok",
				content: {
					"application/json": { schema: z.object({ ok: z.boolean() }) },
				},
			},
			400: {
				description: "bad",
				content: { "application/json": { schema: errorBodySchema } },
			},
		},
	});
	app.openapi(search, (c) => c.json({ ok: true }, 200));
	app.get("/__test/boom", () => {
		throw new Error("boom");
	});
}

/**
 * Since #47 /v1 and the dashboard need the owner's session. Each front gets
 * one, and `get` sends its cookie and CSRF token. `anonymous` sends neither.
 */
const sessions = new Map<number, Record<string, string>>();

async function front(dashboardPort: number) {
	const owners = fakeOwnerStore();
	const session = await ownerSession(owners);
	const app = createApp(
		testOptions({
			dashboardOrigin: `http://127.0.0.1:${dashboardPort}`,
			mount: mountTestRoutes,
			owners,
		}),
	);
	const served = await serveApp(app);
	cleanups.push(served.close);
	sessions.set(served.port, session.headers);
	return served.port;
}

const get: typeof plainGet = (port, path, options = {}) =>
	plainGet(port, path, {
		...options,
		headers: { ...sessions.get(port), ...options.headers },
	});
const anonymous = plainGet;

async function dashboard(
	headers: Record<string, string> = { "content-type": "text/plain" },
) {
	const seen: Record<string, unknown>[] = [];
	const { server, port } = await listen((req, res) => {
		seen.push({ ...req.headers });
		res.writeHead(200, headers);
		res.end("page");
	});
	cleanups.push(() => closeServer(server));
	return { port, seen };
}

describe("validation failure", () => {
	it("returns the error shape with a request id and names only schema fields", async () => {
		const up = await dashboard();
		const port = await front(up.port);
		const valueMarker = marker();
		const keyMarker = marker();
		const res = await get(
			port,
			`/__test/items/${valueMarker}?limit=3&tag=${valueMarker}`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					name: `${valueMarker}${valueMarker}`,
					count: valueMarker,
					kind: valueMarker,
					[keyMarker]: valueMarker,
				}),
			},
		);
		expect(res.status).toBe(400);
		const text = res.body.toString();
		const body = JSON.parse(text);
		expect(errorBodySchema.safeParse(body).success).toBe(true);
		expect(body.error.code).toBe("validation_failed");
		expect(body.error.request_id).toBe(res.headers["x-request-id"]);
		expect(body.error.fields.length).toBeGreaterThan(0);
		expect(body.error.fields.sort()).toEqual([
			"(unknown)",
			"count",
			"kind",
			"name",
		]);
		// Nothing a client wrote comes back, in the body or in any header.
		const everything = `${text}\n${res.rawHeaders.join("\n")}`;
		expect(everything).not.toContain(valueMarker);
		expect(everything).not.toContain(keyMarker);
		expect(up.seen).toEqual([]);
	});

	it("names where an unknown key is, with a fixed word and never the key (#305)", async () => {
		const up = await dashboard();
		const port = await front(up.port);
		// Hostile keys, built at runtime. A very long one, one with control
		// characters and a line break, and one shaped like a secret.
		const long = `long${"k".repeat(10_000)}`;
		const control = `ctl${randomBytes(4).toString("hex")}\u0000\u001b[31m\n\r\u202e`;
		const secret = ["sk", "live", randomBytes(12).toString("hex")].join("_");
		const valueMarker = marker();
		const valid = { name: "ab", count: 1, kind: "a" };
		const post = (body: unknown) =>
			get(port, "/__test/items/1?limit=3", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
		const cases: [string, () => ReturnType<typeof get>, string[]][] = [];
		for (const key of [long, control, secret]) {
			cases.push(
				["top", () => post({ ...valid, [key]: valueMarker }), ["(unknown)"]],
				[
					"nested",
					() => post({ ...valid, nested: { x: 1, [key]: valueMarker } }),
					["nested.(unknown)"],
				],
				[
					"in a list",
					() =>
						post({
							...valid,
							items: [{ y: 1 }, { y: 2, [key]: valueMarker }],
						}),
					["items[].(unknown)"],
				],
				[
					"in the query",
					() =>
						get(
							port,
							`/__test/search?limit=3&${encodeURIComponent(key)}=${valueMarker}`,
						),
					["(unknown)"],
				],
			);
		}
		// Beside a field that failed, both are named.
		cases.push([
			"beside a bad field",
			() => post({ ...valid, count: valueMarker, [secret]: valueMarker }),
			["(unknown)", "count"],
		]);
		for (const [label, call, fields] of cases) {
			const res = await call();
			expect(res.status, label).toBe(400);
			const text = res.body.toString();
			const body = JSON.parse(text);
			expect(errorBodySchema.safeParse(body).success, label).toBe(true);
			expect(body.error.code, label).toBe("validation_failed");
			expect([...body.error.fields].sort(), label).toEqual(fields);
			expect(body.error.message, label).toBe(
				"The request did not match the schema. A field this route does not take is named (unknown) in fields, after the object that holds it.",
			);
			const everything = `${text}\n${res.rawHeaders.join("\n")}`;
			for (const planted of [long, control, secret, valueMarker]) {
				expect(everything, label).not.toContain(planted);
			}
			expect(everything, label).not.toContain("kkkkkkkk");
			expect(everything, label).not.toContain("ctl");
		}
		// A request without an unknown key keeps the plain message.
		const plain = await post({ ...valid, count: valueMarker });
		expect(JSON.parse(plain.body.toString()).error.message).toBe(
			"The request did not match the schema.",
		);
		expect(up.seen).toEqual([]);
	});

	it("names a bad path or query field without the value that failed", async () => {
		const up = await dashboard();
		const port = await front(up.port);
		const valueMarker = marker();
		const res = await get(port, `/__test/items/${valueMarker}-BAD!?limit=3`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{}",
		});
		expect(res.status).toBe(400);
		const body = JSON.parse(res.body.toString());
		expect(body.error.code).toBe("validation_failed");
		expect(body.error.fields).toEqual(["id"]);
		expect(res.body.toString()).not.toContain(valueMarker);
	});

	it("answers a body that is not JSON with the same shape", async () => {
		const up = await dashboard();
		const port = await front(up.port);
		const valueMarker = marker();
		const res = await get(port, "/__test/items/1?limit=1", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: `{"name": ${valueMarker}`,
		});
		expect(res.status).toBe(400);
		const body = JSON.parse(res.body.toString());
		expect(errorBodySchema.safeParse(body).success).toBe(true);
		expect(body.error.code).toBe("bad_request");
		expect(res.body.toString()).not.toContain(valueMarker);
	});

	it("lets a valid request through", async () => {
		const up = await dashboard();
		const port = await front(up.port);
		const res = await get(port, "/__test/items/1?limit=3", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ name: "ab", count: 1, kind: "a" }),
		});
		expect(res.status).toBe(200);
		expect(JSON.parse(res.body.toString())).toEqual({ ok: true });
	});
});

describe("every answer is in the one error shape", () => {
	it("covers a refused target, a reserved prefix, an unknown /v1 path, a bad gateway and an unexpected error", async () => {
		const up = await dashboard();
		const port = await front(up.port);
		const down = await listen(() => {});
		await closeServer(down.server);
		const brokenPort = await front(down.port);

		const cases: [
			string,
			number,
			string,
			() => Promise<{ status: number; body: string; id: string | undefined }>,
		][] = [
			[
				"refused target",
				400,
				"bad_request",
				async () => {
					const r = await rawTarget(port, "//other.invalid/x");
					return {
						status: r.status,
						body: r.body,
						id: r.headers["x-request-id"],
					};
				},
			],
			[
				"reserved prefix",
				404,
				"not_found",
				async () => {
					const r = await get(port, "/api/event/extra");
					return {
						status: r.status,
						body: r.body.toString(),
						id: r.headers["x-request-id"] as string,
					};
				},
			],
			[
				"unknown /v1 path",
				404,
				"not_found",
				async () => {
					const r = await get(port, "/v1/nothing/here");
					return {
						status: r.status,
						body: r.body.toString(),
						id: r.headers["x-request-id"] as string,
					};
				},
			],
			[
				"no session on /v1",
				401,
				"unauthorized",
				async () => {
					const r = await anonymous(port, "/v1/sites");
					return {
						status: r.status,
						body: r.body.toString(),
						id: r.headers["x-request-id"] as string,
					};
				},
			],
			[
				"a write without the CSRF token",
				403,
				"forbidden",
				async () => {
					const r = await anonymous(port, "/v1/sites", {
						method: "POST",
						headers: {
							cookie: sessions.get(port)?.cookie ?? "",
							"content-type": "application/json",
						},
						body: "{}",
					});
					return {
						status: r.status,
						body: r.body.toString(),
						id: r.headers["x-request-id"] as string,
					};
				},
			],
			[
				"bad gateway",
				502,
				"bad_gateway",
				async () => {
					const r = await get(brokenPort, "/");
					return {
						status: r.status,
						body: r.body.toString(),
						id: r.headers["x-request-id"] as string,
					};
				},
			],
			[
				"unexpected error",
				500,
				"internal_error",
				async () => {
					const r = await get(port, "/__test/boom");
					return {
						status: r.status,
						body: r.body.toString(),
						id: r.headers["x-request-id"] as string,
					};
				},
			],
		];
		for (const [label, status, code, run] of cases) {
			const r = await run();
			expect(r.status, label).toBe(status);
			const body = JSON.parse(r.body);
			expect(errorBodySchema.safeParse(body).success, label).toBe(true);
			expect(body.error.code, label).toBe(code);
			expect(body.error.request_id, label).toBe(r.id);
		}
	});

	it("never shows the message of an unexpected error", async () => {
		const up = await dashboard();
		const port = await front(up.port);
		const res = await get(port, "/__test/boom");
		expect(res.body.toString()).not.toContain("boom");
	});
});

describe("x-request-id", () => {
	it("is on every kind of answer, is made by the server and never taken from the client", async () => {
		const up = await dashboard({
			"content-type": "text/plain",
			"x-request-id": "from-the-dashboard",
		});
		const port = await front(up.port);
		const down = await listen(() => {});
		await closeServer(down.server);
		const brokenPort = await front(down.port);
		const sent = `client-${marker()}`;
		const headers = { "x-request-id": sent };

		const answers: [string, string | undefined, string][] = [];
		const viaGet = async (
			label: string,
			p: number,
			path: string,
			method = "GET",
		) => {
			const r = await get(p, path, { method, headers });
			answers.push([
				label,
				r.headers["x-request-id"] as string | undefined,
				r.body.toString(),
			]);
		};
		await viaGet("route", port, "/health");
		await viaGet("validation", port, "/__test/items/x?limit=1", "POST");
		await viaGet("reserved", port, "/api/event");
		await viaGet("script", port, "/script.js");
		await viaGet("ingest", port, "/api/event", "POST");
		await viaGet("summary", port, "/v1/sites/summary");
		await viaGet("unknown v1", port, "/v1/x");
		await viaGet("forwarded", port, "/some/page");
		const gated = await anonymous(port, "/some/page", { headers });
		answers.push([
			"sent to the sign-in page",
			gated.headers["x-request-id"] as string | undefined,
			gated.body.toString(),
		]);
		await viaGet("bad gateway", brokenPort, "/some/page");
		await viaGet("unexpected error", port, "/__test/boom");
		const refused = await rawTarget(port, "/a\\b", [`x-request-id: ${sent}`]);
		answers.push([
			"refused target",
			refused.headers["x-request-id"],
			refused.body,
		]);

		const seen = new Set<string>();
		for (const [label, id, body] of answers) {
			expect(id, label).toMatch(/^[0-9a-f-]{36}$/);
			expect(id, label).not.toBe(sent);
			expect(id, label).not.toBe("from-the-dashboard");
			expect(body, label).not.toContain(sent);
			expect(seen.has(id as string), label).toBe(false);
			seen.add(id as string);
		}
		// The client's id does not travel on to the dashboard either.
		expect(up.seen.length).toBeGreaterThan(0);
		for (const headersSeen of up.seen) {
			expect(headersSeen["x-request-id"]).toBeUndefined();
		}
	});
});

describe("x-content-type-options", () => {
	/**
	 * Under `script-src 'self'` every same-origin answer is a possible script
	 * source, so a JSON answer must not be sniffed into one.
	 */
	it("is nosniff on every route of the OpenAPI document, on the script and on every kind of error", async () => {
		const up = await dashboard();
		const port = await front(up.port);
		const down = await listen(() => {});
		await closeServer(down.server);
		const brokenPort = await front(down.port);
		const document = JSON.parse(
			readFileSync(new URL("../openapi.json", import.meta.url), "utf8"),
		) as { paths: Record<string, Record<string, unknown>> };
		const id = "123e4567-e89b-42d3-a456-426614174000";
		const answers: [string, string | string[] | undefined][] = [];
		let routes = 0;
		for (const [template, methods] of Object.entries(document.paths)) {
			const path = template.replaceAll("{id}", id);
			for (const method of Object.keys(methods)) {
				routes++;
				const r = await get(port, path, {
					method: method.toUpperCase(),
					headers: { "content-type": "application/json" },
					body: method === "get" || method === "options" ? undefined : "{}",
				});
				answers.push([
					`${method} ${template} ${r.status}`,
					r.headers["x-content-type-options"],
				]);
			}
		}
		expect(routes).toBeGreaterThanOrEqual(10);
		const more: [string, string, number, number?][] = [
			["script", "/script.js", port],
			["unknown v1", "/v1/nothing", port],
			["reserved", "/api/event/x", port],
			["health with a wrong method", "/health", port],
			["unexpected error", "/__test/boom", port],
			["validation", "/__test/items/x?limit=99", port],
		].map(([label, path, p]) => [label, path, p] as never);
		for (const [label, path, p] of more) {
			const method =
				label === "health with a wrong method" || label === "validation"
					? "POST"
					: "GET";
			const r = await get(p, path, { method });
			answers.push([
				`${label} ${r.status}`,
				r.headers["x-content-type-options"],
			]);
		}
		const refused = await rawTarget(port, "/a\\b");
		answers.push(["refused target", refused.headers["x-content-type-options"]]);
		const badGateway = await get(brokenPort, "/some/page");
		answers.push(["bad gateway", badGateway.headers["x-content-type-options"]]);
		const page = await get(port, "/some/page");
		answers.push(["forwarded page", page.headers["x-content-type-options"]]);
		const gated = await anonymous(port, "/some/page");
		expect(gated.status).toBe(303);
		answers.push([
			"sent to the sign-in page",
			gated.headers["x-content-type-options"],
		]);
		const unauthorized = await anonymous(port, "/v1/sites");
		expect(unauthorized.status).toBe(401);
		answers.push([
			"no session",
			unauthorized.headers["x-content-type-options"],
		]);
		const malformed = await rawSend(
			port,
			"GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nBad Header\r\n\r\n",
		);
		answers.push([
			"malformed request",
			malformed.headers["x-content-type-options"],
		]);
		for (const [label, value] of answers) expect(value, label).toBe("nosniff");
	});

	it("keeps the tracker a script", async () => {
		const up = await dashboard();
		const port = await front(up.port);
		const r = await get(port, "/script.js");
		expect(r.headers["content-type"]).toBe("text/javascript; charset=utf-8");
		expect(r.headers["x-content-type-options"]).toBe("nosniff");
	});
});
