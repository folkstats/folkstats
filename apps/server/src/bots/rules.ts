/**
 * The rules that name a declared bot (#57). This file is data. The code that
 * reads it is `classify.ts`. A user agent is written by whoever sends the
 * request, so it is only ever searched for the literal tokens below. No
 * pattern from a request or from an outside list is ever run.
 *
 * WHAT A RULE IS. A bot's name, its group and one or more tokens. The name
 * and the group are what is stored and shown, and they come from here and
 * never from the request. A token matches a user agent when it appears in
 * it, compared in ASCII lower case, with no letter or digit right before it
 * when it starts with one, and none right after it when it ends with one.
 * So `GPTBot` matches `compatible; GPTBot/1.2;` and does not match `XGPTBot`
 * or `GPTBots`, and `(Mastodon/` matches `(Mastodon/4.2.1;`. Of all the
 * tokens that match, the one that starts first in the user agent wins, and
 * the longer token wins a tie. So `TelegramBot (like TwitterBot)` is TelegramBot.
 *
 * AN EMPTY USER AGENT. The issue says that an empty user agent is a declared
 * bot and is never treated as a person. A browser always sends one, so an
 * event with none, or with only spaces and tabs, was written by hand. It gets
 * the name `EMPTY_USER_AGENT` in the group `empty`. That rule has no token.
 *
 * UNKNOWN STAYS A PERSON. A user agent that matches no token is a person
 * here. A wrong label hides a real visitor from every report, so a token is
 * only added when it is the bot's own product token and no mainstream
 * browser or in-app browser carries it. Short and common words are left out
 * on purpose, even where an outside list has them (`Code`, `Cursor`, `Dot`,
 * `Spider`, `Operator`, `Muse`), and so is `WhatsApp`, whose link preview
 * token was not shown to be absent from every in-app browser. A bot whose
 * name is also the name of an app or a company is matched by a more specific
 * shape of its own user agent: `(Mastodon/` and not `Mastodon`, `FeedlyBot`
 * and `feedly.com/fetcher` and not `Feedly`, `embed.ly` and not `Embedly`,
 * `diffbot.com` and not `Diffbot` (review of #57). A web view whose user
 * agent ends with such an app's name stays a person. `YouBot` keeps its name,
 * which ends in `Bot` and is no app's name. Tools that are
 * not crawlers, such as curl, HTTP libraries and headless browsers, are not
 * here. They belong to the traffic rules of #114 and the scoring of #113. A
 * bot that does not say what it is, or that copies a browser's user agent, is
 * a person to this file. `rules.test.ts` holds a positive case for every rule
 * and runs the current user agents of the main browsers against the whole
 * file.
 *
 * VERSION. The counts do not store the version, but the answer of
 * `GET /v1/sites/{id}/bots` says which version is running. Any change to the
 * data below changes `version`. A test (`rules.test.ts`) holds the digest of
 * this data and fails when the data changed and the version did not.
 *
 * WHERE THE NAMES COME FROM, both read on 2026-12-10 (checked 2026-12-10).
 *
 *   monperrus/crawler-user-agents   https://github.com/monperrus/crawler-user-agents
 *     MIT licence, commit 9bb63c8927da01eea29e3ee0c75f9289e7dfaaad of
 *     2026-12-06. One JSON file of 1520 regular expressions with example
 *     user agents and tags. Used to choose which bots to list and to read
 *     the form of their user agents. No pattern is copied or run.
 *   ai-robots-txt/ai.robots.txt     https://github.com/ai-robots-txt/ai.robots.txt
 *     MIT licence, commit 4e3d7fe6fe16d17911467881244250f34585732a of
 *     2026-12-07. A JSON file of 213 names of AI crawlers and agents with
 *     their operators. Used to choose the AI group.
 *
 * This file takes only the names of bots from them, and no pattern. Many of
 * the example user agents in `rules.test.ts` are copied from the examples of
 * crawler-user-agents under its MIT licence, and that file carries the
 * attribution. `pnpm bots:compare` prints the names the two lists hold that
 * this file does not, so a person can review them and add each with a test.
 * It never writes a rule.
 *
 * ALTERNATE FORMS (#234, checked 2026-12-17). Keep the literal matcher.
 *   Feedly confirms the poller at https://feedly.com/poller.html. A list
 *   dated 2025-03-21 shows the poller.html URL in the user agent:
 *   https://boston.conman.org/2025/03/21.4
 *   https://udger.com/resources/ua-list/bot-detail?bot=Feedly lists
 *   FeedlyApp/1.0 with its domain, last seen 2023-05-02. Only that full
 *   form is confirmed. A bare FeedlyApp/1.0 could be an app.
 *   https://github.com/mastodon/mastodon/blob/v4.5.0/lib/mastodon/version.rb
 *   puts the version before the HTTP library. Use only the observed
 *   Mastodon/4.3.8 (http.rb/ and Mastodon/4.7.6 (http.rb/ prefixes from
 *   https://uatracer.com/traces?asn=51167 (2026-11-29) and
 *   https://uatracer.com/traces?asn=6939 (2026-12-01) respectively.
 *   Leave out Mastodon/4.2.1 (http.rb/ because that release uses the
 *   reverse order, already covered by (Mastodon/:
 *   https://github.com/mastodon/mastodon/blob/v4.2.1/lib/mastodon/version.rb
 *   Neither vendor form nor these observations confirm (compatible; Mastodon/.
 *   Bare Diffbot/0.1 is unconfirmed. The crawler-user-agents example at
 *   the commit above also carries diffbot.com, already covered.
 *
 * WHAT THE GROUPS MEAN.
 *   search    a search engine's crawler
 *   ai        an AI company's crawler, or a fetcher that reads a page for
 *             an assistant or an agent
 *   preview   a fetcher that makes the preview of a shared link
 *   seo       a crawler of an SEO or backlink tool
 *   monitor   an uptime or performance monitor
 *   archive   a web archive
 *   feed      a feed reader
 *   ads       an advertising network's crawler
 *   empty     the request had no user agent
 */

