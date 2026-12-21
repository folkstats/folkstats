import { BlockList } from "node:net";
import {
	asciiLower,
	foldUserAgent,
	hasWord,
	type MatchWork,
	parseProxyEntry,
	type TrafficRule,
} from "@folkstats/core";

/**
 * Matches a browser event against a site's traffic rules (#114) and gives
 * the name of the first matching public rule, or null.
 *
 * Every input is written by whoever sent the request, so each matcher is
 * plain comparison and nothing else.
 * - A user agent token uses the matcher of the declared bots (#57), through
 *   `foldUserAgent` and `hasWord`: the first 512 characters, ASCII lower case,
 *   word boundaries, `indexOf`, no regular expression.
 * - An address or a range is checked with `node:net`'s `BlockList` against the
 *   client address that ingest read after the trusted proxies (#37). The
 *   address is a local value of the caller. It is never kept here.
 * - A marker is compared exactly with the rule's, case included. A marker of
 *   any other shape matches nothing.
 *
 * The rules come from the site's settings, which the schema in
 * `packages/core/src/site.ts` checked before they were stored.
 */

/** What a rule is matched on. Local values of ingest, never kept. */
export interface TrafficRequest {
	userAgent: string | null | undefined;
	/** The client address in its one spelling, or the empty string for none. */
	address: string;
	/** The marker the browser event carried, or undefined. */
	marker: string | undefined;
}

type Compiled =
	| { name: string; type: "user_agent"; token: string }
	| { name: string; type: "address"; list: BlockList }
	| { name: string; type: "marker"; marker: string };

/**
 * The compiled rules of each site (review of #114). A site is read afresh
 * for every event, so a cache keyed on the object it returns would never
 * hit. This one is keyed on the site's id and holds a copy of the rules it
 * was compiled from. A request whose rules are the same, field by field,
 * reuses the compiled set, which costs a comparison of a few strings for each
 * rule. Rules that differ, after a change, compile again and replace the
 * entry. One compiled set for each site, so no site's rules reach another.
 * The cache holds at most `MAX_CACHED_SITES` sites and forgets the oldest.
 */
export const MAX_CACHED_SITES = 10_000;

interface CacheEntry {
	rules: readonly TrafficRule[];
	compiled: readonly Compiled[];
}

const bySite = new Map<string, CacheEntry>();

/** How many times rules were compiled, for a test. */
export const compileStats = { compiles: 0 };

const sameRule = (a: TrafficRule, b: TrafficRule) =>
	a.name === b.name &&
	a.action === b.action &&
	a.user_agent === b.user_agent &&
	a.address === b.address &&
	a.marker === b.marker &&
	a.server_marker === b.server_marker;

function sameRules(
	a: readonly TrafficRule[],
	b: readonly TrafficRule[],
): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (!sameRule(a[i] as TrafficRule, b[i] as TrafficRule)) return false;
	}
	return true;
}

function compiledFor(
	siteId: string,
	rules: readonly TrafficRule[],
): readonly Compiled[] {
	const found = bySite.get(siteId);
	if (found !== undefined && sameRules(found.rules, rules))
		return found.compiled;
	const entry = {
		rules: rules.map((rule) => ({ ...rule })),
		compiled: compile(rules),
	};
	bySite.delete(siteId);
	if (bySite.size >= MAX_CACHED_SITES) {
		const oldest = bySite.keys().next().value;
		if (oldest !== undefined) bySite.delete(oldest);
	}
	bySite.set(siteId, entry);
	return entry.compiled;
}

function compile(rules: readonly TrafficRule[]): readonly Compiled[] {
	compileStats.compiles++;
	const out: Compiled[] = [];
	for (const rule of rules) {
		if (rule.user_agent !== undefined) {
			out.push({
				name: rule.name,
				type: "user_agent",
				token: asciiLower(rule.user_agent),
			});
		} else if (rule.address !== undefined) {
			const entry = parseProxyEntry(rule.address);
			// The schema refused a rule whose address cannot be read, so this
			// skips only a stored value that something else wrote.
			if (entry === null) continue;
			const list = new BlockList();
			const family = entry.family === 4 ? "ipv4" : "ipv6";
			if (entry.prefix === null) list.addAddress(entry.address, family);
			else list.addSubnet(entry.address, entry.prefix, family);
			out.push({ name: rule.name, type: "address", list });
		} else if (rule.marker !== undefined) {
			out.push({ name: rule.name, type: "marker", marker: rule.marker });
		}
	}
	return out;
}

export function matchTrafficRule(
	siteId: string,
	rules: readonly TrafficRule[],
	request: TrafficRequest,
	work?: MatchWork,
): string | null {
	if (rules.length === 0) return null;
	// Folded once, and only when a user agent rule is reached.
	let folded: string | null | undefined;
	const family = request.address.includes(":") ? "ipv6" : "ipv4";
	for (const rule of compiledFor(siteId, rules)) {
		switch (rule.type) {
			case "user_agent":
				if (folded === undefined) folded = foldUserAgent(request.userAgent);
				if (folded !== null && hasWord(folded, rule.token, work)) {
					return rule.name;
				}
				break;
			case "address":
				if (
					request.address !== "" &&
					rule.list.check(request.address, family)
				) {
					return rule.name;
				}
				break;
			case "marker":
				if (request.marker === rule.marker) return rule.name;
				break;
		}
	}
	return null;
}

/** Never let a public value promote a visit, even with malformed stored rules. */
export function publicRule(
	siteId: string,
	rules: readonly TrafficRule[],
	request: TrafficRequest,
) {
	const name = matchTrafficRule(siteId, rules, request);
	if (name === null) return null;
	const rule = rules.find((r) => r.name === name);
	if (!rule || rule.server_marker !== undefined) return null;
	const { action } = rule;
	if (
		action === "internal" ||
		action === "bot" ||
		(action === "crawler" && rule.marker === undefined)
	)
		return { name, action };
	return null;
}

/** Server events have a separate marker namespace, checked only after authentication. */
export function serverRule(
	rules: readonly TrafficRule[],
	marker: string | undefined,
) {
	return marker === undefined
		? undefined
		: rules.find((r) => r.server_marker === marker);
}
