-- The tracking plan of each site (issue #192).
--
-- A site's plan declares every custom event it sends, with a description,
-- and the properties of each event and of page views, with a type and a
-- description. With the site's `strict` setting on, ingest drops a browser
-- event the plan does not declare and removes a property it does not
-- declare, or whose value has another type, and counts each by reason
-- (`ingest_drops`, migration 0017). The `strict` setting is a key of
-- `sites.settings` and needs no column.
--
-- A plan is written by the operator, from `metrics.config.json` or through
-- `PUT /v1/sites/{id}/tracking-plan`, and replaced whole in one transaction.
-- Nothing a visitor sends is ever written here.
--
-- Stored fields, and why each is stored.
--   tracking_plan_events.site_id      the site whose plan it is. The rows go
--                                     with the site
--   tracking_plan_events.name         the event's name, by the rules of a
--                                     name at ingest (1 to 120 characters, no
--                                     control character)
--   tracking_plan_events.description  what the event means, written by the
--                                     operator for people and agents to read
--
--   tracking_plan_properties.site_id     the site whose plan it is
--   tracking_plan_properties.event_name  the event the property belongs to,
--                                        or null for a property of page views.
--                                        The rows go with their event
--   tracking_plan_properties.key         the property's key, by the rules of
--                                        a key at ingest (at most 64
--                                        characters)
--   tracking_plan_properties.type        string, number or boolean
--   tracking_plan_properties.description what the property means
--
-- The limits of how many events and properties a plan holds are the API's
-- and the config file's (`packages/core/src/tracking-plan.ts`). Ingest reads
-- the plans of the sites in strict mode into memory, so it never reads these
-- tables while an event waits.
--
-- Locks. Two new tables, which no running query reads.

create table tracking_plan_events (
	site_id uuid not null references sites (id) on delete cascade,
	name text not null check (
		length(name) between 1 and 120 and name !~ '[[:cntrl:]]'
	),
	description text not null check (
		length(description) between 1 and 500 and description !~ '[[:cntrl:]]'
	),
	constraint tracking_plan_events_key primary key (site_id, name)
);

create table tracking_plan_properties (
	site_id uuid not null references sites (id) on delete cascade,
	event_name text,
	key text not null check (length(key) <= 64),
	type text not null check (type in ('string', 'number', 'boolean')),
	description text not null check (
		length(description) between 1 and 500 and description !~ '[[:cntrl:]]'
	),
	-- A page property has no event. A property of an event goes with it.
	constraint tracking_plan_properties_event foreign key (site_id, event_name)
		references tracking_plan_events (site_id, name) on delete cascade,
	-- Each key once for each event, and once for page views.
	constraint tracking_plan_properties_key
		unique nulls not distinct (site_id, event_name, key)
);
