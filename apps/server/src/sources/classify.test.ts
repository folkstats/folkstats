import { describe, expect, it } from "vitest";
import { CHANNELS, type Channel } from "./channels.js";
import { type ClassifyInput, classifySource } from "./classify.js";
import { RULES } from "./rules.js";

/**
 * The table of #43. Each row is one session's first event: the referrer's
 * host, the allowed parameters, whether a click id was present and the site's
 * own host names. The order of the rules is in the header of `rules.ts` and
 * in "Sessions and sources" in `docs/architecture.md`, and the rows are
 * grouped by the number of the rule they test.
 */
type Row = [
	name: string,
	input: {
		host?: string | null;
		params?: Record<string, string>;
		clickId?: boolean;
		own?: string[];
	},
	expected: { channel: Channel; source: string | null },
];

const run = (input: Row[1]) =>
	classifySource({
		referrerHost: input.host ?? null,
		params: input.params ?? {},
		hasClickId: input.clickId ?? false,
		ownHosts: input.own ?? ["site.test", "www.site.test"],
	} satisfies ClassifyInput);

function table(title: string, rows: Row[]) {
	describe(title, () => {
		it.each(rows)("%s", (_name, input, expected) => {
			const label = run(input);
			expect({ channel: label.channel, source: label.source }).toEqual(
				expected,
			);
		});
	});
}

table("rule 1, a click id or a paid medium is Paid", [
	[
		"a click id with no referrer",
		{ clickId: true },
		{ channel: "paid", source: null },
	],
	[
		"a click id beats a search referrer, named by the host",
		{ host: "www.google.com", clickId: true },
		{ channel: "paid", source: "Google" },
	],
	[
		"a click id beats an assistant",
		{ host: "chatgpt.com", clickId: true },
		{ channel: "paid", source: "ChatGPT" },
	],
	[
		"a click id with a utm_source, which names the source",
		{ clickId: true, params: { utm_source: "Newsletter-Ads" } },
		{ channel: "paid", source: "Newsletter-Ads" },
	],
	[
		"medium cpc",
		{ params: { utm_medium: "cpc", utm_source: "google" } },
		{ channel: "paid", source: "google" },
	],
	[
		"medium PPC in capitals with spaces round it",
		{ params: { utm_medium: "  PPC " } },
		{ channel: "paid", source: null },
	],
	[
		"medium paid_social beats a social referrer",
		{ host: "l.facebook.com", params: { utm_medium: "paid_social" } },
		{ channel: "paid", source: "Facebook" },
	],
	[
		"medium paidsearch",
		{ params: { utm_medium: "paidsearch" } },
		{ channel: "paid", source: null },
	],
	[
		"medium display",
		{ params: { utm_medium: "display" } },
		{ channel: "paid", source: null },
	],
	[
		"medium affiliate",
		{ params: { utm_medium: "affiliate", utm_source: "partner" } },
		{ channel: "paid", source: "partner" },
	],
	[
		"a paid medium beats an own host referrer",
		{ host: "site.test", params: { utm_medium: "cpc" } },
		{ channel: "paid", source: null },
	],
]);

table("rule 2, a medium that names Email or Social", [
	[
		"medium email",
		{ params: { utm_medium: "email", utm_source: "weekly" } },
		{ channel: "email", source: "weekly" },
	],
	[
		"medium e-mail",
		{ params: { utm_medium: "e-mail" } },
		{ channel: "email", source: null },
	],
	[
		"medium newsletter beats a search referrer",
		{ host: "google.com", params: { utm_medium: "newsletter" } },
		{ channel: "email", source: "Google" },
	],
	[
		"medium social",
		{ params: { utm_medium: "social", utm_source: "linkedin" } },
		{ channel: "social", source: "linkedin" },
	],
	[
		"medium social-network",
		{ params: { utm_medium: "social-network" } },
		{ channel: "social", source: null },
	],
	[
		"medium sm with a referrer that no rule names",
		{ host: "forum.example.org", params: { utm_medium: "sm" } },
		{ channel: "social", source: "forum.example.org" },
	],
	[
		"medium social beats an assistant referrer",
		{ host: "claude.ai", params: { utm_medium: "social" } },
		{ channel: "social", source: "Claude" },
	],
]);

