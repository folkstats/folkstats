import { describe, expect, it } from "vitest";
import { dashboardPolicy, makeNonce } from "./csp.js";

const NONCE = "AAAAAAAAAAAAAAAAAAAAAAAA";

describe("the dashboard's content security policy", () => {
	it("is exactly this text", () => {
		expect(dashboardPolicy(NONCE)).toBe(
			[
				"default-src 'self'",
				`script-src 'self' 'nonce-${NONCE}'`,
				"style-src 'self'",
				"img-src 'self'",
				"font-src 'self'",
				"connect-src 'self'",
				"object-src 'none'",
				"base-uri 'none'",
				"frame-ancestors 'none'",
				"form-action 'self'",
			].join("; "),
		);
	});

	it("never lets scripts run inline or from a string, and names no other host", () => {
		const policy = dashboardPolicy(NONCE);
		const script = policy.split("; ").find((d) => d.startsWith("script-src"));
		expect(script).not.toContain("unsafe-inline");
		expect(script).not.toContain("unsafe-eval");
		expect(script).not.toContain("strict-dynamic");
		expect(policy).not.toContain("unsafe");
		expect(policy).not.toMatch(/https?:|\*|data:|blob:|upgrade-insecure/);
	});

	it("takes only a nonce that a random source would make", () => {
		for (const bad of [
			"",
			"short",
			"has space AAAAAAAAAAAAAAAA",
			"a'; script-src *; x='AAAAAAAAAAAA",
			"AAAAAAAAAAAAAAAAAAAAAAAA\r\nSet-Cookie: x=1",
		]) {
			expect(() => dashboardPolicy(bad), bad).toThrow();
		}
	});

	it("makes a long, new nonce each time, in the characters a policy allows", () => {
		const seen = new Set<string>();
		for (let i = 0; i < 200; i++) {
			const nonce = makeNonce();
			expect(nonce).toMatch(/^[A-Za-z0-9+/]{24}$/);
			seen.add(nonce);
		}
		expect(seen.size).toBe(200);
	});
});
