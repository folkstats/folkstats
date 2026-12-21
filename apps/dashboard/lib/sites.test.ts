import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({
	headers: async () => new Headers({ cookie: "s=1" }),
}));

import { siteHref } from "./site-href";
import { loadSites, lookupSite } from "./sites";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

const site = (slug: string, name: string, hostnames: string[]) => ({
	id: "x",
	slug,
	name,
	hostnames,
	site_key: "k",
	time_zone: "UTC",
	base_currency: "USD",
	settings: {},
	archived_at: null,
	created_at: "2026-12-06T00:00:00Z",
	updated_at: "2026-12-06T00:00:00Z",
});

describe("loadSites", () => {
	it("reads GET /v1/sites through the client, with the cookie", async () => {
		vi.stubEnv("METRICS_API_URL", "http://api.test");
		const fetchMock = vi.fn(async (_r: Request) =>
			Response.json({ sites: [site("shop", "Shop", ["shop.example"])] }),
		);
		vi.stubGlobal("fetch", fetchMock);
		expect(await loadSites()).toEqual([
			{ slug: "shop", name: "Shop", hostnames: ["shop.example"] },
		]);
		// The first request reads the session's CSRF token (#47). Then the list.
		const request = fetchMock.mock.calls
			.map(([sent]) => sent)
			.find((sent) => new URL(sent.url).pathname === "/v1/sites") as Request;
		expect(new URL(request.url).pathname).toBe("/v1/sites");
		expect(new URL(request.url).searchParams.get("limit")).toBe("500");
		expect(request.headers.get("cookie")).toBe("s=1");
	});

	it("returns an empty list for an install with no sites, which is not null", async () => {
		vi.stubEnv("METRICS_API_URL", "http://api.test");
		vi.stubGlobal("fetch", async () => Response.json({ sites: [] }));
		expect(await loadSites()).toEqual([]);
	});

	it("returns null, never an empty list, when the list cannot be read", async () => {
		vi.stubEnv("METRICS_API_URL", "http://api.test");
		for (const answer of [
			() => Promise.reject(new Error("refused")),
			async () => new Response("no", { status: 500 }),
			async () => new Response("no", { status: 401 }),
			async () => new Response("<html>"),
			async () => Response.json({}),
			async () => Response.json(null),
		]) {
			vi.stubGlobal("fetch", answer);
			expect(await loadSites()).toBeNull();
		}
		vi.stubEnv("METRICS_API_URL", "");
		expect(await loadSites()).toBeNull();
	});
});

describe("siteHref", () => {
	it("encodes the slug", () => {
		expect(siteHref("a b/c", "x y")).toBe("/s/a%20b%2Fc/x%20y");
	});
});

it("takes only settings and recipient count from the exact selected site (#39)", async () => {
	vi.stubEnv("METRICS_API_URL", "http://api.test");
	const email = {
		recipients: ["private-recipient"],
		digest: true,
		digest_search: false,
		digest_changes: true,
		digest_weekday: 3,
		digest_mode: "combined",
		sales: "every",
		silence: false,
	};
	const other = {
		...email,
		recipients: ["other-recipient", "another"],
		digest_weekday: 6,
	};
	vi.stubGlobal("fetch", async () =>
		Response.json({
			sites: [
				{
					...site("shop-extra", "More", []),
					settings: { analytics_mode: "extended", email: other },
				},
				{
					...site("shop", "Shop", []),
					settings: {
						analytics_mode: "extended",
						email,
						primary_funnel: "activation",
					},
				},
			],
		}),
	);
	const answer = await lookupSite("shop");
	expect(answer).toMatchObject({
		status: "found",
		primaryFunnel: "activation",
		email: {
			recipientCount: 1,
			weekday: 3,
			mode: "combined",
			sales: "every",
			digest: true,
			search: false,
			changes: true,
			silence: false,
		},
	});
	expect(JSON.stringify(answer)).not.toMatch(
		/private-recipient|other-recipient|another/,
	);
});
