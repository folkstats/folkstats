import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BROWSERS } from "../testing/browser-user-agents.js";
import {
	classifyUserAgent,
	MAX_USER_AGENT_LENGTH,
	type MatchWork,
} from "./classify.js";
import {
	BOT_GROUPS,
	BOT_RULES,
	type BotRules,
	EMPTY_USER_AGENT,
} from "./rules.js";

/**
 * The declared bots of #57. Every rule has a user agent that it names, and a
 * rule or a token that is taken out of the file makes one of those fail, so
 * no rule is here without a test that can see it go. The current user agents
 * of the main browsers, and the in-app browsers of the large apps, are run
 * against the whole file and must stay a person, because a wrong label hides
 * a real visitor from every report.
 *
 * Where each user agent comes from. The bots' come from the examples of
 * monperrus/crawler-user-agents at commit 9bb63c8 (read 2026-12-10), or are
 * written in the form the vendor documents where that list has none
 * (ClaudeBot, SemrushBot, Barkrowler, the Internet Archive). The browsers'
 * are written in the form each browser sends in late 2026, with versions
 * that are examples, and are assumptions about the exact digits.
 * The Feedly and Mastodon additions for #234 follow the dated sources in
 * rules.ts. Subscriber counts and example server hostnames are synthetic.
 *
 * Attribution. The example user agents taken from crawler-user-agents are
 * Copyright (c) the crawler-user-agents contributors, under the MIT licence,
 * https://github.com/monperrus/crawler-user-agents/blob/master/LICENSE.
 */

