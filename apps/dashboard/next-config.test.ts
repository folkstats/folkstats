import { describe, expect, it } from "vitest";
// @ts-expect-error The config is plain JavaScript that Next.js reads.
import config, { developmentRewrites } from "./next.config.mjs";

describe("next.config", () => {
	it("sends the server's paths on in development, to METRICS_API_URL", async () => {
		const result = config("phase-development-server");
		const rewrites = await result.rewrites();
		expect(rewrites.map((r: { source: string }) => r.source)).toEqual([
			"/v1/:path*",
			"/api/event",
			"/script.js",
			"/health",
		]);
		expect(
			developmentRewrites({ METRICS_API_URL: "http://127.0.0.1:3345" })[0],
		).toEqual({
			source: "/v1/:path*",
			destination: "http://127.0.0.1:3345/v1/:path*",
		});
		expect(developmentRewrites({})[3]?.destination).toBe(
			"http://127.0.0.1:3210/health",
		);
	});

	it("has no rewrites in a build or in production", () => {
		expect(config("phase-production-build").rewrites).toBeUndefined();
		expect(config("phase-production-server").rewrites).toBeUndefined();
	});

	it("keeps the standalone output the image copies", () => {
		expect(config("phase-production-build").output).toBe("standalone");
	});
});
