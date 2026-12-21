import {
	asciiLower,
	firstWordAt,
	isBlankUserAgent,
	MAX_USER_AGENT_LENGTH,
	type MatchWork,
} from "@folkstats/core";
import {
	BOT_RULES,
	type BotGroup,
	type BotRules,
	EMPTY_USER_AGENT,
} from "./rules.js";

/**
 * Names a declared bot from a user agent (#57), or says it is a person.
 *
 * One function for every collection path. The browser path of ingest calls
 * it now, and the script-free path of #89 calls it when it lands. It returns
 * a name and a group from the rules file, never anything from the user agent
 * itself, and null for everything that matches no rule, because unknown stays
 * a person.
 *
 * A user agent is written by a stranger, so the match is plain text and
 * nothing else. The user agent is cut to `MAX_USER_AGENT_LENGTH` characters,
 * folded to lower case in ASCII only (a letter from another script stays
 * itself and matches nothing), and searched with `indexOf` for each token,
 * with a word boundary on each side of a token that has a letter or a digit
 * there.
 * No regular expression runs on it. Each token is searched at most once for
 * each position of the cut string, so the work is bounded by the number of
 * tokens times the cap, whatever the user agent holds. `MatchWork` counts it,
 * so a test can bound it without a clock. The matcher itself is in
 * `packages/core/src/user-agent.ts`, which the traffic rules of #114 share.
 */

export interface DeclaredBot {
	name: string;
	group: BotGroup;
}

interface CompiledToken {
	token: string;
	rule: DeclaredBot;
}

const compiled = new WeakMap<BotRules, readonly CompiledToken[]>();

function compile(rules: BotRules): readonly CompiledToken[] {
	const found = compiled.get(rules);
	if (found !== undefined) return found;
	const tokens = rules.rules.flatMap((rule) =>
		rule.tokens.map((token) => ({
			token: asciiLower(token),
			rule: { name: rule.name, group: rule.group },
		})),
	);
	compiled.set(rules, tokens);
	return tokens;
}

export { MAX_USER_AGENT_LENGTH, type MatchWork };

export function classifyUserAgent(
	userAgent: string | null | undefined,
	rules: BotRules = BOT_RULES,
	work?: MatchWork,
): DeclaredBot | null {
	const cut = (userAgent ?? "").slice(0, MAX_USER_AGENT_LENGTH);
	if (isBlankUserAgent(cut)) {
		if (work !== undefined) work.steps++;
		return { name: EMPTY_USER_AGENT, group: "empty" };
	}
	const text = asciiLower(cut);
	let best: { at: number; length: number; rule: DeclaredBot } | null = null;
	for (const { token, rule } of compile(rules)) {
		const at = firstWordAt(text, token, work);
		if (at < 0) continue;
		if (
			best === null ||
			at < best.at ||
			(at === best.at && token.length > best.length)
		) {
			best = { at, length: token.length, rule };
		}
	}
	return best === null ? null : { ...best.rule };
}
