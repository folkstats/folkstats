import { describe, expect, it, vi } from "vitest";
import { createApiClient, validLiveCountries } from "./index.js";

it("checks Live country codes, distinct groups and reconciled recent counts", () => {
	const row = { country: "SE", visitors: 2, recent: 1 };
	const unknown = { country: null, visitors: 1, recent: 0 };
	expect(validLiveCountries([], 0)).toBe(true);
	expect(validLiveCountries([row], 2)).toBe(true);
	expect(validLiveCountries([row, unknown], 3)).toBe(true);
	for (const bad of [
		undefined,
		null,
		"",
		{},
		[],
		[null],
		[row, unknown],
		[unknown, unknown],
		[{ ...row, country: "unknown" }],
		[{ ...row, country: "ZZ" }],
		[{ ...row, country: ["US"] }],
		[{ ...row, country: "X4" }],
		[{ ...row, country: "se" }],
		[{ ...row, country: "US\n" }],
		[{ ...row, recent: -1 }],
		[{ ...row, recent: 3 }],
		[{ ...row, recent: 1.5 }],
		[{ ...row, visitors: "2" }],
		[
			{ ...row, visitors: 0, recent: 0 },
			unknown,
			{ ...unknown, country: "GB" },
		],
	]) {
		expect(validLiveCountries(bad, 2)).toBe(false);
	}
	expect(validLiveCountries([row, row], 4)).toBe(false);
	expect(validLiveCountries([row], 1)).toBe(false);
	expect(validLiveCountries([{ ...row, visitors: 2 ** 53 }], 2 ** 53)).toBe(
		false,
	);
});

function recorder() {
	const requests: Request[] = [];
	const fetchMock = vi.fn(async (input: Request) => {
		requests.push(input);
		return Response.json({ pageviews: 3 });
	});
	return { requests, fetchMock };
}

describe("createApiClient", () => {
	it("calls a documented route at the base address", async () => {
		const { requests, fetchMock } = recorder();
		const api = createApiClient({
			baseUrl: "http://api.test:3210",
			fetch: fetchMock,
		});
		const { data } = await api.GET("/v1/sites/summary");
		expect(data).toEqual({ pageviews: 3 });
		expect(requests[0]?.url).toBe("http://api.test:3210/v1/sites/summary");
	});

	it("sends a cookie header when given one, and no other header of its own", async () => {
		const { requests, fetchMock } = recorder();
		const api = createApiClient({
			baseUrl: "http://api.test:3210",
			cookie: "a=b",
			fetch: fetchMock,
		});
		await api.GET("/v1/sites/summary");
		expect(requests[0]?.headers.get("cookie")).toBe("a=b");
		expect(requests[0]?.headers.get("authorization")).toBeNull();
	});

	it("sends no cookie header when it has none", async () => {
		const { requests, fetchMock } = recorder();
		const api = createApiClient({
			baseUrl: "http://api.test",
			fetch: fetchMock,
		});
		await api.GET("/v1/sites/summary");
		expect(requests[0]?.headers.has("cookie")).toBe(false);
	});

	it("sends the session's CSRF token in x-csrf-token when given one (#47)", async () => {
		const { requests, fetchMock } = recorder();
		const token = crypto.randomUUID();
		const api = createApiClient({
			baseUrl: "http://api.test:3210",
			cookie: "a=b",
			csrfToken: token,
			fetch: fetchMock,
		});
		await api.POST("/v1/sites/{id}/query/totals", {
			params: { path: { id: crypto.randomUUID() } },
			body: {
				range: { preset: "7d" },
				metrics: ["pageviews"],
				compare: false,
				filters: [],
			},
		});
		expect(requests[0]?.headers.get("x-csrf-token")).toBe(token);
		expect(requests[0]?.headers.get("cookie")).toBe("a=b");
	});

	it("sends no CSRF header when it has no token", async () => {
		const { requests, fetchMock } = recorder();
		const api = createApiClient({
			baseUrl: "http://api.test:3210",
			cookie: "a=b",
			fetch: fetchMock,
		});
		await api.GET("/v1/sites/summary");
		expect([...(requests[0]?.headers.keys() ?? [])]).toEqual(["cookie"]);
	});

	it("refuses a route that is not in the document at compile time", () => {
		const api = createApiClient({ baseUrl: "http://api.test" });
		// The unused function is only type checked. If this stops being a type
		// error, `tsc` reports an unused @ts-expect-error.
		void (async () => {
			// @ts-expect-error This route is not in apps/server/openapi.json.
			await api.GET("/v1/not-a-route");
		});
		expect(typeof api.GET).toBe("function");
	});
});