const POSITIVE: Record<string, readonly string[]> = {
	Googlebot: [
		"Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
		"Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.7499.40 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
		"Googlebot-Image/1.0",
		"Googlebot-Video/1.0",
	],
	"Google-InspectionTool": [
		"Mozilla/5.0 (compatible; Google-InspectionTool/1.0)",
	],
	GoogleOther: ["GoogleOther", "GoogleOther-Image/1.0"],
	"Storebot-Google": [
		"Mozilla/5.0 (X11; Linux x86_64; Storebot-Google/1.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/79.0.3945.88 Safari/537.36",
	],
	Bingbot: [
		"Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)",
		"msnbot/2.0b (+http://search.msn.com/msnbot.htm)",
	],
	"Yahoo Slurp": [
		"Mozilla/5.0 (compatible; Yahoo! Slurp; http://help.yahoo.com/help/us/ysearch/slurp)",
	],
	DuckDuckBot: ["DuckDuckBot/1.1; (+http://duckduckgo.com/duckduckbot.html)"],
	Baiduspider: [
		"Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)",
	],
	YandexBot: [
		"Mozilla/5.0 (compatible; YandexBot/3.0; +http://yandex.com/bots)",
		"Mozilla/5.0 (compatible; YandexImages/3.0; +http://yandex.com/bots)",
	],
	SeznamBot: [
		"Mozilla/5.0 (compatible; SeznamBot/4.0; +https://o-seznam.cz/napoveda/vyhledavani/en/seznambot-crawler/)",
	],
	Sogou: [
		"Sogou web spider/4.0(+http://www.sogou.com/docs/help/webmasters.htm#07)",
		"Sogou inst spider/4.0(+http://www.sogou.com/docs/help/webmasters.htm#07)",
		"Sogou News Spider/4.0(+http://www.sogou.com/docs/help/webmasters.htm#07)",
		"Sogou Pic Spider/3.0(+http://www.sogou.com/docs/help/webmasters.htm#07)",
	],
	Applebot: [
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)",
	],
	PetalBot: [
		"Mozilla/5.0 (Linux; Android 7.0;) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; PetalBot;+https://webmaster.petalsearch.com/site/petalbot)",
	],
	MojeekBot: [
		"Mozilla/5.0 (compatible; MojeekBot/0.11; +https://www.mojeek.com/bot.html)",
	],
	Qwantbot: [
		"Mozilla/5.0 (compatible; Qwantbot/1.0_12345; +https://help.qwant.com/bot/)",
		"Mozilla/5.0 (compatible; Qwantify/2.4w; +https://www.qwant.com/)/2.4w",
	],
	coccocbot: [
		"Mozilla/5.0 (compatible; coccocbot-web/1.0; +http://help.coccoc.com/searchengine)",
		"coccocbot-image/1.0",
	],
	"360Spider": [
		"Mozilla/5.0 (Windows NT 6.1) AppleWebKit/537.1 (KHTML, like Gecko) Chrome/21.0.1180.89 Safari/537.1; 360Spider",
	],
	YisouSpider: [
		"Mozilla/5.0 (Windows NT 6.1; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/69.0.3497.81 YisouSpider/5.0 Safari/537.36",
	],
	GPTBot: [
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.3; +https://openai.com/gptbot)",
	],
	"ChatGPT-User": [
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot",
	],
	"OAI-SearchBot": [
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.3; +https://openai.com/searchbot",
	],
	ClaudeBot: [
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)",
	],
	"Claude-User": [
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +Claude-User@anthropic.com)",
		"Claude-User (claude-code/2.1.86; +https://support.anthropic.com/)",
	],
	"Claude-SearchBot": [
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-SearchBot/1.0; +https://www.anthropic.com)",
	],
	"anthropic-ai": ["anthropic-ai"],
	PerplexityBot: [
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)",
	],
	"Perplexity-User": [
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)",
	],
	CCBot: ["CCBot/2.0 (https://commoncrawl.org/faq/)"],
	Amazonbot: [
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Amazonbot/0.1; +https://developer.amazon.com/support/amazonbot) Chrome/119.0.6045.214 Safari/537.36",
	],
	Bytespider: [
		"Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; Bytespider; spider-feedback@bytedance.com)",
	],
	TikTokSpider: [
		"Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; TikTokSpider; ttspider-feedback@tiktok.com)",
	],
	"meta-externalagent": [
		"meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)",
	],
	"meta-externalfetcher": [
		"meta-externalfetcher/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)",
	],
	FacebookBot: [
		"Mozilla/5.0 (compatible; FacebookBot/1.0; +https://developers.facebook.com/docs/sharing/webmasters/facebookbot/)",
	],
	DuckAssistBot: [
		"DuckAssistBot/1.2; (+http://duckduckgo.com/duckassistbot.html)",
	],
	"MistralAI-User": [
		"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; MistralAI-User/1.0; +https://docs.mistral.ai/robots)",
	],
	"cohere-ai": ["cohere-ai"],
	YouBot: ["YouBot (+http://www.you.com)"],
	AI2Bot: [
		"Mozilla/5.0 (compatible) AI2Bot (+https://www.allenai.org/crawler)",
	],
	Diffbot: [
		"Mozilla/5.0 (Windows; U; Windows NT 5.1; en-US; rv:1.9.1.2) Gecko/20090729 Firefox/3.5.2 (.NET CLR 3.5.30729; Diffbot/0.1; +http://www.diffbot.com)",
	],
	Timpibot: ["Mozilla/5.0 (compatible; Timpibot/0.9; +http://www.timpi.io)"],
	facebookexternalhit: [
		"facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
		"Facebot/1.0",
	],
	Twitterbot: ["Twitterbot/1.0"],
	LinkedInBot: [
		"LinkedInBot/1.0 (compatible; Mozilla/5.0; Apache-HttpClient +http://www.linkedin.com)",
	],
	Slackbot: [
		"Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)",
		"Slack-ImgProxy (+https://api.slack.com/robots)",
	],
	Discordbot: [
		"Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)",
	],
	TelegramBot: ["TelegramBot (like TwitterBot)"],
	redditbot: [
		"Mozilla/5.0 (compatible; redditbot/1.0; +http://www.reddit.com/feedback)",
	],
	Pinterestbot: [
		"Mozilla/5.0 (compatible; Pinterestbot/1.0; +http://www.pinterest.com/bot.html)",
	],
	SkypeUriPreview: [
		"Mozilla/5.0 (Windows NT 6.1; WOW64) SkypeUriPreview Preview/0.5",
	],
	vkShare: ["Mozilla/5.0 (compatible; vkShare; +http://vk.com/dev/Share)"],
	Embedly: ["Mozilla/5.0 (compatible; Embedly/0.2; +http://support.embed.ly/)"],
	Mastodon: [
		"http.rb/5.1.1 (Mastodon/4.2.1; +https://mastodon.example/)",
		"Mastodon/4.3.8 (http.rb/5.2.0; +https://mastodon.example/) Bot",
		"Mastodon/4.7.6 (http.rb/5.3.1; +https://mastodon.example/) Bot",
	],
	BingPreview: [
		"Mozilla/5.0 (Windows NT 6.1; WOW64) AppleWebKit/534+ (KHTML, like Gecko) BingPreview/1.0b",
	],
	AhrefsBot: [
		"Mozilla/5.0 (compatible; AhrefsBot/7.0; +http://ahrefs.com/robot/)",
		"Mozilla/5.0 (compatible; AhrefsSiteAudit/6.1; +http://ahrefs.com/robot/)",
	],
	SemrushBot: [
		"Mozilla/5.0 (compatible; SemrushBot/7~bl; +http://www.semrush.com/bot.html)",
	],
	MJ12bot: ["Mozilla/5.0 (compatible; MJ12bot/v1.4.8; http://mj12bot.com/)"],
	DotBot: [
		"Mozilla/5.0 (compatible; DotBot/1.2; +https://opensiteexplorer.org/dotbot; help@moz.com)",
	],
	BLEXBot: [
		"Mozilla/5.0 (compatible; BLEXBot/1.0; +http://webmeup-crawler.com/)",
	],
	rogerbot: [
		"rogerbot/1.2 (https://moz.com/help/guides/moz-procedures/what-is-rogerbot, rogerbot-crawler+aardwolf-production-crawler-01@moz.com)",
	],
	"Screaming Frog SEO Spider": ["Screaming Frog SEO Spider/21.0"],
	DataForSeoBot: [
		"Mozilla/5.0 (compatible; DataForSeoBot/1.0; +https://dataforseo.com/dataforseo-bot)",
	],
	serpstatbot: [
		"serpstatbot/2.1 (advanced backlink tracking bot; https://serpstatbot.com/; abuse@serpstatbot.com)",
	],
	Barkrowler: [
		"Mozilla/5.0 (compatible; Barkrowler/0.9; +https://babbar.tech/crawler)",
	],
	UptimeRobot: [
		"Mozilla/5.0+(compatible; UptimeRobot/2.0; http://www.uptimerobot.com/)",
	],
	Pingdom: [
		"Pingdom.com_bot_version_1.4_(http://www.pingdom.com/)",
		"Mozilla/5.0 (compatible; pingbot/2.0; +http://www.pingdom.com/)",
	],
	StatusCake: ["StatusCake_Uptime_Checker/1.0"],
	Site24x7: ["Site24x7"],
	"Better Uptime Bot": [
		"Better Uptime Bot Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/74.0.3729.169 Safari/537.36",
	],
	"Datadog Synthetics": [
		"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.7204.168 Safari/537.36 DatadogSynthetics",
	],
	"Uptime Kuma": ["Uptime-Kuma/1.23.16"],
	"Internet Archive": [
		"Mozilla/5.0 (compatible; archive.org_bot +http://archive.org/details/archive.org_bot)",
	],
	ia_archiver: [
		"ia_archiver (+http://www.alexa.com/site/help/webmasters; crawler@alexa.com)",
	],
	Heritrix: ["Mozilla/5.0 (compatible; heritrix/3.4.0 +https://example.org)"],
	Feedly: [
		"Feedly/1.0 (+http://www.feedly.com/fetcher.html; like FeedFetcher-Google)",
		"FeedlyBot/1.0 (http://feedly.com)",
		"FeedlyBot/1.0",
		"Feedly/1.0 (+https://feedly.com/poller.html; 2 subscribers; )",
		"FeedlyApp/1.0 (http://www.feedly.com)",
	],
	"Feedfetcher-Google": [
		"FeedFetcher-Google; (+http://www.google.com/feedfetcher.html)",
	],
	"AdsBot-Google": [
		"AdsBot-Google (+http://www.google.com/adsbot.html)",
		"Mozilla/5.0 (Linux; Android 5.0; SM-G920A) AppleWebKit (KHTML, like Gecko) Chrome Mobile Safari (compatible; AdsBot-Google-Mobile; +http://www.google.com/mobile/adsbot.html)",
	],
	"Mediapartners-Google": ["Mediapartners-Google"],
};

