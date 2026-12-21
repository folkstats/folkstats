-- Where a session came from (issue #43). The server labels a session once,
-- when it starts, from the referrer and the allowed parameters of the
-- session's first event, with the rules in apps/server/src/sources/rules.ts.
-- A later event never changes the label, and a later change to the rules does
-- not rewrite it, because the version of the rules is stored beside it.
--
-- Every column is nullable, because a session written before this file has no
-- label. A labelled session has a channel and a rules version together.
--
-- Stored fields, and why each is stored.
--   sessions.channel        one of direct, search, social, ai_assistant, email,
--                           paid, referral. "Where did they come from" is the
--                           first question the tool answers, and revenue is
--                           attributed by it
--   sessions.source         the name of the source. A display name from the
--                           rules (Google, ChatGPT), or the referrer's host or
--                           the utm_source value as text when no rule names
--                           it. Null for Direct. Text a visitor's link or
--                           browser chose, at most 253 characters
--   sessions.referrer_host  the referrer's host and nothing else of it, in
--                           lower case with no port and no trailing dot, at
--                           most 253 characters. Never its path, query or
--                           fragment, which can hold a token, and never the
--                           referrer of a later event
--   sessions.utm_source     the five campaign values of the first event, for
--   sessions.utm_medium     campaign reports, each at most 100 characters,
--   sessions.utm_campaign   the cap that cleaning applies. Text a visitor's
--   sessions.utm_term       link chose, always written as a bound value
--   sessions.utm_content
--   sessions.landing_page   the path of the first event, if it had an address.
--                           Cleaned like entry_page, at most 512 characters.
--                           It is set once. entry_page is the first path of
--                           the session and can be filled by a later event
--                           when the first had no address, and landing_page
--                           is not
--   sessions.rules_version  the version of the rules that made the label, so a
--                           change to the rules does not rewrite history
--
-- Not stored, ever. The referrer's path or query, a click id, and the
-- referrer of any event after the first.

alter table sessions
	add column channel text,
	add column source text,
	add column referrer_host text,
	add column utm_source text,
	add column utm_medium text,
	add column utm_campaign text,
	add column utm_term text,
	add column utm_content text,
	add column landing_page text,
	add column rules_version integer,
	add constraint sessions_channel_known check (
		channel in (
			'direct', 'search', 'social', 'ai_assistant', 'email', 'paid', 'referral'
		)
	),
	add constraint sessions_labelled_together check (
		(channel is null) = (rules_version is null)
	),
	add constraint sessions_rules_version_positive check (
		rules_version is null or rules_version >= 1
	),
	add constraint sessions_source_length check (
		source is null or length(source) <= 253
	),
	add constraint sessions_referrer_host_length check (
		referrer_host is null or length(referrer_host) <= 253
	),
	add constraint sessions_utm_source_length check (
		utm_source is null or length(utm_source) <= 100
	),
	add constraint sessions_utm_medium_length check (
		utm_medium is null or length(utm_medium) <= 100
	),
	add constraint sessions_utm_campaign_length check (
		utm_campaign is null or length(utm_campaign) <= 100
	),
	add constraint sessions_utm_term_length check (
		utm_term is null or length(utm_term) <= 100
	),
	add constraint sessions_utm_content_length check (
		utm_content is null or length(utm_content) <= 100
	),
	add constraint sessions_landing_page_length check (
		landing_page is null or length(landing_page) <= 512
	);
