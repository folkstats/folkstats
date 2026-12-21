import { request } from "node:http";
import { errorBodySchema } from "@folkstats/core";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import {
	fakeOwnerStore,
	fakeSiteStore,
	get,
	ownerSession,
	serveApp,
	testOptions,
} from "./test-helpers.js";

/**
 * What every JSON route under /v1 does with a body it cannot use: a content
 * type that is not JSON is a 400 `bad_request`, and so is a body over the cap.
 * One route from before the query API and one from it.
 */

async function boot() {
	const sites = fakeSiteStore();
	const site = await sites.create({
		slug: "s",
		name: "S",
		hostnames: ["s.test"],
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: { analytics_mode: "extended" },
	});
	const owners = fakeOwnerStore();
	const session = await ownerSession(owners);
	const served = await serveApp(
		createApp(
			testOptions({ dashboardOrigin: "http://127.0.0.1:9", sites, owners }),
		),
	);
	headersFor.set(served.port, session.headers);
	return { site, served };
}

/** The signed-in owner's cookie and CSRF token, for each served app (#47). */
const headersFor = new Map<number, Record<string, string>>();

function call(
	port: number,
	path: string,
	headers: Record<string, string>,
	body: string,
) {
	return get(port, path, {
		method: "POST",
		headers: {
			...headersFor.get(port),
			...headers,
			"content-length": String(Buffer.byteLength(body)),
		},
		body,
	});
}

/**
 * Sends a body over the cap the way a careful client would. The headers go
 * first, and the body follows only if the server has not answered within a
 * second. The server answers on the content length alone and then closes the
 * connection, so a client still writing the body gets `EPIPE` on a machine
 * with small socket buffers, such as a Mac (#170). If the cap stopped
 * answering on the header, the body is sent and the route answers with
 * whatever it makes of it, which is not a 400 `bad_request`.
 */
function callOverCap(
	port: number,
	path: string,
	headers: Record<string, string>,
	body: string,
): Promise<{ status: number; body: Buffer }> {
	return new Promise((resolve, reject) => {
		let answered = false;
		const req = request(
			{
				host: "127.0.0.1",
				port,
				path,
				method: "POST",
				headers: {
					...headersFor.get(port),
					...headers,
					"content-length": String(Buffer.byteLength(body)),
				},
				agent: false,
			},
			(res) => {
				answered = true;
				clearTimeout(timer);
				const parts: Buffer[] = [];
				res.on("data", (part: Buffer) => parts.push(part));
				res.on("end", () => {
					resolve({ status: res.statusCode ?? 0, body: Buffer.concat(parts) });
					req.destroy();
				});
				res.on("error", reject);
			},
		);
		req.on("error", (error) => {
			if (!answered) reject(error);
		});
		req.flushHeaders();
		const timer = setTimeout(() => {
			if (!answered) req.end(body);
		}, 1000);
	});
}

function expectBadRequest(res: { status: number; body: Buffer }) {
	expect(res.status, res.body.toString().slice(0, 200)).toBe(400);
	const body = JSON.parse(res.body.toString());
	expect(errorBodySchema.safeParse(body).success).toBe(true);
	expect(body.error.code).toBe("bad_request");
}

describe("a body the /v1 routes cannot read", () => {
	for (const [label, headers] of [
		["text/plain", { "content-type": "text/plain" }],
		["no content type", {}],
		["a form", { "content-type": "application/x-www-form-urlencoded" }],
	] as const) {
		it(`answers 400 bad_request for ${label}, on an old route and a new one`, async () => {
			const { site, served } = await boot();
			try {
				const old = await call(
					served.port,
					"/v1/sites",
					headers,
					'{"slug":"x","name":"X"}',
				);
				expectBadRequest(old);
				const query = await call(
					served.port,
					`/v1/sites/${site.id}/query/totals`,
					headers,
					'{"range":{"preset":"7d"},"metrics":["pageviews"]}',
				);
				expectBadRequest(query);
			} finally {
				await served.close();
			}
		});
	}
});

describe("the size of a JSON body under /v1", () => {
	const json = { "content-type": "application/json" };

	it("takes the largest legal query, even written with escapes, and refuses one over the cap", async () => {
		const { site, served } = await boot();
		try {
			// 10 filters of 50 values of 512 characters, each character written
			// as a six byte escape. The most the schema allows.
			const value = "\\u4e2d".repeat(512);
			const filter = `{"dimension":"page_path","operator":"in","values":[${Array.from({ length: 50 }, () => `"${value}"`).join(",")}]}`;
			const largest = `{"range":{"preset":"7d"},"metrics":["pageviews"],"filters":[${Array.from({ length: 10 }, () => filter).join(",")}]}`;
			expect(Buffer.byteLength(largest)).toBeGreaterThan(1_500_000);
			const ok = await call(
				served.port,
				`/v1/sites/${site.id}/query/totals`,
				json,
				largest,
			);
			expect(ok.status, ok.body.toString().slice(0, 200)).toBe(200);
			const over = `{"range":{"preset":"7d"},"metrics":["pageviews"],"pad":"${"a".repeat(2 * 1024 * 1024)}"}`;
			expectBadRequest(
				await callOverCap(
					served.port,
					`/v1/sites/${site.id}/query/totals`,
					json,
					over,
				),
			);
			expectBadRequest(await callOverCap(served.port, "/v1/sites", json, over));
		} finally {
			await served.close();
		}
	});
});