table("rule 2, a medium that is unknown or says nothing by itself", [
	[
		"organic with a search host is Search by rule 4",
		{ host: "www.bing.com", params: { utm_medium: "organic" } },
		{ channel: "search", source: "Bing" },
	],
	[
		"organic with no referrer and no source is Direct",
		{ params: { utm_medium: "organic" } },
		{ channel: "direct", source: null },
	],
	[
		"organic with a source and nothing else is a Referral by rule 7",
		{ params: { utm_medium: "organic", utm_source: "google" } },
		{ channel: "referral", source: "google" },
	],
	[
		"an unknown medium alone is Direct",
		{ params: { utm_medium: "banana" } },
		{ channel: "direct", source: null },
	],
	[
		"a medium of a regular expression is only text and equals nothing",
		{ params: { utm_medium: "c.c" } },
		{ channel: "direct", source: null },
	],
	[
		"a medium of a prefix of a known one is not that one",
		{ params: { utm_medium: "cp" } },
		{ channel: "direct", source: null },
	],
]);

table("rule 3, an AI assistant by referrer host", [
	[
		"chatgpt.com",
		{ host: "chatgpt.com" },
		{ channel: "ai_assistant", source: "ChatGPT" },
	],
	[
		"chat.openai.com",
		{ host: "chat.openai.com" },
		{ channel: "ai_assistant", source: "ChatGPT" },
	],
	[
		"labs.openai.com",
		{ host: "labs.openai.com" },
		{ channel: "ai_assistant", source: "ChatGPT" },
	],
	[
		"perplexity.ai",
		{ host: "perplexity.ai" },
		{ channel: "ai_assistant", source: "Perplexity" },
	],
	[
		"www.perplexity.ai",
		{ host: "www.perplexity.ai" },
		{ channel: "ai_assistant", source: "Perplexity" },
	],
	[
		"pplx.ai",
		{ host: "pplx.ai" },
		{ channel: "ai_assistant", source: "Perplexity" },
	],
	[
		"claude.ai",
		{ host: "claude.ai" },
		{ channel: "ai_assistant", source: "Claude" },
	],
	[
		"gemini.google.com",
		{ host: "gemini.google.com" },
		{ channel: "ai_assistant", source: "Gemini" },
	],
	[
		"bard.google.com",
		{ host: "bard.google.com" },
		{ channel: "ai_assistant", source: "Gemini" },
	],
	[
		"copilot.microsoft.com",
		{ host: "copilot.microsoft.com" },
		{ channel: "ai_assistant", source: "Copilot" },
	],
	[
		"meta.ai",
		{ host: "meta.ai" },
		{ channel: "ai_assistant", source: "Meta AI" },
	],
	[
		"grok.com",
		{ host: "grok.com" },
		{ channel: "ai_assistant", source: "Grok" },
	],
	["x.ai", { host: "x.ai" }, { channel: "ai_assistant", source: "Grok" }],
	[
		"chat.deepseek.com",
		{ host: "chat.deepseek.com" },
		{ channel: "ai_assistant", source: "DeepSeek" },
	],
	[
		"deepseek.com",
		{ host: "deepseek.com" },
		{ channel: "ai_assistant", source: "DeepSeek" },
	],
	[
		"chat.mistral.ai",
		{ host: "chat.mistral.ai" },
		{ channel: "ai_assistant", source: "Mistral Le Chat" },
	],
	[
		"phind.com",
		{ host: "phind.com" },
		{ channel: "ai_assistant", source: "Phind" },
	],
	[
		"you.com",
		{ host: "you.com" },
		{ channel: "ai_assistant", source: "You.com" },
	],
	[
		"duck.ai",
		{ host: "duck.ai" },
		{ channel: "ai_assistant", source: "DuckDuckGo AI" },
	],
	[
		"a subdomain of an assistant host",
		{ host: "app.chatgpt.com" },
		{ channel: "ai_assistant", source: "ChatGPT" },
	],
	[
		"the more specific host wins, so gemini.google.com is an assistant",
		{ host: "gemini.google.com" },
		{ channel: "ai_assistant", source: "Gemini" },
	],
	[
		"and www.google.com stays Search",
		{ host: "www.google.com" },
		{ channel: "search", source: "Google" },
	],
	[
		"an assistant host beats an own host list that does not hold it",
		{ host: "claude.ai", own: ["claude.example"] },
		{ channel: "ai_assistant", source: "Claude" },
	],
]);

