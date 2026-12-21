import { describe, expect, it } from "vitest";
import {
	MAX_FORWARDED_USER_AGENT_LENGTH,
	pageRequestSchema,
} from "./page-request.js";

/** A page request as a site's backend reports it (#89). */
const valid = {
	site: "mm_site",
	url: "https://shop.test/pricing?utm_source=x",
	address: "198.51.100.1",
	user_agent: "Mozilla/5.0",
};
const ok = (value: unknown) => pageRequestSchema.safeParse(value).success;

describe("a reported page request (#89)", () => {
	it("takes a site, an address, a page, a client address and a user agent", () => {
		expect(ok(valid)).toBe(true);
		expect(
			ok({
				...valid,
				referrer: "https://search.test/",
				consent: true,
				gpc: false,
				user_agent: "",
				address: "2001:db8::1",
			}),
		).toBe(true);
	});

	it("needs every field but the referrer, consent and gpc", () => {
		for (const key of ["site", "url", "address", "user_agent"] as const) {
			const { [key]: _gone, ...rest } = valid;
			expect(ok(rest), key).toBe(false);
		}
	});

	it("refuses an address that is not an IP address, with a port or too long", () => {
		for (const address of [
			"",
			"example.test",
			"198.51.100.1:443",
			"999.1.1.1",
			`${"1".repeat(65)}`,
		]) {
			expect(ok({ ...valid, address }), address).toBe(false);
		}
	});

	// A NUL in a page address is percent-encoded by the cleaning, as for a
	// browser event, so the schema takes it as the browser's schema does.
	it("refuses a page that is not an http address, and a site key Postgres cannot store", () => {
		for (const url of ["/pricing", "javascript:alert(1)", "ftp://a.test/"]) {
			expect(ok({ ...valid, url }), url).toBe(false);
		}
		expect(ok({ ...valid, referrer: "nope" })).toBe(false);
		expect(ok({ ...valid, site: "mm_\u0000" })).toBe(false);
	});

	it("refuses a user agent over the cap and one Postgres cannot store", () => {
		expect(
			ok({ ...valid, user_agent: "a".repeat(MAX_FORWARDED_USER_AGENT_LENGTH) }),
		).toBe(true);
		expect(
			ok({
				...valid,
				user_agent: "a".repeat(MAX_FORWARDED_USER_AGENT_LENGTH + 1),
			}),
		).toBe(false);
		expect(ok({ ...valid, user_agent: "a\u0000" })).toBe(false);
	});

	it("takes the marker of the site's own traffic as the browser's event takes it (#114)", () => {
		expect(ok({ ...valid, marker: "e2e-run" })).toBe(true);
		// Any text, as on the browser's event, so a wrong value matches no rule
		// and never refuses the report.
		expect(ok({ ...valid, marker: "a marker with spaces" })).toBe(true);
		expect(ok({ ...valid, marker: 5 })).toBe(false);
		expect(pageRequestSchema.parse({ ...valid, marker: "e2e" }).marker).toBe(
			"e2e",
		);
	});

	it("takes consent and gpc as booleans only", () => {
		expect(ok({ ...valid, consent: "yes" })).toBe(false);
		expect(ok({ ...valid, gpc: 1 })).toBe(false);
	});

	it("drops a key it does not know, so a client time is never read", () => {
		const parsed = pageRequestSchema.parse({
			...valid,
			time: "2026-12-10T00:00:00Z",
		});
		expect(parsed).not.toHaveProperty("time");
	});
});