/** A bot's name written inside another word, which is not that bot. */
const NEAR_MISSES: readonly string[] = [
	"Mozilla/5.0 (compatible; XGooglebot/2.1)",
	"Mozilla/5.0 (compatible; GooglebotX/2.1)",
	"Mozilla/5.0 (compatible; NotGPTBots/1.0)",
	"Mozilla/5.0 (compatible; MyClaudeBotClone/1.0)",
	"Mozilla/5.0 (compatible; Googlebot2/1.0)",
	"Mozilla/5.0 (compatible; CCBotanist/1.0)",
	"Mozilla/5.0 Feedlyish/1.0",
	// The alternate forms in #234 require evidence beyond an app name.
	"Feedly/1.0 (+https://notfeedly.com/poller.html; 2 subscribers; )",
	"Feedly/1.0 (+https://feedly.com/poller.htmlx)",
	"Mozilla/5.0 Mobile FeedlyApp/1.0",
	"FeedlyApp/1.0 (http://www.feedly.com.example)",
	"FeedlyApp/1.0",
	"Mozilla/5.0 Mobile Mastodon/4.3.8",
	"OtherMastodon/4.7.6 (http.rb/5.3.1; +https://other.example/) Bot",
	"Mastodon/4.2.1 (http.rb/5.1.1; +https://mastodon.example/)",
	"Mozilla/5.0 (compatible; Mastodon/4.7.6)",
	"Diffbot/0.1",
	"Mozilla/5.0 Mastodonte/2.0",
	// A browser or web view whose user agent ends with the name of an app
	// that shares a name with a bot is a person (review of #57). No real case
	// is known, and unknown stays a person.
	"Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Mastodon/2025.05",
	"Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Feedly/2025.1",
	"Mozilla/5.0 (Linux; Android 15; Pixel 9; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/143.0.0.0 Mobile Safari/537.36 Embedly/2.0",
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Diffbot/1.0",
	// Lookalike letters from other scripts are not the token.
	"Mozilla/5.0 (compatible; Googlebоt/2.1)",
	"Mozilla/5.0 (compatible; Gοoglebot/2.1)",
	// Control characters in a browser's user agent.
	"Mozilla/5.0\u0000(Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
	"Mozilla/5.0 (Windows NT 10.0)\u0007\u001b[31m Chrome/143.0.0.0",
];

