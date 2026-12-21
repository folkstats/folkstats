-- The partitioned events table (issue #21). It replaces the placeholder that
-- 0001 made and 0003 extended. The rows of the placeholder are copied over,
-- keeping their ids, and the placeholder is dropped.
--
-- Events are the largest table and every report reads it. It is split by
-- month on the time the server received the event, so that old months can be
-- dropped cheaply (issue #102) and a report over a range reads only the
-- months it needs.
--
-- Partitions. One per calendar month in UTC, for the month this migration
-- runs in and the 23 after it, 24 in all, named events_YYYY_MM. The months
-- are worked out when the migration runs. A default partition, events_default,
-- catches a row whose time falls in no month. That happens only when the
-- months run out or the server's clock is wrong. A row in the default
-- partition is a warning that the server logs at boot, so it is never silent.
--
-- WHAT CREATES PARTITIONS AFTER THESE 24 MONTHS: NOTHING, until issue #63
-- adds the job that creates them ahead. The 24 months cover an install made
-- today until then. The server checks at boot that the coming months exist and
-- logs a warning when one does not.
--
-- The primary key holds the partition key, because Postgres requires a unique
-- key on a partitioned table to include it. The id alone is not unique across
-- partitions, so the key is the time with the id.
--
-- Stored fields, and why each is stored.
--   id           the database's own number for the row. Orders events with
--                the same time and gives a row an identity
--   received_at  when the server received the event, set by the server. It is
--                the partition key and the time every report counts by
--   type         the event type, a page view or a custom event
--   site_id      the site the event belongs to. A count never crosses sites.
--                The site is never deleted while it has events, only archived
--   name         what a custom event is called, such as "signup". Text a
--                visitor wrote, capped at 120 characters by the schema and
--                always written as a bound value. Null for a page view
--   properties   the flat map of values a custom event carries, checked
--                against the caps in packages/core. A breakdown by one
--                property needs it. Keys and values are text a visitor
--                wrote. They are stored as data in a jsonb value, written as
--                a bound parameter, and never become SQL, a column name or a
--                path built by hand. An event with none stores an empty object
--
-- Not stored yet, each waiting for the issue that owns its rules. The address
-- (#32), the source (#43) and the visitor (#37). The index by site, visitor
-- and time lands with #37, together with the visitor column.

alter table events rename to events_placeholder;
alter table events_placeholder rename constraint events_pkey to events_placeholder_pkey;
alter sequence events_id_seq rename to events_placeholder_id_seq;

create table events (
	id bigint generated always as identity,
	received_at timestamptz not null,
	type text not null,
	site_id uuid not null references sites (id),
	name text,
	properties jsonb not null default '{}'::jsonb,
	primary key (received_at, id),
	constraint events_type_known check (type in ('pageview', 'event')),
	constraint events_name_only_for_event check (
		(type = 'event') = (name is not null)
	),
	constraint events_name_length check (
		name is null or (length(name) between 1 and 120)
	),
	constraint events_properties_object check (jsonb_typeof(properties) = 'object')
) partition by range (received_at);

create table events_default partition of events default;

do $$
declare
	from_at timestamptz;
	to_at timestamptz;
begin
	for i in 0..23 loop
		-- Added in UTC, so a month never depends on the session's time zone.
		from_at := (date_trunc('month', now() at time zone 'UTC') + make_interval(months => i)) at time zone 'UTC';
		to_at := (date_trunc('month', now() at time zone 'UTC') + make_interval(months => i + 1)) at time zone 'UTC';
		execute format(
			'create table %I partition of events for values from (%L) to (%L)',
			'events_' || to_char(from_at at time zone 'UTC', 'YYYY_MM'),
			from_at,
			to_at
		);
	end loop;
end
$$;

-- Carried over with their ids. Rows older than the first partition land in the
-- default partition, which is where an old row belongs when no month holds it.
insert into events (id, received_at, type, site_id, name)
overriding system value
select id, received_at, type, site_id, name from events_placeholder;

select setval(
	pg_get_serial_sequence('events', 'id'),
	coalesce((select max(id) from events_placeholder), 0) + 1,
	false
);

drop table events_placeholder;

create index events_site_time on events (site_id, received_at);
create index events_site_name_time on events (site_id, name, received_at);
