-- The kind of actor (issue #249). Every event and every session has a kind,
-- `person`, `agent`, `bot` or `crawler`, and the reports count people by
-- default. Nothing decides a kind other than `person` yet. `crawler` is
-- #213, `bot` #113 and `agent` #250. Unknown stays a person.
--
-- Stored fields, and why each is stored.
--   events.kind      the kind of the actor the event is of. The event
--                    statements of the reports read `events` alone (#158),
--                    so the kind has to be on the row they read. An event
--                    of a session has the kind its session's row holds,
--                    which the store copies to it in the transaction that
--                    writes it, under the session row's lock. An event with
--                    no session, such as a server event, has a kind of its
--                    own
--   sessions.kind    the kind of the session. The session metrics and the
--                    count of visitors from session rows read `sessions`
--                    alone, so the kind is on that row too. It is the one
--                    place a session's kind is decided. A later change of it
--                    (#113, #254) updates the row and then its events in one
--                    transaction
-- Every row already stored is a person. A declared bot of #57 and an event a
-- traffic rule of #114 marks `internal` were never stored, so the default
-- says what every row is, and no row is rewritten.
--
-- The checks are added `not valid`, so no row is read for them: every row
-- there is has the default, which passes, and a row written later, in an
-- old partition or in one made later, is held to them (`kinds.itest.ts`).
-- Validating them read every partition under the lock to prove what the
-- default already makes true.
--
-- THE INDEXES. Each index that a report reads with a condition on the kind
-- is split in two (the review of #249, the decision is in
-- docs/architecture.md, "Where the kind lives"):
--   the people index   the shape of 0011, with `where kind = 'person'`. It
--                      keeps its name and its size, because every row it
--                      holds is a person and it holds no kind, so a report of
--                      people reads exactly the pages it read before #249
--   the twin           `_other`, the same columns with the kind after the
--                      site, `where kind <> 'person'`. It holds the rows of
--                      every other kind, none today, so it is built over the
--                      whole table and holds nothing
-- A statement names the kind as a literal from the fixed list, never a
-- bound value, so the planner sees that the index's condition holds under
-- any plan, a generic one included. A request for people and other kinds
-- reads both, as two branches of one statement.
--
-- Of the indexes the reports read:
--   events_site_time_cover        split. Totals, series, the live count, the
--                                 Sites summary, the breakdowns by event
--                                 dimensions
--   events_site_path_visitor      split. Visitors by page
--   events_site_name_time         split. Breakdowns by event name, the
--                                 actors with an event
--   events_site_time_no_session   split. The events with no session in the
--                                 count of visitors from session rows. Its
--                                 condition `session_id is null` stays
--   sessions_site_started_cover   split. Session metrics, visitors from
--                                 session rows, the actors list
--   sessions_site_landing_page    split. Visitors by entry page
--   sessions_site_exit_page       split. Visitors by exit page
--   events_site_server_time       not changed. The actors list reads the
--                                 server events of a site through it and
--                                 reads each from the table for its user id
--                                 anyway, so the kind is checked on a row
--                                 already read. The count a traffic rule's
--                                 share is measured against reads every
--                                 kind through it
--   sessions_site_long            not changed. The sessions that last a day
--                                 or longer are few, and each is read from
--                                 the table for its dimension anyway
--
-- Measured on 2026-12-11 on a copy of the demo data at 1,980,247 events and
-- 645,231 sessions of 24 sites (`demo:seed --seed baseline --events
-- 2000000`), Postgres 19 held to one core and 1 GiB, as 0011 was, on a Mac.
--
--   statement                           time      size after
--   the four `alter table`              0.05 s
--   events_site_time_cover              3.45 s    260 MB, as before
--   events_site_time_cover_other        0.57 s    224 kB, empty
--   events_site_path_visitor            4.25 s    190 MB, as before
--   events_site_path_visitor_other      0.44 s    224 kB
--   events_site_name_time               4.49 s    136 MB, as before
--   events_site_name_time_other         0.41 s    224 kB
--   events_site_time_no_session         0.51 s    248 kB
--   events_site_time_no_session_other   0.48 s    224 kB
--   sessions_site_started_cover         0.96 s    111 MB, as before
--   sessions_site_started_cover_other   0.14 s    8 kB
--   sessions_site_landing_page          2.80 s    93 MB, as before
--   sessions_site_landing_page_other    0.10 s    8 kB
--   sessions_site_exit_page             0.74 s    93 MB, as before
--   sessions_site_exit_page_other       0.09 s    8 kB
--   analyze of the two columns          0.88 s
--   the whole file                      20.5 s
--
-- About 10 s for each million events. The first layout of #249, the kind as
-- the second column of nine indexes, took 17.8 s on the same data. The
-- database grew from 1,718 MB to 2,497 MB while the file ran, because the
-- old indexes are kept until the transaction commits, and was 1,499 MB after,
-- because an index built at once is smaller than one that grew with its
-- rows. So an upgrade needs free disk of about the size of the indexes it
-- builds, and about `max_wal_size` more for the write-ahead log, or it fails,
-- is rolled back, and fails again on every boot until there is room. Larger
-- installs are estimates.
--
-- On three databases from one seed (`main`, the first layout and this one),
-- the Overview statements of the busiest site read on this one exactly the
-- pages they read on `main`, and the indexes are the size they are on
-- `main`. 913 report answers were the same.
--
-- What it costs on a table that holds rows. Each `alter table` takes an
-- ACCESS EXCLUSIVE lock on its table, and on every partition of `events`,
-- until the migrations' transaction commits. A column with a constant
-- default rewrites no row. Each index is dropped and built again, and each
-- twin is built, and every build reads each partition once. The migrations
-- run at boot, before the server listens, so nothing reads or writes the
-- tables meanwhile, and the boot of the new version takes as long as the
-- work. It cannot run while a server takes traffic.

alter table events
	add column kind text not null default 'person';
alter table events
	add constraint events_kind_check
		check (kind in ('person', 'agent', 'bot', 'crawler')) not valid;

alter table sessions
	add column kind text not null default 'person';
alter table sessions
	add constraint sessions_kind_check
		check (kind in ('person', 'agent', 'bot', 'crawler')) not valid;

drop index events_site_time_cover;
create index events_site_time_cover
	on events (site_id, received_at)
	include (visitor_id, session_id, type, path)
	where kind = 'person';
create index events_site_time_cover_other
	on events (site_id, kind, received_at)
	include (visitor_id, session_id, type, path)
	where kind <> 'person';

drop index events_site_path_visitor;
create index events_site_path_visitor
	on events (site_id, path, visitor_id, received_at)
	where kind = 'person';
create index events_site_path_visitor_other
	on events (site_id, kind, path, visitor_id, received_at)
	where kind <> 'person';

drop index events_site_name_time;
create index events_site_name_time
	on events (site_id, name, received_at)
	where kind = 'person';
create index events_site_name_time_other
	on events (site_id, kind, name, received_at)
	where kind <> 'person';

drop index events_site_time_no_session;
create index events_site_time_no_session
	on events (site_id, received_at)
	include (visitor_id)
	where session_id is null and kind = 'person';
create index events_site_time_no_session_other
	on events (site_id, kind, received_at)
	include (visitor_id)
	where session_id is null and kind <> 'person';

drop index sessions_site_started_cover;
create index sessions_site_started_cover
	on sessions (site_id, started_at)
	include (
		id, visitor_id, last_activity_at,
		channel, source, utm_source, utm_medium, utm_campaign,
		bounce, duration_seconds, pageviews
	)
	where kind = 'person';
create index sessions_site_started_cover_other
	on sessions (site_id, kind, started_at)
	include (
		id, visitor_id, last_activity_at,
		channel, source, utm_source, utm_medium, utm_campaign,
		bounce, duration_seconds, pageviews
	)
	where kind <> 'person';

drop index sessions_site_landing_page;
create index sessions_site_landing_page
	on sessions (site_id, started_at)
	include (id, visitor_id, last_activity_at, landing_page)
	where kind = 'person';
create index sessions_site_landing_page_other
	on sessions (site_id, kind, started_at)
	include (id, visitor_id, last_activity_at, landing_page)
	where kind <> 'person';

drop index sessions_site_exit_page;
create index sessions_site_exit_page
	on sessions (site_id, started_at)
	include (id, visitor_id, last_activity_at, exit_page)
	where kind = 'person';
create index sessions_site_exit_page_other
	on sessions (site_id, kind, started_at)
	include (id, visitor_id, last_activity_at, exit_page)
	where kind <> 'person';

-- The statistics of the new column. Without them Postgres guesses that a
-- kind holds half a percent of the rows, and a partition that is no longer
-- written to is never analyzed again by autovacuum, so a report of another
-- kind would be planned on that guess for good. This samples the column
-- only, in each partition and in the partitioned table.
analyze events (kind);
analyze sessions (kind);
