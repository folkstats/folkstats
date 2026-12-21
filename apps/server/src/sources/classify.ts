import { MAX_PARAM_VALUE_LENGTH } from "@folkstats/core";
import type { Channel } from "./channels.js";
import { type HostRule, RULES, type SourceRules } from "./rules.js";

/**
 * The classifier of #43. One pure function. It reads the rules in `rules.ts`
 * and nothing else, and the order of the rules is written in that file's
 * header. Nothing a visitor sent is ever used as a pattern, a key or markup.
 * A host or a value is compared with the rules as text, and one that matches
 * nothing is returned as it came, as text.
 */

/** The longest host name there is. A longer one is not a host. */
export const MAX_HOST_LENGTH = 253;
/** The longest `source` that is stored. It is a host or a campaign value. */
export const MAX_SOURCE_LENGTH = MAX_HOST_LENGTH;

export interface ClassifyInput {
	/** The cleaned referrer's host, or null for none. Any case, a trailing dot is fine. */
	referrerHost: string | null;
	/** The allowed parameters of the first event, as `cleanUrl` left them. */
	params: Readonly<Record<string, string>>;
	/** Whether a click id was on the landing address. Its value is never seen. */
	hasClickId: boolean;
	/** The host names of the event's own site and no other. */
	ownHosts: readonly string[];
}

export interface SourceLabel {
	channel: Channel;
	/** A display name from the rules, else the host or `utm_source` as text, else null. */
	source: string | null;
	/** Lower case, no trailing dot, at most 253 characters. Never a path or a query. */
	referrerHost: string | null;
	utmSource: string | null;
	utmMedium: string | null;
	utmCampaign: string | null;
	utmTerm: string | null;
	utmContent: string | null;
	rulesVersion: number;
}

// A country suffix after a family entry such as `google.*`. These are shapes.
const COUNTRY = /^[a-z]{2}$/;
const SECOND_LEVEL = new Set(["co", "com"]);

function normaliseHost(host: string | null): string | null {
	if (host === null) return null;
	const folded = host.toLowerCase().replace(/\.+$/, "");
	if (folded === "" || folded.length > MAX_HOST_LENGTH) return null;
	return folded;
}

/**
 * How well `host` matches `entry`, as the number of labels the entry has, or
 * 0 for no match. Whole labels only, counted from the right.
 */
export function matchHost(host: string, entry: string): number {
	const labels = host.split(".");
	if (entry.endsWith(".*")) {
		const prefix = entry.slice(0, -2).split(".");
		for (const suffixLength of [1, 2]) {
			const start = labels.length - suffixLength - prefix.length;
			if (start < 0) continue;
			if (prefix.some((label, i) => labels[start + i] !== label)) continue;
			const suffix = labels.slice(labels.length - suffixLength);
			const [first, second] = suffix as [string, string | undefined];
			const ok =
				suffixLength === 1
					? first === "com" || COUNTRY.test(first)
					: SECOND_LEVEL.has(first) &&
						second !== undefined &&
						COUNTRY.test(second);
			if (ok) return prefix.length + 1;
		}
		return 0;
	}
	const parts = entry.split(".");
	if (labels.length < parts.length) return 0;
	const offset = labels.length - parts.length;
	return parts.every((label, i) => labels[offset + i] === label)
		? parts.length
		: 0;
}

interface Compiled {
	paid: Set<string>;
	email: Set<string>;
	social: Set<string>;
	assistantSources: Map<string, string>;
	aiMarkers: SourceRules["aiMarkers"];
	hosts: { channel: Channel; rule: HostRule }[];
}

const compiled = new WeakMap<SourceRules, Compiled>();

function compile(rules: SourceRules): Compiled {
	let known = compiled.get(rules);
	if (known === undefined) {
		const channels = ["ai_assistant", "search", "social", "email"] as const;
		known = {
			paid: new Set(rules.paidMediums),
			email: new Set(rules.emailMediums),
			social: new Set(rules.socialMediums),
			assistantSources: new Map(
				rules.assistantSources.map((rule) => [rule.value, rule.source]),
			),
			aiMarkers: rules.aiMarkers,
			hosts: channels.flatMap((channel) =>
				rules.hosts[channel].map((rule) => ({ channel, rule })),
			),
		};
		compiled.set(rules, known);
	}
	return known;
}

