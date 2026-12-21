import { afterEach, expect, it, vi } from "vitest";
import { type PrivacySettings, privacyApi } from "./server";

afterEach(() => vi.unstubAllGlobals());
it("sends a fixed same-origin notice and explicit settings change with CSRF only (#408)", async () => {
	const seen: Request[] = [];
	vi.stubGlobal("window", { location: { origin: "https://studio.test" } });
	vi.stubGlobal("fetch", async (request: Request) => {
		seen.push(request);
		return Response.json(
			request.method === "POST"
				? {
						version: 1,
						draft: true,
						proposal: { draft: { settings: { respect_gpc: false } } },
					}
				: { id: "site", slug: "shop" },
		);
	});
	const client = privacyApi(
		"site",
		"shop",
		"synthetic",
		new AbortController().signal,
	);
	const change: Partial<PrivacySettings> & { name: string } = {
		respect_gpc: false,
		name: "never-forward",
	};
	await client.read(change);
	await client.save(change);
	await client.review("b".repeat(64));
	expect(seen.map((r) => [r.method, r.url])).toEqual([
		["POST", "https://studio.test/v1/sites/site/privacy-notice"],
		["PATCH", "https://studio.test/v1/sites/site"],
		["POST", "https://studio.test/v1/sites/site/privacy-review"],
	]);
	for (const request of seen) {
		expect(request.headers.get("x-csrf-token")).toBe("synthetic");
		expect(request.redirect).toBe("error");
		expect(request.credentials).toBe("same-origin");
		expect(await request.json()).toEqual(
			request.url.endsWith("/privacy-review")
				? { revision: "b".repeat(64) }
				: request.method === "POST"
					? { preview: { slug: "shop", settings: { respect_gpc: false } } }
					: { settings: { respect_gpc: false } },
		);
	}
});
it("refuses a response with a mismatched preview or a different saved site (#408)", async () => {
	vi.stubGlobal("window", { location: { origin: "https://studio.test" } });
	vi.stubGlobal("fetch", async (request: Request) =>
		Response.json(
			request.method === "POST"
				? {
						version: 1,
						draft: true,
						proposal: { draft: { settings: { respect_gpc: true } } },
					}
				: { id: "other", slug: "shop" },
		),
	);
	const client = privacyApi(
		"site",
		"shop",
		"synthetic",
		new AbortController().signal,
	);
	await expect(client.read({ respect_gpc: false })).rejects.toThrow(
		"Preview mismatch",
	);
	await expect(client.save({ respect_gpc: false })).rejects.toThrow(
		"Site changed",
	);
});

it("requires a browser owner session to construct the privacy client (#408)", () => {
	expect(() =>
		privacyApi("site", "shop", "synthetic", new AbortController().signal),
	).toThrow("Owner session required");
	vi.stubGlobal("window", { location: { origin: "https://studio.test" } });
	expect(() =>
		privacyApi("site", "shop", "", new AbortController().signal),
	).toThrow("Owner session required");
});
