/**
 * The rules that label a session's source (#43). This file is data. The code
 * that reads it is `classify.ts`. Host names and parameter values that come
 * from visitors are compared with the entries here as text, by equality or by
 * a whole label of a host. They are never used as a pattern.
 *
 * VERSION. `version` is stored on every session the rules label, so a later
 * change to the rules never rewrites a session that is already labelled. Any
 * change to the data below changes `version`. A test (`rules.test.ts`) holds
 * the digest of this data and fails when the data changed and the version did
 * not. Changing the version means updating the pinned pair in that test
 * too, so the change shows in one diff.
 *
 * THE CHANNELS. Direct, Search, Social, AI assistant, Email, Paid, Referral.
 * Their stored names are in `channels.ts`.
 *
 * THE ORDER OF THE RULES. The first that applies decides. The classifier is
 * given the first event of the session.
 *
 *   1. A click id on the landing address, or a paid `utm_medium`, gives Paid.
 *   2. A `utm_medium` that names Email gives Email. One that names Social
 *      gives Social.
 *   3. An AI assistant gives AI assistant. It is read from the referrer's host
 *      first, then from `utm_source`.
 *   3a. A marker that a vendor documents for its own AI feature gives AI
 *      assistant, when the referrer is that vendor's own search host. Today
 *      that is `googsrc=ai-uk` with a Google search referrer. It comes
 *      before rule 4, or the Google referrer would make it Search.
 *   4. A search, social or webmail host gives Search, Social or Email.
 *   5. A referrer on one of the site's own host names, or a subdomain of one,
 *      is not a referral. The event counts as if it had no referrer, and the
 *      rules go on at rule 7.
 *   6. Any other referrer gives Referral, and the host is the source.
 *   7. A `utm_source` and nothing else gives Referral, and the value is the
 *      source.
 *   8. Nothing at all gives Direct.
 *
 * Rules 3 and 4 look at the host the same way. Of all the entries a host
 * matches, the one with the most labels wins. So `gemini.google.com` is an
 * assistant while `www.google.com` is Search, and `mail.google.com` is Email.
 *
 * HOSTS. An entry matches the host it names and every subdomain of it, by
 * whole labels. `notgoogle.com` and `google.com.evil.example` do not match
 * `google.com`. An entry that ends in `.*` stands for a country domain of a
 * large search engine or network. `google.*` matches `google.` followed by
 * `com`, by two letters (`de`), or by `co` or `com` and two letters
 * (`co.uk`, `com.br`), and nothing longer. It is a shape and not a list of
 * registered domains, so `google.zz` matches as well. A referrer is written
 * by the visitor's browser, and a label is a claim and not a proof.
 *
 * MEDIUMS. A `utm_medium` is compared as lower case text with its spaces cut
 * off, for equality with the lists below. A medium that is in no list does
 * not decide the channel. That includes `organic`, which says nothing by
 * itself. With a search host the host decides, and with nothing else the
 * session is Direct or, with a `utm_source`, a Referral.
 *
 * WHAT THE CHANNEL CANNOT SEE. A large share of clicks from an assistant
 * carry no referrer and no parameter, and look like direct visits. Apps and
 * links with `noreferrer` send none. A count of AI assistant sessions is a
 * floor and not the whole. Google's AI Overviews and AI Mode arrive from
 * `www.google.com` or a local Google domain, the same as an ordinary search,
 * and count as Search. For users in the United Kingdom Google adds
 * `googsrc=ai-uk` to the link, and rule 3a labels those as AI assistant. The
 * cleaning keeps `googsrc` only with that exact value, as a marker. Rule 3a
 * also needs a Google search host as the referrer, because a copied link keeps
 * its parameters and a parameter is not proof of where the click happened.
 * Google says the referrer can be blank, and such a click stays Direct.
 * Outside the United Kingdom there is nothing to read. AI answers inside Bing arrive
 * as `bing.com` and count as Search. Grok inside X arrives as `x.com` and
 * counts as Social. A shared link keeps its parameters, so a `utm_source`
 * that names an assistant does not prove the click happened in it.
 *
 * RULE 3a, `aiMarkers`. Read on 2026-12-07 at
 * https://developers.google.com/search/docs/monitor-debug/identify-google-search-traffic
 * (last updated 2026-12-01): "When users in the United Kingdom click a link in
 * Search generative AI features (such as AI Overviews, AI Mode, and generative
 * AI features in Discover), Google adds this parameter to the URL:
 * googsrc=ai-uk." Google also says it is only added to organic links, not to
 * Google Ads. `referrerSource` is the `source` of the search entry the
 * referrer must match, so `mail.google.com` (webmail) and a lookalike host do
 * not count. A rules version 1 session keeps its label (recomputing is #111).
 *
 * WHERE EACH ASSISTANT ENTRY COMES FROM, all read on 2026-12-06.
 * No real click was made by this project.
 * Only Google documents a referrer for its own product.
 * Every other host below comes from the public host lists of Matomo
 * (AIAssistants.yml, last commit 2026-10-31) and Plausible
 * (custom_sources.json, last commit 2026-09-22), and from the first-hand test
 * by Ahrefs of May 2025.
 *
 *   ChatGPT      hosts `chatgpt.com`, `chat.openai.com`, `labs.openai.com`
 *                (Matomo lists the last). `utm_source=chatgpt.com` seen by
 *                Plausible since 2024-12-11. OpenAI's own page that said so
 *                redirected elsewhere on 2026-12-06. `chatgpt` is one report,
 *                2025-06-16.
 *   Perplexity   hosts `perplexity.ai`, `pplx.ai` (Matomo, Plausible). Ahrefs
 *                saw the website send a referrer and the desktop app none.
 *                No parameter was found, so there is no `utm_source` entry.
 *   Claude       host `claude.ai` (Matomo, Plausible). Ahrefs, May 2025, saw
 *                it sent on every link tested. A 2026 aggregation says it is
 *                inconsistent. No parameter was found.
 *   Gemini       hosts `gemini.google.com`, `bard.google.com` (Matomo).
 *                `utm_source=gemini` was added for about three weeks in
 *                September 2026 and then stopped, and tagged links from then
 *                still circulate. Google never documented it.
 *   Copilot      host `copilot.microsoft.com` (Matomo). `utm_source` of
 *                `copilot.com` and `copilot` was reported by users and is in
 *                Plausible's list. Microsoft has not documented it, so those
 *                two are reports and not facts.
 *   Others       `meta.ai`, `grok.com`, `x.ai`, `chat.deepseek.com`,
 *                `deepseek.com`, `chat.mistral.ai`, `phind.com`, `you.com`,
 *                `duck.ai` come from the Matomo and Plausible lists. Ahrefs
 *                tested Meta AI, Grok, DeepSeek and Mistral Le Chat, and
 *                did not test Phind, You.com or DuckDuckGo AI. The notes say
 *                what each sent. No parameter was found for any of them.
 *
 * The search, social and webmail lists below are a short list of well known
 * hosts chosen by this project. They are not copied from a published list and
 * no outside claim rests on them. A host that is missing is a Referral, with
 * its host as the source, so nothing is lost.
 *
 * Nothing here recognises a crawler or a fetcher. The bot issues (#57, #113)
 * own that.
 */

