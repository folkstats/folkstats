import { afterEach, describe, expect, it, vi } from "vitest";

const incoming = vi.hoisted(() => ({ value: new Headers() }));
vi.mock("next/headers", () => ({ headers: async () => incoming.value }));

import { serverApi } from "./owner";

/** The API stand-in. The session route answers with `csrf`, or 401 without one. */
function stubFetch(csrf: string | null = null) {
	const seen: Request[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: Request) => {
			seen.push(input);
			if (new URL(input.url).pathname === "/v1/auth/session") {
				return csrf === null
					? Response.json({}, { status: 401 })
					: Response.json({
							email: "owner@example.test",
							csrf_token: csrf,
							expires_at: "2026-12-31T00:00:00.000Z",
						});
			}
			return Response.json({ pageviews: 1 });
		}),
	);
	return seen;
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	incoming.value = new Headers();
});

describe("the client for server components", () => {
	it("forwards the incoming cookie header and nothing else from the request", async () => {
		vi.stubEnv("METRICS_API_URL", "http://api.test:3210");
		incoming.value = new Headers({
			cookie: "session=abc",
			authorization: "Bearer x",
			"x-forwarded-for": "203.0.113.9",
			"x-request-id": "from-the-browser",
			"x-csrf-token": "from-the-browser-too",
			host: "dash.test",
			referer: "http://dash.test/s/a",
			"user-agent": "test-agent",
			"accept-language": "de",
		});
		const csrf = crypto.randomUUID();
		const seen = stubFetch(csrf);
		const api = await serverApi();
		expect(api).not.toBeNull();
		await api?.GET("/v1/sites/summary");
		// The token is read from the API with the cookie alone (#47).
		expect(seen.map((r) => r.url)).toEqual([
			"http://api.test:3210/v1/auth/session",
			"http://api.test:3210/v1/sites/summary",
		]);
		expect([...(seen[0] as Request).headers.keys()]).toEqual(["cookie"]);
		const request = seen[1] as Request;
		expect(request.headers.get("cookie")).toBe("session=abc");
		// A read by GET carries no CSRF token (#164).
		expect(request.headers.get("x-csrf-token")).toBeNull();
		for (const name of [
			"authorization",
			"x-forwarded-for",
			"x-request-id",
			"host",
			"referer",
			"user-agent",
			"accept-language",
		]) {
			expect(request.headers.has(name), name).toBe(false);
		}
		expect([...request.headers.keys()]).toEqual(["cookie"]);
	});

	it("puts the CSRF token on the read-only query routes and on no other call (#164)", async () => {
		vi.stubEnv("METRICS_API_URL", "http://api.test:3210");
		incoming.value = new Headers({ cookie: "session=abc" });
		const csrf = crypto.randomUUID();
		const seen = stubFetch(csrf);
		const api = await serverApi();
		const id = crypto.randomUUID();
		const query = {
			range: { preset: "7d" as const },
			metrics: ["visitors" as const],
			compare: false,
			filters: [],
		};
		await api?.POST("/v1/sites/{id}/query/totals", {
			params: { path: { id } },
			body: query,
		});
		await api?.POST("/v1/sites/{id}/query/timeseries", {
			params: { path: { id } },
			body: query,
		});
		await api?.POST("/v1/sites/{id}/query/breakdown", {
			params: { path: { id } },
			body: { ...query, dimension: "page_path", limit: 10, offset: 0 },
		});
		await api?.POST("/v1/sites/{id}/query/actors", {
			params: { path: { id } },
			body: {
				range: { preset: "7d" },
				filters: [],
				sort: "last_seen",
				direction: "desc",
				limit: 25,
			},
		});
		await api?.POST("/v1/sites/{id}/query/journey", {
			params: { path: { id } },
			body: { type: "user", actor: "user_1", limit: 50, mode: "live" },
		});
		await api?.POST("/v1/sites/{id}/query/marker-comparison", {
			params: { path: { id } },
			body: { marker_id: id, revision: 1, filters: [] },
		});
		await api?.POST("/v1/sites/{id}/query/traffic", {
			params: { path: { id } },
			body: { range: query.range, kinds: ["bot"] },
		});
		await api?.POST("/v1/sites/{id}/query/buyer-paths", {
			params: { path: { id } },
			body: { range: query.range, limit: 5 },
		});
		await api?.POST("/v1/sites/{id}/query/purchase-time", {
			params: { path: { id } },
			body: { range: query.range },
		});
		await api?.POST("/v1/sites/{id}/query/funnel", {
			params: { path: { id } },
			body: {
				slug: "join",
				range: query.range,
				filters: [],
				limit: 4,
				offset: 0,
			},
		});
		await api?.POST("/v1/sites/{id}/funnels", {
			params: { path: { id } },
			body: {
				slug: "join",
				name: "Join",
				steps: [{ path: "/" }, { path: "/welcome" }],
			},
		});
		const actor = { type: "user" as const, actor: "customer" };
		await api?.POST("/v1/sites/{id}/traffic-override", {
			params: { path: { id } },
			body: actor,
		});
		await api?.PUT("/v1/sites/{id}/traffic-override", {
			params: { path: { id } },
			body: { ...actor, kind: "bot" },
		});
		await api?.DELETE("/v1/sites/{id}/traffic-override", {
			params: { path: { id } },
			body: actor,
		});
		const money = {
			range: { preset: "7d" as const },
			filters: [],
			touch: "first" as const,
			mode: "live" as const,
		};
		await api?.POST("/v1/sites/{id}/query/revenue/totals", {
			params: { path: { id } },
			body: money,
		});
		await api?.POST("/v1/sites/{id}/query/revenue/timeseries", {
			params: { path: { id } },
			body: money,
		});
		await api?.POST("/v1/sites/{id}/query/revenue/breakdown", {
			params: { path: { id } },
			body: { ...money, dimension: "channel", limit: 10, offset: 0 },
		});
		await api?.GET("/v1/sites/summary");
		await api?.GET("/v1/sites/{id}/query/live", { params: { path: { id } } });
		await api?.GET("/v1/sites/{id}/revenue/states", {
			params: { path: { id } },
		});
		// Writes. A server component never sends one, and if one did, it would
		// go without the token and the server would refuse it.
		await api?.POST("/v1/sites", {
			body: {
				name: "x",
				slug: "x",
				hostnames: ["x.test"],
				time_zone: "UTC",
				base_currency: "USD",
				settings: {},
			},
		});
		await api?.PATCH("/v1/sites/{id}", {
			params: { path: { id } },
			body: { name: "y" },
		});
		await api?.PUT("/v1/sites/{id}/pin", { params: { path: { id } } });
		await api?.DELETE("/v1/sites/{id}/pin", { params: { path: { id } } });
		await api?.POST("/v1/auth/sign-out");
		await api?.POST("/v1/sites/{id}/revenue/recompute", {
			params: { path: { id } },
		});
		const carried = seen
			.slice(1)
			.map(
				(r) =>
					`${r.method} ${new URL(r.url).pathname.replace(id, "{id}")} ${r.headers.get("x-csrf-token") === csrf}`,
			);
		expect(carried).toEqual([
			"POST /v1/sites/{id}/query/totals true",
			"POST /v1/sites/{id}/query/timeseries true",
			"POST /v1/sites/{id}/query/breakdown true",
			"POST /v1/sites/{id}/query/actors true",
			"POST /v1/sites/{id}/query/journey true",
			"POST /v1/sites/{id}/query/marker-comparison true",
			"POST /v1/sites/{id}/query/traffic true",
			"POST /v1/sites/{id}/query/buyer-paths true",
			"POST /v1/sites/{id}/query/purchase-time true",
			"POST /v1/sites/{id}/query/funnel true",
			"POST /v1/sites/{id}/funnels false",
			"POST /v1/sites/{id}/traffic-override true",
			"PUT /v1/sites/{id}/traffic-override false",
			"DELETE /v1/sites/{id}/traffic-override false",
			"POST /v1/sites/{id}/query/revenue/totals true",
			"POST /v1/sites/{id}/query/revenue/timeseries true",
			"POST /v1/sites/{id}/query/revenue/breakdown true",
			"GET /v1/sites/summary false",
			"GET /v1/sites/{id}/query/live false",
			"GET /v1/sites/{id}/revenue/states false",
			"POST /v1/sites false",
			"PATCH /v1/sites/{id} false",
			"PUT /v1/sites/{id}/pin false",
			"DELETE /v1/sites/{id}/pin false",
			"POST /v1/auth/sign-out false",
			"POST /v1/sites/{id}/revenue/recompute false",
		]);
		for (const request of seen) {
			expect(request.headers.get("cookie")).toBe("session=abc");
		}
	});

	it("sends the cookie alone when the API has no session for it", async () => {
		vi.stubEnv("METRICS_API_URL", "http://api.test:3210");
		incoming.value = new Headers({ cookie: "session=abc" });
		const seen = stubFetch(null);
		const api = await serverApi();
		await api?.GET("/v1/sites/summary");
		expect([...(seen[1] as Request).headers.keys()]).toEqual(["cookie"]);
	});

	it("sends no cookie when the request had none", async () => {
		vi.stubEnv("METRICS_API_URL", "http://api.test:3210");
		const seen = stubFetch();
		const api = await serverApi();
		await api?.GET("/v1/sites/summary");
		expect([...(seen[0] as Request).headers.keys()]).toEqual([]);
	});

	it("gives each request a signal that fires after two seconds", async () => {
		vi.stubEnv("METRICS_API_URL", "http://api.test:3210");
		const timeout = vi.spyOn(AbortSignal, "timeout");
		const seen = stubFetch();
		const api = await serverApi();
		await api?.GET("/v1/sites/summary");
		expect(timeout).toHaveBeenCalledWith(2_000);
		const request = seen[0] as Request;
		expect(request.signal.aborted).toBe(false);
		timeout.mockRestore();
	});

	it("reads the address from METRICS_API_URL, and has no client when it is not set", async () => {
		vi.stubEnv("METRICS_API_URL", "");
		const seen = stubFetch();
		expect(await serverApi()).toBeNull();
		expect(seen).toHaveLength(0);
		vi.stubEnv("METRICS_API_URL", "http://other.test:1");
		const api = await serverApi();
		await api?.GET("/v1/sites/summary");
		expect((seen[0] as Request).url).toBe(
			"http://other.test:1/v1/sites/summary",
		);
	});
});
