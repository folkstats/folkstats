-- The counts of declared bots (issue #57).
--
-- A browser event whose user agent names a declared bot from the rules file
-- (`apps/server/src/bots/rules.ts`), or is empty, is never stored as an
-- event. On a site whose `declared_bots` setting is `count`, the default, it
-- is counted here by site, UTC day, bot and path instead, so the owner can see
-- which crawlers read which pages without those crawlers in any report. The
-- setting is a key of `sites.settings` and needs no column. On a site set to
-- `drop` it is counted as the drop reason `declared_bot` in `ingest_drops`
-- (migration 0017), not here.
--
-- Stored fields, and why each is stored.
--   declared_bot_counts.site_id  the site the event named. The rows go with
--                                the site
--   declared_bot_counts.day      the UTC day of the events
--   declared_bot_counts.bot      the bot's name from the rules file, such as
--                                `GPTBot`. Written by the server from its own
--                                list, never text from a request
--   declared_bot_counts.path     the cleaned path the event would have stored
--                                (no query, no fragment), so the owner sees
--                                which pages a crawler read. Text a stranger
--                                wrote, the same text `events.path` holds.
--                                Null for the bot's `other` row, which counts
--                                its paths past the cap of 200 a day and its
--                                events that named no page
--   declared_bot_counts.count    how many, added to by the server about once
--                                a second
--
-- No user agent, address, hash of an address, visitor id, session, referrer,
-- query, event name or property is stored. The user agent is read to name the
-- bot and then dropped.
--
-- The `other` row has a null path, so the key treats nulls as equal.
--
-- Locks. A new table, which no running query reads.

create table declared_bot_counts (
	site_id uuid not null references sites (id) on delete cascade,
	day date not null,
	bot text not null check (bot ~ '^[ -~]{1,64}$'),
	path text check (path is null or char_length(path) between 1 and 512),
	count bigint not null check (count > 0),
	constraint declared_bot_counts_key
		unique nulls not distinct (site_id, day, bot, path)
);
