-- Visitors and sessions (issue #37).
--
-- The default mode stores nothing on the device, so the server tells visits
-- apart from the request itself. The visitor id is a keyed hash of the site,
-- the address and the user agent, with a random salt for the day. The
-- address and the user agent are used to compute it and are never stored.
--
-- Stored fields, and why each is stored.
--   visitor_salts.day     the UTC day the salt belongs to. The key of the table
--   visitor_salts.salt    32 random bytes, the key of that day's hash. A salt
--                         is deleted when it is two days old, and without it
--                         an id cannot be recomputed, which is what limits an
--                         id to one day. Today's and yesterday's are kept so
--                         a session can cross midnight
--   events.visitor_id     the 16 byte visitor id, to count visitors and to
--                         read one visitor's events. Null for a row written
--                         before this migration
--   events.session_id     the session the event belongs to, to count sessions
--                         and to read the journey of one session. Null for a
--                         row written before this migration. No foreign key,
--                         because an event row is written in the same
--                         transaction as its session row and a key would cost
--                         a check on every insert of the largest table
--   sessions.id           the session's own random id
--   sessions.site_id      the site. A session never spans sites
--   sessions.visitor_id   the visitor id the session started under. A session
--                         that crosses midnight keeps the id it started with
--   sessions.started_at   the time of its first event, set by the server
--   sessions.last_activity_at  the time of its latest event. A new event
--                         joins the session when this is at most 30 minutes
--                         old
--   sessions.entry_page   the path of the first event that has an address.
--                         Text a visitor chose, capped at 512 characters and
--                         always written as a bound value. No origin, no query
--                         and no fragment
--   sessions.exit_page    the path of the latest event that has an address,
--                         under the same rules
--   sessions.pageviews    the number of page views, for sessions and bounce
--   sessions.events       the number of events of any type, for bounce
--   sessions.duration_seconds  last activity minus start, in whole seconds
--   sessions.bounce       true for exactly one page view and no custom event
--
-- Not stored, ever. The address and the user agent.

create table visitor_salts (
	day date primary key,
	salt bytea not null,
	constraint visitor_salts_salt_length check (octet_length(salt) = 32)
);

create table sessions (
	id uuid primary key,
	site_id uuid not null references sites (id),
	visitor_id bytea not null,
	started_at timestamptz not null,
	last_activity_at timestamptz not null,
	entry_page text,
	exit_page text,
	pageviews integer not null,
	events integer not null,
	duration_seconds integer not null,
	bounce boolean not null,
	constraint sessions_visitor_id_length check (octet_length(visitor_id) = 16),
	constraint sessions_entry_page_length check (
		entry_page is null or length(entry_page) <= 512
	),
	constraint sessions_exit_page_length check (
		exit_page is null or length(exit_page) <= 512
	),
	constraint sessions_counts check (
		pageviews >= 0 and events >= 1 and pageviews <= events
	),
	constraint sessions_time_order check (last_activity_at >= started_at)
);

-- Finds the open session of a visitor on a site, the newest first.
create index sessions_site_visitor_activity
	on sessions (site_id, visitor_id, last_activity_at desc);
-- Reports count and list the sessions of a site by start time.
create index sessions_site_started on sessions (site_id, started_at);

-- On the partitioned table, so every partition gets them.
alter table events
	add column visitor_id bytea,
	add column session_id uuid,
	add constraint events_visitor_id_length check (
		visitor_id is null or octet_length(visitor_id) = 16
	);

-- The third index that 0004 left for this issue.
create index events_site_visitor_time on events (site_id, visitor_id, received_at);
