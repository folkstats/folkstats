/**
 * The stored counts of declared bots (#57). One row for each site, UTC day,
 * bot and path, with a count. The bot is a name from the rules file
 * (`bots/rules.ts`) and the path is the cleaned path an event would have
 * stored, or null for the bot's `other` row past the path cap. No user agent,
 * address, hash or visitor id is stored. See "Storage" in
 * docs/architecture.md.
 */

export interface BotCountRow {
	siteId: string;
	/** The UTC day, `YYYY-MM-DD`. */
	day: string;
	bot: string;
	/** Null for the paths past the cap and events with no page, counted together. */
	path: string | null;
	count: number;
}

export interface BotCountQuery {
	siteId: string;
	/** The first and the last UTC day, both included, `YYYY-MM-DD`. */
	from: string;
	to: string;
	/** Only this bot. */
	bot?: string;
	/** The most rows of `paths`. */
	pathLimit: number;
}

export interface BotCounts {
	/** By bot over the range, most first. */
	bots: { bot: string; count: number }[];
	/** By day and bot, oldest day first. */
	days: { day: string; bot: string; count: number }[];
	/** By bot and path over the range, most first, at most `pathLimit`. */
	paths: { bot: string; path: string | null; count: number }[];
	/** True when every bot and path of the range is in `paths`. */
	pathsComplete: boolean;
}

export interface BotCountStore {
	/**
	 * Adds each row's count to the stored count of its site, day, bot and path,
	 * in one statement. A row of a site that no longer exists is skipped. A
	 * path the store does not hold yet for its site, day and bot is counted in
	 * the `other` row once `pathCap` paths are held.
	 */
	addBotCounts(rows: BotCountRow[], pathCap: number): Promise<void>;
	listBotCounts(query: BotCountQuery): Promise<BotCounts>;
}
