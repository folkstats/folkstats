import type { TrafficRule } from "@folkstats/core";
import { describe, expect, it } from "vitest";
import { MAX_USER_AGENT_LENGTH, type MatchWork } from "../bots/classify.js";
import { BROWSERS } from "../testing/browser-user-agents.js";
import {
	compileStats,
	matchTrafficRule,
	type TrafficRequest,
} from "./match.js";

/**
 * The matchers of the traffic rules (#114). Each type has a positive case and
 * near misses that must match nothing, and the worked example of the docs is
 * run against the current user agents of the main browsers, which must match
 * nothing either. A rule that matches nothing leaves an event as it was, so
 * unknown stays a person.
 */

const CHROME = BROWSERS[0] as string;
const SITE = "00000000-0000-4000-8000-0000000000d1";
const OTHER = "00000000-0000-4000-8000-0000000000d2";

const ask = (request: Partial<TrafficRequest>): TrafficRequest => ({
	userAgent: CHROME,
	address: "192.0.2.10",
	marker: undefined,
	...request,
});

const ua = (name: string, token: string): TrafficRule => ({
	name,
	action: "internal",
	user_agent: token,
});
const range = (name: string, address: string): TrafficRule => ({
	name,
	action: "internal",
	address,
});
const mark = (name: string, marker: string): TrafficRule => ({
	name,
	action: "internal",
	marker,
});

describe("a rule on a user agent token (#114)", () => {
	const rules = [ua("pinger", "molted-pinger")];

	it("matches the token as a word, in any ASCII case", () => {
		for (const userAgent of [
			"molted-pinger/1.0",
			"Molted-Pinger/2.3 (+https://example.test/pinger)",
			"Mozilla/5.0 (compatible; MOLTED-PINGER; +https://example.test)",
			"molted-pinger",
		]) {
			expect(matchTrafficRule(SITE, rules, ask({ userAgent }))).toBe("pinger");
		}
	});

	it("matches nothing for a near miss, an empty user agent or none", () => {
		for (const userAgent of [
			"xmolted-pinger/1.0",
			"molted-pingers/1.0",
			"molted_pinger/1.0",
			"molted pinger/1.0",
			"molted-pinge",
			// A lookalike letter from another script.
			"molted-pіnger/1.0",
			"",
			"   ",
			null,
			undefined,
		]) {
			expect(matchTrafficRule(SITE, rules, ask({ userAgent }))).toBeNull();
		}
	});

	it("leaves the current user agents of the main browsers alone", () => {
		const example = [
			ua("pinger", "molted-pinger"),
			ua("load", "k6"),
			ua("monitor", "Better Uptime Bot"),
		];
		for (const userAgent of BROWSERS) {
			expect(matchTrafficRule(SITE, example, ask({ userAgent }))).toBeNull();
		}
	});

	it("reads only the first characters of the user agent, with bounded work", () => {
		const late = `${"a ".repeat(MAX_USER_AGENT_LENGTH)}molted-pinger`;
		expect(matchTrafficRule(SITE, rules, ask({ userAgent: late }))).toBeNull();
		const work: MatchWork = { steps: 0 };
		const hostile = "molted-pingerx".repeat(100_000);
		expect(
			matchTrafficRule(SITE, rules, ask({ userAgent: hostile }), work),
		).toBeNull();
		expect(work.steps).toBeLessThanOrEqual(MAX_USER_AGENT_LENGTH + 1);
	});
});

describe("a rule on an address or a range (#114)", () => {
	const rules = [
		range("office", "203.0.113.0/24"),
		range("office-v6", "2001:db8:1::/48"),
		range("laptop", "198.51.100.7"),
	];

	it("matches an address inside a range, and a single address", () => {
		expect(matchTrafficRule(SITE, rules, ask({ address: "203.0.113.0" }))).toBe(
			"office",
		);
		expect(
			matchTrafficRule(SITE, rules, ask({ address: "203.0.113.255" })),
		).toBe("office");
		expect(
			matchTrafficRule(SITE, rules, ask({ address: "2001:db8:1:ffff::9" })),
		).toBe("office-v6");
		expect(
			matchTrafficRule(SITE, rules, ask({ address: "198.51.100.7" })),
		).toBe("laptop");
	});

	it("matches nothing for the address next to a range, another family or none", () => {
		for (const address of [
			"203.0.112.255",
			"203.0.114.0",
			"2001:db8:2::1",
			"2001:db8::1",
			"198.51.100.8",
			"198.51.100.6",
			"",
			"not an address",
		]) {
			expect(matchTrafficRule(SITE, rules, ask({ address }))).toBeNull();
		}
	});

	it("matches a stored range written in another spelling", () => {
		const spelled = [range("v6", "2001:DB8:0001:0000::/48")];
		expect(
			matchTrafficRule(SITE, spelled, ask({ address: "2001:db8:1::5" })),
		).toBe("v6");
	});
});

