-- The placeholder events table learns which site an event belongs to and,
-- for a custom event, its name (issue #15). The partitioned table in #21
-- replaces this one.
--
-- Rows written before this file have no site, and a count must never cross
-- sites, so they cannot be kept. Nothing is released and the rows are the
-- walking skeleton's test events, so this file deletes them.
--
--   site_id  the site the event belongs to. A count never crosses sites. The
--            site is never deleted while it has events, only archived
--   name     what a custom event is called, such as "signup". Text a visitor
--            wrote, capped at 120 characters by the schema and stored as a
--            bound value. Null for a page view
--
-- The URL, the referrer and the properties are not stored yet. Each gets its
-- column from the issue that owns its rules (#32, #43 and #21).
delete from events;

alter table events
	add column site_id uuid not null references sites (id),
	add column name text,
	add constraint events_type_known check (type in ('pageview', 'event')),
	add constraint events_name_only_for_event check (
		(type = 'event') = (name is not null)
	),
	add constraint events_name_length check (
		name is null or (length(name) between 1 and 120)
	);