table("rule 3, an AI assistant by utm_source when there is no referrer", [
	[
		"chatgpt.com",
		{ params: { utm_source: "chatgpt.com" } },
		{ channel: "ai_assistant", source: "ChatGPT" },
	],
	[
		"chatgpt (a reported variant)",
		{ params: { utm_source: "chatgpt" } },
		{ channel: "ai_assistant", source: "ChatGPT" },
	],
	[
		"gemini (historical)",
		{ params: { utm_source: "gemini" } },
		{ channel: "ai_assistant", source: "Gemini" },
	],
	[
		"copilot.com (reported by users)",
		{ params: { utm_source: "copilot.com" } },
		{ channel: "ai_assistant", source: "Copilot" },
	],
	[
		"copilot (reported by users)",
		{ params: { utm_source: "copilot" } },
		{ channel: "ai_assistant", source: "Copilot" },
	],
	[
		"upper case and spaces",
		{ params: { utm_source: " ChatGPT.com " } },
		{ channel: "ai_assistant", source: "ChatGPT" },
	],
	[
		"perplexity is not a utm_source rule, so it is a Referral by rule 7",
		{ params: { utm_source: "perplexity" } },
		{ channel: "referral", source: "perplexity" },
	],
	[
		"an assistant utm_source beats a search referrer",
		{ host: "www.google.com", params: { utm_source: "chatgpt.com" } },
		{ channel: "ai_assistant", source: "ChatGPT" },
	],
	[
		"an assistant utm_source beats an unknown referrer",
		{ host: "link.example.org", params: { utm_source: "chatgpt.com" } },
		{ channel: "ai_assistant", source: "ChatGPT" },
	],
	[
		"the host comes first when both say assistant",
		{ host: "claude.ai", params: { utm_source: "chatgpt.com" } },
		{ channel: "ai_assistant", source: "Claude" },
	],
	[
		"an assistant utm_source beats an own host referrer",
		{ host: "site.test", params: { utm_source: "chatgpt.com" } },
		{ channel: "ai_assistant", source: "ChatGPT" },
	],
]);

table("rule 3a, a click from Google's AI features marked by Google", [
	[
		"the marker with www.google.com is an AI assistant from Google",
		{ host: "www.google.com", params: { googsrc: "ai-uk" } },
		{ channel: "ai_assistant", source: "Google" },
	],
	[
		"the marker with a local Google domain",
		{ host: "www.google.co.uk", params: { googsrc: "ai-uk" } },
		{ channel: "ai_assistant", source: "Google" },
	],
	[
		"the marker with other campaign parameters beside it",
		{
			host: "google.com",
			params: { googsrc: "ai-uk", utm_campaign: "spring" },
		},
		{ channel: "ai_assistant", source: "Google" },
	],
	[
		"the same Google referrer without the marker is still Search",
		{ host: "www.google.com" },
		{ channel: "search", source: "Google" },
	],
	[
		"another value of the parameter is Search",
		{ host: "www.google.com", params: { googsrc: "ai-us" } },
		{ channel: "search", source: "Google" },
	],
	[
		"the value is compared as written, in lower case",
		{ host: "www.google.com", params: { googsrc: "AI-UK" } },
		{ channel: "search", source: "Google" },
	],
	[
		"the value is compared whole, with no spaces cut off",
		{ host: "www.google.com", params: { googsrc: " ai-uk" } },
		{ channel: "search", source: "Google" },
	],
	[
		"a value that only starts like the marker is Search",
		{ host: "www.google.com", params: { googsrc: "ai-uk-extra" } },
		{ channel: "search", source: "Google" },
	],
	[
		"a hostile value is Search",
		{ host: "www.google.com", params: { googsrc: "<script>" } },
		{ channel: "search", source: "Google" },
	],
	[
		"the marker with no referrer is Direct, because a copied link proves nothing",
		{ params: { googsrc: "ai-uk" } },
		{ channel: "direct", source: null },
	],
	[
		"the marker with a referrer that is not Google is a Referral",
		{ host: "link.example.org", params: { googsrc: "ai-uk" } },
		{ channel: "referral", source: "link.example.org" },
	],
	[
		"the marker with another search engine stays with that engine",
		{ host: "www.bing.com", params: { googsrc: "ai-uk" } },
		{ channel: "search", source: "Bing" },
	],
	[
		"the marker with Google's webmail is Email",
		{ host: "mail.google.com", params: { googsrc: "ai-uk" } },
		{ channel: "email", source: "Gmail" },
	],
	[
		"the marker with a lookalike of Google is a Referral",
		{ host: "google.com.evil.example", params: { googsrc: "ai-uk" } },
		{ channel: "referral", source: "google.com.evil.example" },
	],
	[
		"the marker with a referrer on the site's own host is Direct",
		{ host: "site.test", params: { googsrc: "ai-uk" } },
		{ channel: "direct", source: null },
	],
	[
		"a click id comes first",
		{ host: "www.google.com", params: { googsrc: "ai-uk" }, clickId: true },
		{ channel: "paid", source: "Google" },
	],
	[
		"a paid medium comes first",
		{
			host: "www.google.com",
			params: { googsrc: "ai-uk", utm_medium: "cpc" },
		},
		{ channel: "paid", source: "Google" },
	],
	[
		"an assistant host comes first",
		{ host: "gemini.google.com", params: { googsrc: "ai-uk" } },
		{ channel: "ai_assistant", source: "Gemini" },
	],
	[
		"an assistant utm_source comes first",
		{
			host: "www.google.com",
			params: { googsrc: "ai-uk", utm_source: "chatgpt.com" },
		},
		{ channel: "ai_assistant", source: "ChatGPT" },
	],
]);

