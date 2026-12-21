import { expect, it } from "vitest";
import * as core from "./index.js";

function config(lifetime: string, mode = "extended", identity = "persistent") {
	return core.validateConfig({
		version: 1,
		site: {
			slug: "shop",
			settings: { identity_mode: identity, cookie_lifetime: lifetime },
		},
		privacy: { mode, require_consent: true },
	});
}
it("accepts 13 months but refuses one extra day with an actionable message (#99)", () => {
	for (const value of ["P13M", "P1M", "P365D", "P1D"])
		expect.soft(config(value).ok).toBe(true);
	for (const value of ["P13M1D", "P14M", "P0D", "P366D", "P01D", "P-1M"]) {
		const result = config(value);
		expect.soft(result.ok).toBe(false);
		if (!result.ok)
			expect.soft(result.problems).toContainEqual({
				path: "site.settings.cookie_lifetime",
				message: expect.stringMatching(/13.*months/),
			});
	}
});
it("refuses persistent identity and a custom cookie lifetime on Privacy (#99)", () => {
	expect(config("P13M", "privacy", "cookieless").ok).toBe(true);
	expect(config("P13M", "privacy").ok).toBe(false);
	expect(config("P2M", "privacy", "cookieless").ok).toBe(false);
});
it("uses UTC calendar boundaries and clamps short months (#99)", () => {
	expect(typeof core.cookieExpiry).toBe("function");
	const start = new Date("2023-01-31T23:59:37.045Z");
	expect(core.cookieExpiry(start, "P13M").toISOString()).toBe(
		"2024-02-29T23:59:37.045Z",
	);
	expect(core.cookieExpiry(start, "P1M").toISOString()).toBe(
		"2023-02-28T23:59:37.045Z",
	);
	expect(core.cookieExpiry(start, "P1D").toISOString()).toBe(
		"2023-02-01T23:59:37.045Z",
	);
	expect(() => core.cookieExpiry(start, "P13M1D")).toThrow();
});