const tokenCount = (rules: BotRules) =>
	rules.rules.reduce((sum, rule) => sum + rule.tokens.length, 0);

describe("the declared bots (#57)", () => {
	it("names every positive user agent with its rule, in its group", () => {
		for (const rule of BOT_RULES.rules) {
			const cases = POSITIVE[rule.name];
			expect(cases, `no positive case for ${rule.name}`).toBeDefined();
			for (const userAgent of cases ?? []) {
				expect(classifyUserAgent(userAgent), userAgent).toEqual({
					name: rule.name,
					group: rule.group,
				});
			}
		}
		// And no case is left for a rule that is gone.
		expect(Object.keys(POSITIVE).sort()).toEqual(
			BOT_RULES.rules.map((rule) => rule.name).sort(),
		);
	});

	it("loses a case when its rule is taken out, for every rule", () => {
		for (const rule of BOT_RULES.rules) {
			const without: BotRules = {
				...BOT_RULES,
				rules: BOT_RULES.rules.filter((other) => other !== rule),
			};
			const lost = (POSITIVE[rule.name] ?? []).some(
				(userAgent) =>
					classifyUserAgent(userAgent, without)?.name !== rule.name,
			);
			expect(lost, `${rule.name} is not needed by any case`).toBe(true);
		}
	});

	it("loses a case when one token is taken out, for every token", () => {
		for (const rule of BOT_RULES.rules) {
			for (const token of rule.tokens) {
				const without: BotRules = {
					...BOT_RULES,
					rules: BOT_RULES.rules.map((other) =>
						other === rule
							? { ...other, tokens: other.tokens.filter((t) => t !== token) }
							: other,
					),
				};
				const changed = (POSITIVE[rule.name] ?? []).some(
					(userAgent) =>
						classifyUserAgent(userAgent, without)?.name !== rule.name,
				);
				expect(changed, `${rule.name}: ${token} is not needed`).toBe(true);
			}
		}
	});

	it("matches every product token outside a URL in one of its cases, so no case passes by a domain alone", () => {
		// A token that is a domain, such as `pingdom.com`, is meant to match in a
		// URL. Every other token must match the bot's own product token.
		const withoutUrls = (userAgent: string) =>
			userAgent
				.replace(/https?:\/\/[^\s;)]*/g, " ")
				.replace(/[^\s;(+]+@[^\s;)]+/g, " ")
				.replace(
					/[a-z0-9-]+(\.[a-z0-9-]+)*\.(com|org|net|io|ai|ly|cz|tech|example)\b[^\s;)]*/gi,
					" ",
				);
		for (const rule of BOT_RULES.rules) {
			for (const token of rule.tokens) {
				if (/\.[a-z]/i.test(token)) continue;
				const only: BotRules = {
					version: 0,
					rules: [{ ...rule, tokens: [token] }],
				};
				const seen = (POSITIVE[rule.name] ?? []).some(
					(userAgent) =>
						classifyUserAgent(withoutUrls(userAgent), only)?.name === rule.name,
				);
				expect(seen, `${rule.name}: ${token} matches only inside a URL`).toBe(
					true,
				);
			}
		}
	});

	it("keeps every browser a person, against the whole file", () => {
		for (const userAgent of BROWSERS) {
			expect(classifyUserAgent(userAgent), userAgent).toBeNull();
		}
	});

	it("keeps a bot's name inside another word a person", () => {
		for (const userAgent of NEAR_MISSES) {
			expect(classifyUserAgent(userAgent), userAgent).toBeNull();
		}
	});

	it("names an empty, blank or missing user agent, which is never a person", () => {
		for (const userAgent of [null, undefined, "", " ", "\t", "  \t  "]) {
			expect(classifyUserAgent(userAgent)).toEqual({
				name: EMPTY_USER_AGENT,
				group: "empty",
			});
		}
	});

	it("reads a token in any case and next to any character that is not a letter or digit", () => {
		expect(
			classifyUserAgent("mozilla/5.0 (compatible; GOOGLEBOT/2.1)"),
		).toEqual({ name: "Googlebot", group: "search" });
		expect(classifyUserAgent("\u0001gptbot\u0002")).toEqual({
			name: "GPTBot",
			group: "ai",
		});
	});

	it("takes the token that starts first, and the longer one on a tie", () => {
		expect(classifyUserAgent("TelegramBot (like TwitterBot)")?.name).toBe(
			"TelegramBot",
		);
		expect(classifyUserAgent("Twitterbot/1.0 TelegramBot")?.name).toBe(
			"Twitterbot",
		);
		const tie: BotRules = {
			version: 0,
			rules: [
				{ name: "Short", group: "seo", tokens: ["Abcde"] },
				{ name: "Long", group: "seo", tokens: ["Abcde-Fgh"] },
			],
		};
		expect(classifyUserAgent("x Abcde-Fgh/1.0", tie)?.name).toBe("Long");
	});

	it("reads only the first part of a long user agent", () => {
		const padding = "a ".repeat(MAX_USER_AGENT_LENGTH);
		expect(classifyUserAgent(`${padding}Googlebot/2.1`)).toBeNull();
		const within = " ".repeat(MAX_USER_AGENT_LENGTH - "Googlebot".length);
		expect(classifyUserAgent(`${within}Googlebot`)?.name).toBe("Googlebot");
		// A browser padded far past the cap is still a person.
		expect(
			classifyUserAgent(`${BROWSERS[0]} ${"x".repeat(1_000_000)}`),
		).toBeNull();
	});

	it("bounds its work on a hostile user agent by the tokens and the cap", () => {
		const bound = tokenCount(BOT_RULES) * (MAX_USER_AGENT_LENGTH + 1);
		const hostile = [
			"a".repeat(1_000_000),
			"Googlebot".repeat(100_000),
			"googlebotgooglebot-".repeat(50_000),
			"(".repeat(200_000),
			"Mozilla/5.0 ".repeat(100_000),
			"bot".repeat(300_000),
			"\u0000".repeat(100_000),
		];
		for (const userAgent of hostile) {
			const work: MatchWork = { steps: 0 };
			classifyUserAgent(userAgent, BOT_RULES, work);
			expect(work.steps).toBeGreaterThan(0);
			expect(work.steps).toBeLessThanOrEqual(bound);
		}
	});
});

