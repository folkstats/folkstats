-- Indexes for the reports (issue #158). The timing run of #52 missed its mark
-- because every report read every event of the months in its range, all
-- sites' rows, to pick out one site's, and then went to the table for each
-- row. These indexes hold what a report reads, so a statement reads one
-- site's part of an index and nothing else. No field is added.
--
-- Sizes and build times were measured on 2026-12-08 on 5,121,045 events and
-- 1,653,304 sessions of 24 sites, with Postgres held to one core and 1 GiB.
-- Times of statements are for the busiest site, 1,259,516 events and 400,272
-- sessions in 90 days, with the table in the order the rows arrived.
--
--   events_site_time_cover        507 MB, built in 8.4 s
--     One site's events in a range of time, with the four columns the
--     reports count from them: the visitor id, the session id, the type and
--     the path. Totals and a series of visitors and page views read it alone.
--     Totals took 1,490 ms through the index it replaces and 330 ms through
--     this one. The session id is there for a report filtered by a session
--     dimension, which joins events to sessions (360 ms with it, 670 ms
--     without). The path is there for page views by page (210 ms with it,
--     490 ms without) and costs 49 MB.
--   events_site_path_visitor      378 MB, built in 12.6 s
--     One site's events in order of path and visitor id. Visitors by page
--     are counted by walking it, with nothing to sort: 300 ms, where the
--     index above alone took 800 to 1,000 ms and spilled to disk.
--   events_site_time_no_session   256 kB, built in 1.4 s
--     Only the events that belong to no session, which are few. Visitors by
--     a session dimension are counted from the session rows, and this finds
--     the events that have no session row to be counted from (210 ms with
--     it, 380 ms without).
--   sessions_site_started_cover   210 MB, built in 3.3 s
--     One site's sessions by start, with what most reports read from a
--     session: its id, its visitor id, its last activity, the channel, the
--     source, three of the five campaign values and the three numbers the
--     session metrics are made of. Visitors by channel took 540 ms through
--     the index it replaces and 220 ms through this one, and the session
--     totals 360 ms and 90 ms. The referrer's host, the campaign term and
--     content and the two pages are left out because they do not fit (see
--     "How wide an entry can be" below). A dimension left out costs a visit
--     to the table for every session. Visitors by the referrer's host, the
--     campaign term or the campaign content took 214 to 330 ms that way,
--     against 209 to 253 ms when they were in the index. The source and the
--     campaign are kept because the Overview asks for them.
--   sessions_site_landing_page    178 MB, built in 2.8 s
--   sessions_site_exit_page       178 MB, built in 2.3 s
--     The same sessions with the entry page, or the exit page, and nothing
--     but what the count of visitors from sessions needs beside it. A page
--     does not fit in one entry with the dimensions above. Visitors by entry
--     page took 210 to 260 ms through its index and 274 to 276 ms from the
--     table, by exit page 207 to 248 ms and 292 to 304 ms, and a site of
--     604,000 events in Kolkata's time zone 102 to 126 ms and 144 to 167 ms. A flush of
--     500 events took a few ms more with the two (47 to 70 ms in the
--     median against 42 to 45 ms).
--   sessions_site_long            8 kB, built in 0.3 s
--     Only the sessions that last 24 hours or longer. A report has to find
--     the sessions that were open when its range starts or ends. Those are
--     searched by start time within 24 hours of the edge, and beyond that
--     only here, so the search does not grow with the site's history. The
--     seeded data holds no such session. A crawler that never pauses for 30
--     minutes makes one.
--
-- Dropped, because a new index starts with the same columns and does
-- everything the old one did:
--   events_site_time       271 MB, from 0004. events_site_time_cover replaces it
--   sessions_site_started   86 MB, from 0005. sessions_site_started_cover replaces it
-- While both exist the planner still takes the old, smaller one where the
-- extra columns are of no use, most of all for the latest event of a site
-- (20,000 scans in a run of every kind of request, against 1,600 of the new
-- index). Without the old one the same statements read the new one in the
-- same time: the latest event 4 ms both ways, the live count under 1 ms, the
-- Sites summary 210 to 240 ms, the session totals 76 to 79 ms. So nothing is
-- slower for the drop, and every write to the two tables keeps one index
-- fewer.
--
-- How wide an entry can be. A btree entry holds at most 2,704 bytes on 8 kB
-- pages, the columns it carries included, and a wider one is refused with
-- SQLSTATE 54000. On a row that is already there this file would fail and
-- the server would not boot. On a row written later the row would not be
-- stored. So every index here stays under 2,448 bytes, 256 short of the
-- limit, for the widest row the tables accept. That row has every text
-- column at its length check in characters, at four bytes a character (the
-- tables count characters, and the demo seed or any writer that is not
-- ingest may use characters of four bytes), none of it compressed, each
-- value with a length word of four bytes and the most padding its alignment
-- can cost, and 16 bytes of entry header. Worked out in
-- `index-row-size.test.ts` from the caps the code holds:
--   events_site_time_cover        2,156 bytes (a path is 2,055 of them)
--   events_site_path_visitor      2,125
--   sessions_site_started_cover   2,375 (the source 1,019, a campaign value 407)
--   sessions_site_landing_page    2,156, and sessions_site_exit_page the same
-- The session index as first written held every dimension and was 8,318
-- bytes at the worst. The ten dimensions without the pages are 4,208, the
-- two pages alone with the five columns every count needs 4,211, and the
-- index above with the referrer's host added 3,394. Through ingest alone a
-- path is ASCII and a campaign value at most 300 bytes, and a page view
-- within those caps already made an entry of 2,968 bytes for the first
-- version, which is how this was found.
--
-- Together the database grew from 2,291 MB to 3,187 MB at that size, with
-- the tables freshly written, when the session index held every dimension
-- in one. The three session indexes that replace it are 292 MB more.
--
-- The indexes are built with a plain `create index`, inside the transaction
-- the migrations run in, so writes to events and sessions wait until it
-- ends. The server migrates before it listens, so that is the server's own
-- boot. On the data above the whole file took 34 s, the repair at the end
-- 6 s of it. An install with no rows does not notice it.
--
-- An index on the partitioned table is made on every partition, and on
-- every partition made later, with its included columns and its condition.

create index events_site_time_cover
	on events (site_id, received_at)
	include (visitor_id, session_id, type, path);

create index events_site_path_visitor
	on events (site_id, path, visitor_id, received_at);

create index events_site_time_no_session
	on events (site_id, received_at)
	include (visitor_id)
	where session_id is null;

create index sessions_site_started_cover
	on sessions (site_id, started_at)
	include (
		id, visitor_id, last_activity_at,
		channel, source, utm_source, utm_medium, utm_campaign,
		bounce, duration_seconds, pageviews
	);

create index sessions_site_landing_page
	on sessions (site_id, started_at)
	include (id, visitor_id, last_activity_at, landing_page);

create index sessions_site_exit_page
	on sessions (site_id, started_at)
	include (id, visitor_id, last_activity_at, exit_page);

-- The condition is written as the statement writes it, so the planner can
-- tell that the index answers it. 24 hours and not "1 day", which is 23 or 25
-- hours on the day the clocks change.
create index sessions_site_long
	on sessions (site_id, last_activity_at)
	where (last_activity_at - started_at) >= interval '24 hours';

drop index events_site_time;
drop index sessions_site_started;

-- A session row covers its events from now on, because the store widens the
-- row to the events it writes (issue #158). The count of visitors from
-- session rows rests on that. Two rare cases could leave an older row short:
-- a clock that stepped back between two events of a session, and a session
-- read from the table while newer events of it were still waiting to be
-- written. This widens any such row to its events, once. It reads every
-- event (5.1 s on the data above) and changed no row of the seeded data.
-- An event counts for a session only on the session's own site. Sites are
-- walls, and an event of another site that names the same id is not one of
-- the session's events.
update sessions s
set started_at = least(s.started_at, x.first_at),
	last_activity_at = greatest(s.last_activity_at, x.last_at),
	duration_seconds = floor(extract(epoch from (
		greatest(s.last_activity_at, x.last_at) - least(s.started_at, x.first_at)
	)))::integer
from (
	select e.site_id, e.session_id, min(e.received_at) as first_at, max(e.received_at) as last_at
	from events e
	where e.session_id is not null
	group by e.site_id, e.session_id
) x
where x.session_id = s.id
	and x.site_id = s.site_id
	and (x.first_at < s.started_at or x.last_at > s.last_activity_at);
