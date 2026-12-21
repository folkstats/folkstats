import { classifyUserAgent } from "./classify.js";
import { BOT_RULES, type BotRules } from "./rules.js";

/**
 * What `pnpm bots:compare` prints (#57): the bots the two upstream lists name
 * that the rules file does not. It is how the file is kept up to date, and it
 * never writes a rule, because each rule is reviewed by a person and needs a
 * positive case and the browser cases in `rules.test.ts`.
 *
 * The lists are data. No pattern from them is ever run. An entry of
 * crawler-user-agents is missing when one of its example user agents is a
 * person to the rules file. An entry of ai.robots.txt is missing when its
 * name, read as a user agent, is a person to the rules file. Both are read
 * through `classifyUserAgent`, so only literal tokens are matched.
 */

/** An entry of the crawler-user-agents list, as far as it is read. */
export interface CrawlerEntry {
	pattern?: unknown;
	instances?: unknown;
	tags?: unknown;
}

export interface Missing {
	/** Where it is listed. */
	source: "crawler-user-agents" | "ai.robots.txt";
	/** The upstream name, or an example user agent, as text to review. */
	text: string;
	/** The upstream tags, when there are any. */
	tags: string[];
}

const strings = (value: unknown): string[] =>
	Array.isArray(value)
		? value.filter((item): item is string => typeof item === "string")
		: [];

export function missingBots(
	crawlers: unknown,
	aiRobots: unknown,
	rules: BotRules = BOT_RULES,
): Missing[] {
	const out: Missing[] = [];
	for (const entry of Array.isArray(crawlers) ? crawlers : []) {
		if (typeof entry !== "object" || entry === null) continue;
		const { instances, tags } = entry as CrawlerEntry;
		const examples = strings(instances);
		const person = examples.find(
			(example) => classifyUserAgent(example, rules) === null,
		);
		if (person === undefined) continue;
		out.push({
			source: "crawler-user-agents",
			text: person,
			tags: strings(tags),
		});
	}
	if (typeof aiRobots === "object" && aiRobots !== null) {
		for (const name of Object.keys(aiRobots)) {
			if (classifyUserAgent(name, rules) !== null) continue;
			out.push({ source: "ai.robots.txt", text: name, tags: ["ai"] });
		}
	}
	return out;
}
