import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { VISITOR_ID_BYTES, visitorHash } from "./visitor-id.js";

const salt = randomBytes(32);
const site = "7d6c1c1e-0000-4000-8000-000000000001";
const otherSite = "7d6c1c1e-0000-4000-8000-000000000002";
const agent = "Mozilla/5.0 (test)";

describe("the visitor hash", () => {
	it("gives 16 bytes", () => {
		expect(visitorHash(salt, site, "203.0.113.5", agent)).toHaveLength(
			VISITOR_ID_BYTES,
		);
	});

	it("gives the same id for the same salt, site, address and agent", () => {
		expect(
			visitorHash(salt, site, "203.0.113.5", agent).equals(
				visitorHash(Buffer.from(salt), site, "203.0.113.5", agent),
			),
		).toBe(true);
	});

	it("gives another id for another day's salt, site, address or agent", () => {
		const base = visitorHash(salt, site, "203.0.113.5", agent);
		const others = [
			visitorHash(randomBytes(32), site, "203.0.113.5", agent),
			visitorHash(salt, otherSite, "203.0.113.5", agent),
			visitorHash(salt, site, "203.0.113.6", agent),
			visitorHash(salt, site, "203.0.113.5", `${agent} `),
		];
		for (const other of others) expect(other.equals(base)).toBe(false);
	});

	it("does not let inputs run together", () => {
		// Without a length in front, these pairs hash the same bytes.
		const a = visitorHash(salt, "ab", "c", "d");
		const b = visitorHash(salt, "a", "bc", "d");
		const c = visitorHash(salt, "a", "b", "cd");
		expect(a.equals(b)).toBe(false);
		expect(b.equals(c)).toBe(false);
		expect(a.equals(c)).toBe(false);
		expect(
			visitorHash(salt, site, "", "x").equals(visitorHash(salt, site, "x", "")),
		).toBe(false);
	});

	it("treats a missing agent as the empty string", () => {
		expect(visitorHash(salt, site, "203.0.113.5", "")).toHaveLength(16);
	});
});
