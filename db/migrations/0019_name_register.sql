-- The register of event names and property keys of each site (issue #180).
--
-- The public event endpoint takes names and keys a stranger can invent, so a
-- site's browser events may create at most `max_event_names` distinct names
-- and `max_property_keys` distinct keys. The two settings are keys of
-- `sites.settings` and need no column. The server holds each site's register
-- in memory to decide the caps, reads it from here on the site's first event,
-- and adds a new name or key here in the transaction of the events that
-- carry it. A browser event over a cap is dropped or loses the key, and is
-- counted as `event_name_cap` or `property_key_cap` (`ingest_drops`,
-- migration 0017). Server events are added here too, and never capped. The
-- Events page (#59) will read the same tables.
--
-- Stored fields, and why each is stored.
--   event_names.site_id         the site whose name it is. The rows go with
--                               the site
--   event_names.name            a custom event's name, as the events table
--                               holds it (1 to 120 characters). Text a
--                               visitor or the site's backend wrote
--   event_names.first_seen_at   the time of the first stored event that
--                               carried it, for the Events page
--
--   property_keys.site_id       the site whose key it is
--   property_keys.key           a property key of any event of the site, page
--                               views included, at most 64 characters. Text a
--                               visitor or the site's backend wrote
--   property_keys.first_seen_at as above
--
-- A key is stored, never its value. Nothing else of an event is stored here.
--
-- The tables are filled from the events already stored, so an install that
-- has names keeps them as known and none of them is refused. A row that the
-- events table holds but these checks refuse could only come from a row
-- written by hand, and is left out rather than stop the migration. The fill
-- reads every event once. On 2026-12-10 it took 0.53 to 0.56 seconds in three
-- runs over 989,195 events of the demo data (`pnpm demo:seed --events
-- 1000000`), with the data in memory, on a shared machine with 4 cores, and
-- it gave the same rows as the write path had written for them.
--
-- Locks. Two new tables, which no running query reads. The fill reads the
-- events table and takes no lock that stops a write to it, but the server
-- does not run while it migrates.

create table event_names (
	site_id uuid not null references sites (id) on delete cascade,
	name text not null check (length(name) between 1 and 120),
	first_seen_at timestamptz not null,
	constraint event_names_key primary key (site_id, name)
);

create table property_keys (
	site_id uuid not null references sites (id) on delete cascade,
	key text not null check (length(key) <= 64),
	first_seen_at timestamptz not null,
	constraint property_keys_key primary key (site_id, key)
);

insert into event_names (site_id, name, first_seen_at)
select e.site_id, e.name, min(e.received_at)
from events e
where e.name is not null
	and length(e.name) between 1 and 120
group by e.site_id, e.name;

insert into property_keys (site_id, key, first_seen_at)
select e.site_id, k.key, min(e.received_at)
from events e
cross join lateral jsonb_object_keys(e.properties) as k(key)
where e.properties <> '{}'::jsonb
	and length(k.key) <= 64
group by e.site_id, k.key;