describe("the rules file", () => {
	it("has unique names and tokens, each long enough to mean something", () => {
		const names = BOT_RULES.rules.map((rule) => rule.name);
		expect(new Set(names).size).toBe(names.length);
		const tokens = BOT_RULES.rules.flatMap((rule) =>
			rule.tokens.map((token) => token.toLowerCase()),
		);
		expect(new Set(tokens).size).toBe(tokens.length);
		for (const rule of BOT_RULES.rules) {
			expect(rule.tokens.length).toBeGreaterThan(0);
			expect(BOT_GROUPS).toContain(rule.group);
			expect(rule.name).toMatch(/^[\x20-\x7e]{1,64}$/);
			for (const token of rule.tokens) {
				expect(token.length, token).toBeGreaterThanOrEqual(5);
				expect(token, token).toBe(token.trim());
				expect(token, token).toMatch(/^[\x20-\x7e]+$/);
			}
		}
		expect(names).not.toContain(EMPTY_USER_AGENT);
	});

	it("has an AI group", () => {
		expect(
			BOT_RULES.rules.filter((rule) => rule.group === "ai").length,
		).toBeGreaterThan(10);
	});
});

/**
 * The version guard, as for the source rules of #43. The digest is of the
 * rules' content without the version, so a change to the data that leaves the
 * version alone fails here until a person writes the new pair. It runs on
 * every change to the file, and goes stale only if `BotRules` gains a field
 * outside `rules`.
 */
const PINNED = {
	version: 3,
	digest: "838e40754a5f5dfe339b6ba9ebb45368ac3310503baeaea23d1713ff5df6deb2",
};

describe("the version of the rules", () => {
	it("is pinned beside the digest of the content", () => {
		const { version: _version, ...content } = BOT_RULES;
		const digest = createHash("sha256")
			.update(JSON.stringify(content))
			.digest("hex");
		expect(
			digest,
			"The rules changed. Bump `version` in rules.ts, then pin the new version and this digest.",
		).toBe(PINNED.digest);
		expect(BOT_RULES.version).toBe(PINNED.version);
	});
});
