import { createHash } from "node:crypto";
import { GOOGLE_AI_MARKER } from "@folkstats/core";
import { describe, expect, it } from "vitest";
import { CHANNELS } from "./channels.js";
import { classifySource, matchHost } from "./classify.js";
import { RULES, type SourceRules } from "./rules.js";

/**
 * The version guard of #43. Every session is labelled with the version of the
 * rules that labelled it, so a rule that changes without a new version would
 * leave two meanings under one number. The digest below is of the rules'
 * content without the version. When the content changes the digest changes,
 * and this test fails until a person writes the new digest and the new version
 * here and in `rules.ts`, in one diff.
 *
 * It sees only the data in `RULES`. A comment edit changes nothing. It runs
 * on every change to the file, so its share of the real population is all of
 * it. It goes stale only if the shape of `SourceRules` gains a field that the
 * digest does not cover, and `digestOf` takes every field but the version.
 */
const PINNED = {
	version: 2,
	digest: "7139d11bff7f2b1906a0b728769ebda027de92281e49d1125c432a6f3a44faf7",
};

function digestOf(rules: SourceRules): string {
	const { version: _version, ...content } = rules;
	return createHash("sha256").update(JSON.stringify(content)).digest("hex");
}

describe("the version of the rules", () => {
	it("is pinned beside the digest of the content", () => {
		expect(
			digestOf(RULES),
			"The rules changed. Bump `version` in rules.ts, then pin the new version and this digest.",
		).toBe(PINNED.digest);
		expect(RULES.version).toBe(PINNED.version);
	});

	it("is a positive integer", () => {
		expect(Number.isInteger(RULES.version)).toBe(true);
		expect(RULES.version).toBeGreaterThanOrEqual(1);
	});
});

describe("the shape of the rules", () => {
	const entries = Object.entries(RULES.hosts).flatMap(([channel, rules]) =>
		rules.map((rule) => ({ channel, ...rule })),
	);

	it("has the four host groups named as stored channels", () => {
		for (const key of Object.keys(RULES.hosts)) {
			expect(CHANNELS as readonly string[]).toContain(key);
		}
	});

	it("writes every host in lower case, as labels, with no scheme, port or path", () => {
		for (const { host } of entries) {
			expect(host, host).toMatch(
				/^[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)*(\.\*)?$/,
			);
		}
	});

	it("lists no host twice", () => {
		const hosts = entries.map((entry) => entry.host);
		expect(new Set(hosts).size).toBe(hosts.length);
	});

	it("gives every entry a name for reports", () => {
		for (const { source } of entries) expect(source.trim()).not.toBe("");
	});

	it("is not shadowed, so every host entry classifies as itself", () => {
		for (const { channel, host, source } of entries) {
			const concrete = host.endsWith(".*") ? `${host.slice(0, -2)}.com` : host;
			const label = classifySource({
				referrerHost: concrete,
				params: {},
				hasClickId: false,
				ownHosts: [],
			});
			expect({ host, channel: label.channel, source: label.source }).toEqual({
				host,
				channel,
				source,
			});
		}
	});

	it("writes the mediums and utm_source values in lower case, with no repeats", () => {
		const lists = [
			RULES.paidMediums,
			RULES.emailMediums,
			RULES.socialMediums,
			RULES.assistantSources.map((rule) => rule.value),
		];
		for (const list of lists) {
			for (const value of list) expect(value).toBe(value.trim().toLowerCase());
			expect(new Set(list).size).toBe(list.length);
		}
		const mediums = [
			...RULES.paidMediums,
			...RULES.emailMediums,
			...RULES.socialMediums,
		];
		expect(new Set(mediums).size).toBe(mediums.length);
	});

	it("holds every assistant the research notes name by host", () => {
		const hosts = RULES.hosts.ai_assistant.map((rule) => rule.host);
		for (const host of [
			"chatgpt.com",
			"chat.openai.com",
			"perplexity.ai",
			"claude.ai",
			"gemini.google.com",
			"copilot.microsoft.com",
		]) {
			expect(hosts).toContain(host);
		}
	});

	it("has no utm_source rule for Perplexity or Claude, for which no parameter was found", () => {
		const values = RULES.assistantSources.map((rule) => rule.value);
		for (const value of values) {
			expect(value).not.toMatch(/perplexity|claude|pplx/);
		}
	});
});

describe("the markers of rule 3a", () => {
	it("holds the one marker that Google documents, as the cleaning keeps it", () => {
		expect(RULES.aiMarkers).toEqual([
			{
				param: GOOGLE_AI_MARKER.name,
				value: GOOGLE_AI_MARKER.value,
				source: "Google",
				referrerSource: "Google",
			},
		]);
	});

	it("names a search host entry as the referrer it needs", () => {
		for (const marker of RULES.aiMarkers) {
			expect(RULES.hosts.search.map((rule) => rule.source)).toContain(
				marker.referrerSource,
			);
		}
	});
});

describe("matching a host", () => {
	it("matches the host and its subdomains by whole labels", () => {
		expect(matchHost("example.com", "example.com")).toBe(2);
		expect(matchHost("a.b.example.com", "example.com")).toBe(2);
		expect(matchHost("notexample.com", "example.com")).toBe(0);
		expect(matchHost("example.com.evil.example", "example.com")).toBe(0);
		expect(matchHost("com", "example.com")).toBe(0);
	});

	it("matches a country family by shape and nothing longer", () => {
		expect(matchHost("google.com", "google.*")).toBe(2);
		expect(matchHost("www.google.de", "google.*")).toBe(2);
		expect(matchHost("google.co.uk", "google.*")).toBe(2);
		expect(matchHost("google.com.br", "google.*")).toBe(2);
		expect(matchHost("google.com.evil.example", "google.*")).toBe(0);
		expect(matchHost("google.evil", "google.*")).toBe(0);
		expect(matchHost("google.org.uk", "google.*")).toBe(0);
		expect(matchHost("notgoogle.com", "google.*")).toBe(0);
		expect(matchHost("google", "google.*")).toBe(0);
	});
});