/** The entry with the most labels that `host` matches, or null. */
function bestHost(
	host: string,
	hosts: Compiled["hosts"],
): { channel: Channel; rule: HostRule } | null {
	let best: { channel: Channel; rule: HostRule } | null = null;
	let bestScore = 0;
	for (const candidate of hosts) {
		const score = matchHost(host, candidate.rule.host);
		if (score > bestScore) {
			best = candidate;
			bestScore = score;
		}
	}
	return best;
}

/**
 * True for a host that is one of the site's host names or a subdomain of one.
 * The one exception to "as listed" is `www`. A site that lists `www.example.com`
 * owns `example.com` itself, but not its other subdomains.
 */
function isOwnHost(host: string, ownHosts: readonly string[]): boolean {
	const names = ownHosts
		.map((name) => normaliseHost(name))
		.filter((name): name is string => name !== null);
	const tree = new Set(names);
	const exact = new Set(names.map((name) => name.replace(/^www\./, "")));
	if (exact.has(host)) return true;
	const labels = host.split(".");
	for (let i = 0; i < labels.length; i++) {
		if (tree.has(labels.slice(i).join("."))) return true;
	}
	return false;
}

/** A parameter's text, or null when it is missing or empty. */
function field(params: Readonly<Record<string, string>>, name: string) {
	if (!Object.hasOwn(params, name)) return null;
	const value = params[name]?.slice(0, MAX_PARAM_VALUE_LENGTH);
	return value === undefined || value.trim() === "" ? null : value;
}

const comparable = (value: string | null) =>
	value?.trim().toLowerCase() ?? null;

export function classifySource(
	input: ClassifyInput,
	rules: SourceRules = RULES,
): SourceLabel {
	const set = compile(rules);
	const host = normaliseHost(input.referrerHost);
	const utmSource = field(input.params, "utm_source");
	const utmMedium = field(input.params, "utm_medium");
	const medium = comparable(utmMedium);
	const sourceKey = comparable(utmSource);

	const own = host !== null && isOwnHost(host, input.ownHosts);
	const hostMatch = host === null ? null : bestHost(host, set.hosts);
	// A referrer on the site itself says nothing about where the visit began.
	const external = host !== null && !own ? host : null;
	const externalName =
		hostMatch !== null && !own ? hostMatch.rule.source : null;
	const namedByLabel = utmSource ?? externalName ?? external;

	const decide = (): { channel: Channel; source: string | null } => {
		// 1. A click id, or a paid medium.
		if (input.hasClickId || (medium !== null && set.paid.has(medium))) {
			return { channel: "paid", source: namedByLabel };
		}
		// 2. A medium that names Email or Social.
		if (medium !== null && set.email.has(medium)) {
			return { channel: "email", source: namedByLabel };
		}
		if (medium !== null && set.social.has(medium)) {
			return { channel: "social", source: namedByLabel };
		}
		// 3. An AI assistant, by the host and then by utm_source.
		if (hostMatch?.channel === "ai_assistant") {
			return { channel: "ai_assistant", source: hostMatch.rule.source };
		}
		const assistant =
			sourceKey === null ? undefined : set.assistantSources.get(sourceKey);
		if (assistant !== undefined) {
			return { channel: "ai_assistant", source: assistant };
		}
		// 3a. A marker a vendor documents, with that vendor's search referrer.
		if (hostMatch?.channel === "search" && !own) {
			for (const marker of set.aiMarkers) {
				if (
					hostMatch.rule.source === marker.referrerSource &&
					Object.hasOwn(input.params, marker.param) &&
					input.params[marker.param] === marker.value
				) {
					return { channel: "ai_assistant", source: marker.source };
				}
			}
		}
		// 4. A search, social or webmail host.
		if (hostMatch !== null) {
			return { channel: hostMatch.channel, source: hostMatch.rule.source };
		}
		// 5 and 6. The site's own hosts are not a referral. Any other is.
		if (external !== null) return { channel: "referral", source: external };
		// 7. A utm_source and nothing else.
		if (utmSource !== null) return { channel: "referral", source: utmSource };
		// 8. Nothing.
		return { channel: "direct", source: null };
	};

	const { channel, source } = decide();
	return {
		channel,
		source: source === null ? null : source.slice(0, MAX_SOURCE_LENGTH),
		referrerHost: host,
		utmSource,
		utmMedium,
		utmCampaign: field(input.params, "utm_campaign"),
		utmTerm: field(input.params, "utm_term"),
		utmContent: field(input.params, "utm_content"),
		rulesVersion: rules.version,
	};
}
