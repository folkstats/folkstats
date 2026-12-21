import { describe, expect, it } from "vitest";
import { missingBots } from "./compare.js";

/**
 * `pnpm bots:compare` (#57), on fixtures in the shape of the two upstream
 * lists. No network. The command itself only adds the two reads.
 */

describe("the comparison with the upstream lists (#57)", () => {
	it("names an upstream bot whose example is a person to the rules file, and nothing the file names", () => {
		const crawlers = [
			{
				pattern: "Googlebot\\/",
				instances: [
					"Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
				],
				tags: ["search-engine"],
			},
			{
				pattern: "NewCrawler",
				instances: ["NewCrawler/1.0 (+https://new.example/bot)"],
				tags: ["search-engine"],
			},
			// A pattern that would backtrack without bound is never run.
			{ pattern: "(a+)+$", instances: [`${"a".repeat(40)}!`] },
			{ pattern: "NoExamples" },
			"not an entry",
			null,
		];
		const aiRobots = {
			GPTBot: { operator: "OpenAI" },
			ClaudeBot: { operator: "Anthropic" },
			NewAIBot: { operator: "Someone" },
		};
		expect(missingBots(crawlers, aiRobots)).toEqual([
			{
				source: "crawler-user-agents",
				text: "NewCrawler/1.0 (+https://new.example/bot)",
				tags: ["search-engine"],
			},
			{ source: "crawler-user-agents", text: `${"a".repeat(40)}!`, tags: [] },
			{ source: "ai.robots.txt", text: "NewAIBot", tags: ["ai"] },
		]);
	});

	it("reads lists of the wrong shape as empty", () => {
		expect(missingBots({}, [])).toEqual([]);
		expect(missingBots(null, "x")).toEqual([]);
	});
});