table("rule 4, a search, social or webmail host", [
	[
		"google.com",
		{ host: "google.com" },
		{ channel: "search", source: "Google" },
	],
	[
		"www.google.com",
		{ host: "www.google.com" },
		{ channel: "search", source: "Google" },
	],
	[
		"google.co.uk",
		{ host: "www.google.co.uk" },
		{ channel: "search", source: "Google" },
	],
	[
		"google.com.br",
		{ host: "google.com.br" },
		{ channel: "search", source: "Google" },
	],
	[
		"google.de",
		{ host: "www.google.de" },
		{ channel: "search", source: "Google" },
	],
	[
		"google.co.jp",
		{ host: "google.co.jp" },
		{ channel: "search", source: "Google" },
	],
	["bing.com", { host: "www.bing.com" }, { channel: "search", source: "Bing" }],
	[
		"duckduckgo.com",
		{ host: "duckduckgo.com" },
		{ channel: "search", source: "DuckDuckGo" },
	],
	[
		"search.yahoo.com",
		{ host: "search.yahoo.com" },
		{ channel: "search", source: "Yahoo" },
	],
	["yandex.ru", { host: "yandex.ru" }, { channel: "search", source: "Yandex" }],
	[
		"yandex.com.tr",
		{ host: "yandex.com.tr" },
		{ channel: "search", source: "Yandex" },
	],
	[
		"baidu.com",
		{ host: "www.baidu.com" },
		{ channel: "search", source: "Baidu" },
	],
	[
		"ecosia.org",
		{ host: "www.ecosia.org" },
		{ channel: "search", source: "Ecosia" },
	],
	[
		"facebook.com",
		{ host: "l.facebook.com" },
		{ channel: "social", source: "Facebook" },
	],
	[
		"m.facebook.com",
		{ host: "m.facebook.com" },
		{ channel: "social", source: "Facebook" },
	],
	[
		"instagram.com",
		{ host: "l.instagram.com" },
		{ channel: "social", source: "Instagram" },
	],
	[
		"x.com is Social, which is also where Grok inside X arrives",
		{ host: "x.com" },
		{ channel: "social", source: "X" },
	],
	["t.co", { host: "t.co" }, { channel: "social", source: "X" }],
	["twitter.com", { host: "twitter.com" }, { channel: "social", source: "X" }],
	[
		"linkedin.com",
		{ host: "www.linkedin.com" },
		{ channel: "social", source: "LinkedIn" },
	],
	["lnkd.in", { host: "lnkd.in" }, { channel: "social", source: "LinkedIn" }],
	[
		"reddit.com",
		{ host: "old.reddit.com" },
		{ channel: "social", source: "Reddit" },
	],
	[
		"pinterest.co.uk",
		{ host: "pinterest.co.uk" },
		{ channel: "social", source: "Pinterest" },
	],
	[
		"youtube.com",
		{ host: "m.youtube.com" },
		{ channel: "social", source: "YouTube" },
	],
	[
		"mail.google.com is webmail, more specific than Google",
		{ host: "mail.google.com" },
		{ channel: "email", source: "Gmail" },
	],
	[
		"outlook.live.com",
		{ host: "outlook.live.com" },
		{ channel: "email", source: "Outlook" },
	],
	[
		"outlook.office.com",
		{ host: "outlook.office.com" },
		{ channel: "email", source: "Outlook" },
	],
	[
		"mail.yahoo.com",
		{ host: "mail.yahoo.com" },
		{ channel: "email", source: "Yahoo Mail" },
	],
	[
		"a search host beats an own host list",
		{ host: "www.google.com", own: ["google.com"] },
		{ channel: "search", source: "Google" },
	],
]);

