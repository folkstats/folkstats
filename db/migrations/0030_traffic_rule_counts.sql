-- The counts of the traffic rules (issue #114).
--
-- A traffic rule names some of a site's own traffic, such as the team's
-- visits, an uptime monitor or the end-to-end tests, by a user agent token, a
-- client address or range, or a marker the site's own tracker tag sends, and
-- marks it `internal`. A browser event a rule matches is never stored as an
-- event and makes no visitor and no session. It is counted here by site, UTC
-- day and the rule's name instead, so it is in no report and the owner can
-- see each rule work. The rules themselves are a key of `sites.settings` and
-- need no column.
--
-- Stored fields, and why each is stored.
--   traffic_rule_counts.site_id  the site the event named. The rows go with
--                                the site
--   traffic_rule_counts.day      the UTC day of the events
--   traffic_rule_counts.rule     the name of the rule that matched, which the
--                                operator chose for it. Never text from a
--                                request
--   traffic_rule_counts.count    how many, added to by the server about once
--                                a second
--
-- No user agent, address, range, hash of an address, marker, visitor id,
-- session, path, referrer, query, event name or property is stored. The
-- client address is compared with the rule's range in memory at ingest and
-- then dropped.
--
-- Locks. A new table, which no running query reads.

create table traffic_rule_counts (
	site_id uuid not null references sites (id) on delete cascade,
	day date not null,
	rule text not null
		check (rule ~ '^[a-z0-9]([a-z0-9-]{0,46}[a-z0-9])?$'),
	count bigint not null check (count > 0),
	constraint traffic_rule_counts_key unique (site_id, day, rule)
);