export const BOT_GROUPS = [
	"search",
	"ai",
	"preview",
	"seo",
	"monitor",
	"archive",
	"feed",
	"ads",
	"empty",
] as const;

export type BotGroup = (typeof BOT_GROUPS)[number];

export interface BotRule {
	/** The name stored and shown. Never text from a request. */
	name: string;
	group: Exclude<BotGroup, "empty">;
	/** Literal tokens, compared in ASCII lower case on word boundaries. */
	tokens: readonly string[];
}

export interface BotRules {
	version: number;
	rules: readonly BotRule[];
}

/** The name of a request with no user agent. */
export const EMPTY_USER_AGENT = "(empty user agent)";

export const BOT_RULES: BotRules = {
	version: 3,
	rules: [
		// Search engines.
		{ name: "Googlebot", group: "search", tokens: ["Googlebot"] },
		{
			name: "Google-InspectionTool",
			group: "search",
			tokens: ["Google-InspectionTool"],
		},
		{ name: "GoogleOther", group: "search", tokens: ["GoogleOther"] },
		{ name: "Storebot-Google", group: "search", tokens: ["Storebot-Google"] },
		{ name: "Bingbot", group: "search", tokens: ["bingbot", "msnbot"] },
		{ name: "Yahoo Slurp", group: "search", tokens: ["Yahoo! Slurp"] },
		{ name: "DuckDuckBot", group: "search", tokens: ["DuckDuckBot"] },
		{ name: "Baiduspider", group: "search", tokens: ["Baiduspider"] },
		{ name: "YandexBot", group: "search", tokens: ["yandex.com/bots"] },
		{ name: "SeznamBot", group: "search", tokens: ["SeznamBot"] },
		{
			name: "Sogou",
			group: "search",
			tokens: [
				"Sogou web spider",
				"Sogou inst spider",
				"Sogou News Spider",
				"Sogou Pic Spider",
			],
		},
		{ name: "Applebot", group: "search", tokens: ["Applebot"] },
		{ name: "PetalBot", group: "search", tokens: ["PetalBot"] },
		{ name: "MojeekBot", group: "search", tokens: ["MojeekBot"] },
		{ name: "Qwantbot", group: "search", tokens: ["Qwantbot", "Qwantify"] },
		{ name: "coccocbot", group: "search", tokens: ["coccocbot"] },
		{ name: "360Spider", group: "search", tokens: ["360Spider"] },
		{ name: "YisouSpider", group: "search", tokens: ["YisouSpider"] },
		// AI crawlers, and fetchers for assistants and agents.
		{ name: "GPTBot", group: "ai", tokens: ["GPTBot"] },
		{ name: "ChatGPT-User", group: "ai", tokens: ["ChatGPT-User"] },
		{ name: "OAI-SearchBot", group: "ai", tokens: ["OAI-SearchBot"] },
		{ name: "ClaudeBot", group: "ai", tokens: ["ClaudeBot"] },
		{ name: "Claude-User", group: "ai", tokens: ["Claude-User"] },
		{ name: "Claude-SearchBot", group: "ai", tokens: ["Claude-SearchBot"] },
		{ name: "anthropic-ai", group: "ai", tokens: ["anthropic-ai"] },
		{ name: "PerplexityBot", group: "ai", tokens: ["PerplexityBot"] },
		{ name: "Perplexity-User", group: "ai", tokens: ["Perplexity-User"] },
		{ name: "CCBot", group: "ai", tokens: ["CCBot"] },
		{ name: "Amazonbot", group: "ai", tokens: ["Amazonbot"] },
		{ name: "Bytespider", group: "ai", tokens: ["Bytespider"] },
		{ name: "TikTokSpider", group: "ai", tokens: ["TikTokSpider"] },
		{
			name: "meta-externalagent",
			group: "ai",
			tokens: ["meta-externalagent"],
		},
		{
			name: "meta-externalfetcher",
			group: "ai",
			tokens: ["meta-externalfetcher"],
		},
		{ name: "FacebookBot", group: "ai", tokens: ["FacebookBot"] },
		{ name: "DuckAssistBot", group: "ai", tokens: ["DuckAssistBot"] },
		{ name: "MistralAI-User", group: "ai", tokens: ["MistralAI-User"] },
		{ name: "cohere-ai", group: "ai", tokens: ["cohere-ai"] },
		{ name: "YouBot", group: "ai", tokens: ["YouBot"] },
		{ name: "AI2Bot", group: "ai", tokens: ["AI2Bot"] },
		{ name: "Diffbot", group: "ai", tokens: ["diffbot.com"] },
		{ name: "Timpibot", group: "ai", tokens: ["Timpibot"] },
		// Link previews.
		{
			name: "facebookexternalhit",
			group: "preview",
			tokens: ["facebookexternalhit", "Facebot"],
		},
		{ name: "Twitterbot", group: "preview", tokens: ["Twitterbot"] },
		{ name: "LinkedInBot", group: "preview", tokens: ["LinkedInBot"] },
		{
			name: "Slackbot",
			group: "preview",
			tokens: ["Slackbot", "Slack-ImgProxy"],
		},
		{ name: "Discordbot", group: "preview", tokens: ["Discordbot"] },
		{ name: "TelegramBot", group: "preview", tokens: ["TelegramBot"] },
		{ name: "redditbot", group: "preview", tokens: ["redditbot"] },
		{ name: "Pinterestbot", group: "preview", tokens: ["Pinterestbot"] },
		{ name: "SkypeUriPreview", group: "preview", tokens: ["SkypeUriPreview"] },
		{ name: "vkShare", group: "preview", tokens: ["vkShare"] },
		{ name: "Embedly", group: "preview", tokens: ["embed.ly"] },
		{
			name: "Mastodon",
			group: "preview",
			tokens: [
				"(Mastodon/",
				"Mastodon/4.3.8 (http.rb/",
				"Mastodon/4.7.6 (http.rb/",
			],
		},
		{ name: "BingPreview", group: "preview", tokens: ["BingPreview"] },
		// SEO and backlink tools.
		{
			name: "AhrefsBot",
			group: "seo",
			tokens: ["AhrefsBot", "AhrefsSiteAudit"],
		},
		{ name: "SemrushBot", group: "seo", tokens: ["SemrushBot"] },
		{ name: "MJ12bot", group: "seo", tokens: ["MJ12bot"] },
		{ name: "DotBot", group: "seo", tokens: ["DotBot"] },
		{ name: "BLEXBot", group: "seo", tokens: ["BLEXBot"] },
		{ name: "rogerbot", group: "seo", tokens: ["rogerbot"] },
		{
			name: "Screaming Frog SEO Spider",
			group: "seo",
			tokens: ["Screaming Frog SEO Spider"],
		},
		{ name: "DataForSeoBot", group: "seo", tokens: ["DataForSeoBot"] },
		{ name: "serpstatbot", group: "seo", tokens: ["serpstatbot"] },
		{ name: "Barkrowler", group: "seo", tokens: ["Barkrowler"] },
		// Monitors.
		{ name: "UptimeRobot", group: "monitor", tokens: ["UptimeRobot"] },
		{ name: "Pingdom", group: "monitor", tokens: ["pingdom.com"] },
		{ name: "StatusCake", group: "monitor", tokens: ["StatusCake"] },
		{ name: "Site24x7", group: "monitor", tokens: ["Site24x7"] },
		{
			name: "Better Uptime Bot",
			group: "monitor",
			tokens: ["Better Uptime Bot"],
		},
		{
			name: "Datadog Synthetics",
			group: "monitor",
			tokens: ["DatadogSynthetics"],
		},
		{ name: "Uptime Kuma", group: "monitor", tokens: ["Uptime-Kuma"] },
		// Web archives.
		{ name: "Internet Archive", group: "archive", tokens: ["archive.org_bot"] },
		{ name: "ia_archiver", group: "archive", tokens: ["ia_archiver"] },
		{ name: "Heritrix", group: "archive", tokens: ["heritrix"] },
		// Feed readers.
		{
			name: "Feedly",
			group: "feed",
			tokens: [
				"FeedlyBot",
				"feedly.com/fetcher",
				"feedly.com/poller.html",
				"FeedlyApp/1.0 (http://www.feedly.com)",
			],
		},
		{
			name: "Feedfetcher-Google",
			group: "feed",
			tokens: ["Feedfetcher-Google"],
		},
		// Advertising.
		{ name: "AdsBot-Google", group: "ads", tokens: ["AdsBot-Google"] },
		{
			name: "Mediapartners-Google",
			group: "ads",
			tokens: ["Mediapartners-Google"],
		},
	],
};
