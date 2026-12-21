/**
 * `pnpm bots:compare` (#57). Reads the two public lists of declared bots
 * over the network, from their default branches, and prints each upstream
 * entry that the rules file `apps/server/src/bots/rules.ts` calls a person,
 * one a line. It writes nothing and changes no rule, because each rule needs
 * review and a test. A development tool, not a product feature, so it lives
 * here and not in the server's build or its image. The comparison is
 * `apps/server/src/bots/compare.ts`, which the root command builds first.
 *
 * Every line printed is text from an outside list, so it is reduced to
 * printable ASCII and cut short before it reaches the terminal.
 */

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const SOURCES = {
	crawlers:
		"https://raw.githubusercontent.com/monperrus/crawler-user-agents/master/crawler-user-agents.json",
	aiRobots:
		"https://raw.githubusercontent.com/ai-robots-txt/ai.robots.txt/main/robots.json",
};

const MAX_BYTES = 8 * 1024 * 1024;

const dist = resolve(import.meta.dirname, "../../apps/server/dist/bots");
const { missingBots } = await import(
	pathToFileURL(resolve(dist, "compare.js")).href
);
const { BOT_RULES } = await import(
	pathToFileURL(resolve(dist, "rules.js")).href
);

async function read(url) {
	const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
	if (!res.ok) throw new Error(`The list answered ${res.status}.`);
	const text = await res.text();
	if (text.length > MAX_BYTES) throw new Error("The list is too large.");
	return JSON.parse(text);
}

const printable = (text) => text.replace(/[^\x20-\x7e]/g, "?").slice(0, 200);

async function main() {
	let crawlers;
	let aiRobots;
	try {
		crawlers = await read(SOURCES.crawlers);
		aiRobots = await read(SOURCES.aiRobots);
	} catch (error) {
		process.stderr.write(
			`${error instanceof Error ? printable(error.message) : "The lists could not be read."}\n`,
		);
		return 1;
	}
	const missing = missingBots(crawlers, aiRobots);
	process.stdout.write(
		`Rules version ${BOT_RULES.version}. ${missing.length} upstream entries are a person to the rules file.\n`,
	);
	for (const entry of missing) {
		const tags = entry.tags.length === 0 ? "" : ` [${entry.tags.join(",")}]`;
		process.stdout.write(
			`${entry.source}${printable(tags)}  ${printable(entry.text)}\n`,
		);
	}
	return 0;
}

process.exitCode = await main();