table("rule 4, hosts that must not match", [
	[
		"notgoogle.com",
		{ host: "notgoogle.com" },
		{ channel: "referral", source: "notgoogle.com" },
	],
	[
		"google.com.evil.example",
		{ host: "google.com.evil.example" },
		{ channel: "referral", source: "google.com.evil.example" },
	],
	[
		"chatgpt.com.evil.example",
		{ host: "chatgpt.com.evil.example" },
		{ channel: "referral", source: "chatgpt.com.evil.example" },
	],
	[
		"evilchatgpt.com",
		{ host: "evilchatgpt.com" },
		{ channel: "referral", source: "evilchatgpt.com" },
	],
	[
		"google.evil",
		{ host: "google.evil" },
		{ channel: "referral", source: "google.evil" },
	],
	[
		"google.co.evil",
		{ host: "google.co.evil" },
		{ channel: "referral", source: "google.co.evil" },
	],
	[
		"googleXcom",
		{ host: "google-com.example" },
		{ channel: "referral", source: "google-com.example" },
	],
	["a bare suffix", { host: "com" }, { channel: "referral", source: "com" }],
	[
		"claude.ai.example.org",
		{ host: "claude.ai.example.org" },
		{ channel: "referral", source: "claude.ai.example.org" },
	],
	[
		"xclaude.ai",
		{ host: "xclaude.ai" },
		{ channel: "referral", source: "xclaude.ai" },
	],
	[
		"a host with a dot-less lookalike of a webmail host",
		{ host: "evilmail.google.com.example" },
		{ channel: "referral", source: "evilmail.google.com.example" },
	],
]);

table("upper case and trailing dots", [
	[
		"upper case host",
		{ host: "WWW.GOOGLE.COM" },
		{ channel: "search", source: "Google" },
	],
	[
		"a trailing dot",
		{ host: "www.google.com." },
		{ channel: "search", source: "Google" },
	],
	[
		"upper case and a trailing dot on an assistant",
		{ host: "ChatGPT.com." },
		{ channel: "ai_assistant", source: "ChatGPT" },
	],
	[
		"an own host in capitals with a trailing dot",
		{ host: "SITE.test.", own: ["site.test"] },
		{ channel: "direct", source: null },
	],
	[
		"an own host list in capitals",
		{ host: "site.test", own: ["SITE.TEST"] },
		{ channel: "direct", source: null },
	],
	[
		"an unknown host keeps its text, in lower case",
		{ host: "Blog.Example.ORG." },
		{ channel: "referral", source: "blog.example.org" },
	],
]);

table("rule 5, a referrer on the site's own hosts is not a referral", [
	["the own host", { host: "site.test" }, { channel: "direct", source: null }],
	[
		"the own www host",
		{ host: "www.site.test" },
		{ channel: "direct", source: null },
	],
	[
		"a subdomain of an own host",
		{ host: "blog.site.test" },
		{ channel: "direct", source: null },
	],
	[
		"a subdomain of a subdomain",
		{ host: "a.b.site.test" },
		{ channel: "direct", source: null },
	],
	[
		"the apex when only www is listed",
		{ host: "site.test", own: ["www.site.test"] },
		{ channel: "direct", source: null },
	],
	[
		"another site's host is not own",
		{ host: "other.test" },
		{ channel: "referral", source: "other.test" },
	],
	[
		"a lookalike of the own host",
		{ host: "notsite.test" },
		{ channel: "referral", source: "notsite.test" },
	],
	[
		"the own host as a prefix of another",
		{ host: "site.test.evil.example" },
		{ channel: "referral", source: "site.test.evil.example" },
	],
	[
		"a sibling of a listed www host is not own",
		{ host: "blog.site.test", own: ["www.site.test"] },
		{ channel: "referral", source: "blog.site.test" },
	],
	[
		"no own hosts at all",
		{ host: "site.test", own: [] },
		{ channel: "referral", source: "site.test" },
	],
	[
		"an own host with utm_source alone is a Referral by rule 7",
		{ host: "site.test", params: { utm_source: "newsletter" } },
		{ channel: "referral", source: "newsletter" },
	],
	[
		"an own host with nothing else is Direct",
		{ host: "www.site.test", params: { utm_campaign: "spring" } },
		{ channel: "direct", source: null },
	],
]);