describe("a rule on a marker (#114)", () => {
	const rules = [mark("e2e", "e2e_Run-1")];

	it("matches the marker exactly", () => {
		expect(matchTrafficRule(SITE, rules, ask({ marker: "e2e_Run-1" }))).toBe(
			"e2e",
		);
	});

	it("matches nothing for another case, a prefix, a longer one or none", () => {
		for (const marker of [
			"e2e_run-1",
			"e2e_Run-",
			"e2e_Run-11",
			" e2e_Run-1",
			"",
			undefined,
			`e2e_Run-1${"x".repeat(100)}`,
		]) {
			expect(matchTrafficRule(SITE, rules, ask({ marker }))).toBeNull();
		}
	});
});

describe("the rules together (#114)", () => {
	it("give the first rule in the list that matches", () => {
		const rules = [
			mark("first", "m"),
			range("second", "192.0.2.0/24"),
			ua("third", "molted-pinger"),
		];
		expect(
			matchTrafficRule(
				SITE,
				rules,
				ask({ marker: "m", userAgent: "molted-pinger/1" }),
			),
		).toBe("first");
		expect(
			matchTrafficRule(SITE, rules, ask({ userAgent: "molted-pinger/1" })),
		).toBe("second");
		expect(
			matchTrafficRule(
				SITE,
				rules,
				ask({ userAgent: "molted-pinger/1", address: "198.51.100.1" }),
			),
		).toBe("third");
	});

	it("give nothing when there are no rules", () => {
		expect(
			matchTrafficRule(
				SITE,
				[],
				ask({ marker: "m", userAgent: "molted-pinger" }),
			),
		).toBeNull();
	});
});

describe("the compiled rules of a site (#114, review)", () => {
	const fresh = (): TrafficRule[] => [
		mark("e2e", "e2e"),
		range("office", "203.0.113.0/24"),
		ua("pinger", "molted-pinger"),
	];

	it("are compiled once, and a second request with a fresh copy of the same rules compiles nothing", () => {
		const site = "00000000-0000-4000-8000-0000000000e1";
		matchTrafficRule(site, fresh(), ask({}));
		const before = compileStats.compiles;
		for (let i = 0; i < 5; i++) {
			expect(
				matchTrafficRule(site, fresh(), ask({ address: "203.0.113.4" })),
			).toBe("office");
		}
		expect(compileStats.compiles).toBe(before);
	});

	it("take a change of the rules at once", () => {
		const site = "00000000-0000-4000-8000-0000000000e2";
		expect(matchTrafficRule(site, fresh(), ask({ marker: "e2e" }))).toBe("e2e");
		const changed = [mark("e2e", "e2e-2"), ...fresh().slice(1)];
		expect(matchTrafficRule(site, changed, ask({ marker: "e2e" }))).toBeNull();
		expect(matchTrafficRule(site, changed, ask({ marker: "e2e-2" }))).toBe(
			"e2e",
		);
		const moved = [range("office", "198.51.100.0/24")];
		expect(
			matchTrafficRule(site, moved, ask({ address: "203.0.113.4" })),
		).toBeNull();
	});

	it("are one set for each site, so a site's rules never reach another", () => {
		expect(matchTrafficRule(SITE, fresh(), ask({ marker: "e2e" }))).toBe("e2e");
		expect(
			matchTrafficRule(OTHER, [mark("other", "m")], ask({ marker: "e2e" })),
		).toBeNull();
		expect(matchTrafficRule(SITE, fresh(), ask({ marker: "m" }))).toBeNull();
	});
});
