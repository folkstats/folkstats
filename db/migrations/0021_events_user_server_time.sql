-- The server events of one user, for the journey of an account (issue #74).
--
-- A user's journey holds the server events whose `user_id` is that user,
-- in order of time. Without this index Postgres read every server event of
-- the site through `events_site_server_time` and kept the user's. No field
-- is added.
--
-- Measured on 2026-12-10 on a shared machine with 4 cores, Postgres 19.0,
-- the demo data at 1,004,770 events and 300,000 server events added by hand
-- to the busiest site, spread over 3,000 users (the demo data holds 49 on
-- that site, too few to see a difference). The first page of the journey of
-- a user with 100 server events took 68 ms (median of 7) over HTTP without
-- the index and 30 ms with it, and a user with no event took 67 ms and 28 ms.
-- The time without it grows with the number of server events of the site.
-- The index took 0.5 s to build and holds 16 MB.
--
-- Locks. `create index` on the partitioned table takes a SHARE lock on
-- `events` and each partition, so writes wait while it builds, and the lock
-- is held until the migrations commit. The migrations run at boot, before
-- the server takes events, so no event is turned away, but the boot waits
-- for the build. It reads only the server events, the rows the partial
-- index holds, after a scan of each partition.

create index events_site_user_server_time
	on events (site_id, user_id, received_at)
	where origin = 'server';
