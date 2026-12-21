import type { BotThresholds } from "@folkstats/core";

/** Session scoring v1 (#113). Change the version with a sentence or a rule. */
export const VERSION = 1;
export const RULES = {
	speed: 60,
	regular: 12,
	breadth: 32,
	script_free: 12,
	burst: 8,
} as const;
export const REASONS = {
	automation: "The browser reported automation or named HeadlessChrome.",
	speed: "The visitor opened many pages in a minute.",
	regular: "Page views arrived at a steady interval.",
	breadth:
		"The visitor opened many different paths in fifteen seconds without revisiting one.",
	script_free:
		"Only server page requests arrived on a site where the tracker has run.",
	burst: "This visitor ID started many sessions in ten minutes.",
};
export type Reason = keyof typeof REASONS;
export interface Evidence {
	automation: number;
	/** Recent page views, oldest first. Clean paths only. */
	pages: { at: number; path: string | null }[];
	sessions: number;
	requestsOnly: boolean;
	runsScript: boolean;
}

export function judge(e: Evidence, thresholds: BotThresholds): Reason[] {
	const t = { ...RULES, ...thresholds };
	const signs: Reason[] = [];
	const { pages } = e;
	const span = (n: number, ms: number) =>
		pages.length >= n &&
		(pages.at(-1)?.at ?? 0) - (pages.at(-n)?.at ?? 0) <= ms;
	// Correlated browser flags count as one sign, even together.
	if (e.automation) signs.push("automation");
	if (span(t.speed, 60_000)) signs.push("speed");
	const sample = pages.slice(-t.regular);
	const gaps = sample
		.slice(1)
		.map((page, i) => page.at - (sample[i]?.at ?? page.at));
	if (
		sample.length === t.regular &&
		Math.min(...gaps) >= 250 &&
		Math.max(...gaps) <= 10000 &&
		Math.max(...gaps) - Math.min(...gaps) <= 25
	)
		signs.push("regular");
	const paths = new Set(pages.slice(-t.breadth).map((p) => p.path));
	if (span(t.breadth, 15000) && !paths.has(null) && paths.size === t.breadth)
		signs.push("breadth");
	if (e.requestsOnly && e.runsScript && pages.length >= t.script_free)
		signs.push("script_free");
	if (e.sessions >= t.burst) signs.push("burst");
	return signs.length >= 2 ? signs : [];
}

export function sentences(keys: string[]): string[] {
	const held = new Set(keys);
	return Object.entries(REASONS).flatMap(([key, message]) =>
		held.has(key) ? [message] : [],
	);
}
