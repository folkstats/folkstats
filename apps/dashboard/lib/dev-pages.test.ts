import { describe, expect, it } from "vitest";
import { devPagesEnabled } from "./dev-pages";

describe("devPagesEnabled", () => {
	it("is on for the value 1 and for nothing else", () => {
		expect(devPagesEnabled({ METRICS_DEV_PAGES: "1" })).toBe(true);
		for (const value of [undefined, "", "0", "true", "yes", " 1", "1 ", "11"]) {
			expect(devPagesEnabled({ METRICS_DEV_PAGES: value }), String(value)).toBe(
				false,
			);
		}
		expect(devPagesEnabled({})).toBe(false);
	});

	it("is off in production and in development when nothing sets it", () => {
		expect(devPagesEnabled({ NODE_ENV: "production" })).toBe(false);
		expect(devPagesEnabled({ NODE_ENV: "development" })).toBe(false);
	});
});