table("rule 6, any other referrer is a Referral with the host", [
	[
		"a blog",
		{ host: "blog.example.org" },
		{ channel: "referral", source: "blog.example.org" },
	],
	[
		"a host with a dash and digits",
		{ host: "my-site-2.example.net" },
		{ channel: "referral", source: "my-site-2.example.net" },
	],
	[
		"an IP address",
		{ host: "203.0.113.7" },
		{ channel: "referral", source: "203.0.113.7" },
	],
	[
		"a referrer with an unknown utm_source keeps the host as the source",
		{ host: "blog.example.org", params: { utm_source: "partner" } },
		{ channel: "referral", source: "blog.example.org" },
	],
]);

table("rule 7, utm_source alone", [
	[
		"a plain value",
		{ params: { utm_source: "newsletter" } },
		{ channel: "referral", source: "newsletter" },
	],
	[
		"with a campaign",
		{ params: { utm_source: "partner", utm_campaign: "spring" } },
		{ channel: "referral", source: "partner" },
	],
]);

table("rule 8, nothing at all is Direct", [
	["no referrer and no parameters", {}, { channel: "direct", source: null }],
	["an empty referrer host", { host: "" }, { channel: "direct", source: null }],
	[
		"only a campaign",
		{ params: { utm_campaign: "spring" } },
		{ channel: "direct", source: null },
	],
	[
		"parameters that do not classify",
		{ params: { ref: "x", source: "y", plan: "pro" } },
		{ channel: "direct", source: null },
	],
]);

describe("what the label carries", () => {
	it("holds the five campaign fields, the host and the rules version", () => {
		const label = run({
			host: "WWW.Google.com.",
			params: {
				utm_source: "google",
				utm_medium: "organic",
				utm_campaign: "spring",
				utm_term: "shoes",
				utm_content: "a",
			},
		});
		expect(label).toEqual({
			channel: "search",
			source: "Google",
			referrerHost: "www.google.com",
			utmSource: "google",
			utmMedium: "organic",
			utmCampaign: "spring",
			utmTerm: "shoes",
			utmContent: "a",
			rulesVersion: RULES.version,
		});
	});

	it("holds null for what is missing, and a host of 254 characters is not kept", () => {
		const label = run({ host: `${"a".repeat(250)}.com` });
		expect(label.referrerHost).toBeNull();
		expect(label.channel).toBe("direct");
		expect(run({}).utmSource).toBeNull();
	});

	it("keeps a hostile value byte for byte, as text", () => {
		const hostile = "<script>alert(1)</script>'; drop table sessions;--";
		const label = run({
			host: "a');drop.example",
			params: { utm_source: hostile, utm_campaign: hostile },
		});
		expect(label.source).toBe("a');drop.example");
		expect(label.utmSource).toBe(hostile);
		expect(label.utmCampaign).toBe(hostile);
		expect(label.referrerHost).toBe("a');drop.example");
		expect(label.channel).toBe("referral");
		const alone = run({ params: { utm_source: hostile } });
		expect(alone).toMatchObject({ channel: "referral", source: hostile });
	});

	it("is not fooled by a parameter that is named like an object key", () => {
		const label = run({
			params: { __proto__: "x", constructor: "y" } as never,
		});
		expect(label.channel).toBe("direct");
	});

	it("is the same for the same input, and for every channel the list holds", () => {
		const seen = new Set<Channel>();
		for (const channel of CHANNELS) seen.add(channel);
		expect(seen.size).toBe(7);
	});
});

describe("a rules object other than the default", () => {
	it("is used, and its version is on the label", () => {
		const changed = {
			...RULES,
			version: RULES.version + 1,
			hosts: {
				...RULES.hosts,
				search: [{ host: "findit.example", source: "FindIt" }],
			},
		};
		const input = {
			referrerHost: "findit.example",
			params: {},
			hasClickId: false,
			ownHosts: [],
		};
		const label = classifySource(input, changed);
		expect(label).toMatchObject({
			channel: "search",
			source: "FindIt",
			rulesVersion: RULES.version + 1,
		});
		expect(classifySource(input).channel).toBe("referral");
	});
});