/** A host and the name a report shows for it. */
export interface HostRule {
	host: string;
	source: string;
}

/** A `utm_source` value, in lower case, and the name a report shows for it. */
export interface ValueRule {
	value: string;
	source: string;
}

/**
 * A parameter name and the one value of it that a vendor documents for its
 * own AI feature. `source` is the name a report shows. `referrerSource` is the
 * `source` of the search host entry that the referrer must match.
 */
export interface MarkerRule {
	param: string;
	value: string;
	source: string;
	referrerSource: string;
}

export interface SourceRules {
	version: number;
	/** `utm_medium` values that mean Paid. */
	paidMediums: string[];
	/** `utm_medium` values that mean Email. */
	emailMediums: string[];
	/** `utm_medium` values that mean Social. */
	socialMediums: string[];
	/** Hosts by the channel they give. The keys are stored channel names. */
	hosts: {
		ai_assistant: HostRule[];
		search: HostRule[];
		social: HostRule[];
		email: HostRule[];
	};
	/** `utm_source` values that mean an AI assistant. */
	assistantSources: ValueRule[];
	/** Markers that mean an AI assistant, read with a referrer (rule 3a). */
	aiMarkers: MarkerRule[];
}

export const RULES: SourceRules = {
	version: 2,

	paidMediums: [
		"cpc",
		"ppc",
		"paid",
		"paidsearch",
		"paid_search",
		"paid-search",
		"paidsocial",
		"paid_social",
		"paid-social",
		"display",
		"cpm",
		"affiliate",
	],
	emailMediums: ["email", "e-mail", "newsletter"],
	socialMediums: ["social", "social-network", "sm"],

	hosts: {
		ai_assistant: [
			{ host: "chatgpt.com", source: "ChatGPT" },
			{ host: "chat.openai.com", source: "ChatGPT" },
			{ host: "labs.openai.com", source: "ChatGPT" },
			{ host: "perplexity.ai", source: "Perplexity" },
			{ host: "pplx.ai", source: "Perplexity" },
			{ host: "claude.ai", source: "Claude" },
			{ host: "gemini.google.com", source: "Gemini" },
			{ host: "bard.google.com", source: "Gemini" },
			{ host: "copilot.microsoft.com", source: "Copilot" },
			{ host: "meta.ai", source: "Meta AI" },
			{ host: "grok.com", source: "Grok" },
			{ host: "x.ai", source: "Grok" },
			{ host: "chat.deepseek.com", source: "DeepSeek" },
			{ host: "deepseek.com", source: "DeepSeek" },
			{ host: "chat.mistral.ai", source: "Mistral Le Chat" },
			{ host: "phind.com", source: "Phind" },
			{ host: "you.com", source: "You.com" },
			{ host: "duck.ai", source: "DuckDuckGo AI" },
		],
		search: [
			{ host: "google.*", source: "Google" },
			{ host: "bing.com", source: "Bing" },
			{ host: "duckduckgo.com", source: "DuckDuckGo" },
			{ host: "search.yahoo.com", source: "Yahoo" },
			{ host: "yandex.*", source: "Yandex" },
			{ host: "baidu.com", source: "Baidu" },
			{ host: "ecosia.org", source: "Ecosia" },
			{ host: "search.brave.com", source: "Brave Search" },
			{ host: "startpage.com", source: "Startpage" },
			{ host: "qwant.com", source: "Qwant" },
		],
		social: [
			{ host: "facebook.com", source: "Facebook" },
			{ host: "fb.com", source: "Facebook" },
			{ host: "instagram.com", source: "Instagram" },
			{ host: "x.com", source: "X" },
			{ host: "twitter.com", source: "X" },
			{ host: "t.co", source: "X" },
			{ host: "linkedin.com", source: "LinkedIn" },
			{ host: "lnkd.in", source: "LinkedIn" },
			{ host: "reddit.com", source: "Reddit" },
			{ host: "pinterest.*", source: "Pinterest" },
			{ host: "youtube.com", source: "YouTube" },
			{ host: "youtu.be", source: "YouTube" },
			{ host: "tiktok.com", source: "TikTok" },
			{ host: "threads.net", source: "Threads" },
			{ host: "bsky.app", source: "Bluesky" },
			{ host: "t.me", source: "Telegram" },
			{ host: "vk.com", source: "VK" },
		],
		// Webmail. A mail client app usually sends no referrer at all.
		email: [
			{ host: "mail.google.com", source: "Gmail" },
			{ host: "outlook.live.com", source: "Outlook" },
			{ host: "outlook.office.com", source: "Outlook" },
			{ host: "outlook.office365.com", source: "Outlook" },
			{ host: "mail.yahoo.com", source: "Yahoo Mail" },
			{ host: "mail.proton.me", source: "Proton Mail" },
		],
	},

	assistantSources: [
		{ value: "chatgpt.com", source: "ChatGPT" },
		{ value: "chatgpt", source: "ChatGPT" },
		{ value: "gemini", source: "Gemini" },
		{ value: "copilot.com", source: "Copilot" },
		{ value: "copilot", source: "Copilot" },
	],

	aiMarkers: [
		{
			param: "googsrc",
			value: "ai-uk",
			source: "Google",
			referrerSource: "Google",
		},
	],
};
