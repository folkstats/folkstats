-- Server events (issue #73). A site's own backend reports what happened with
-- no browser behind it, such as a sign-up through an API, through
-- `POST /v1/events` with an API key that holds the `ingest` scope.
--
-- Stored fields, and why each is stored.
--   events.origin    where the event came from, `browser` (the tracker and
--                    `POST /api/event`) or `server` (`POST /v1/events`).
--                    Freshness is worked out for each kind of source (#38),
--                    and a report must be able to tell the two apart. Every
--                    row written before this file came from a browser, and
--                    the default says so, so no row is rewritten
--   events.user_id   the site's own id for the account a server event is
--                    about, text the site's backend sent, 1 to 256
--                    characters. It is the actor of an event that has no
--                    browser behind it, which the actors API (#68) and the
--                    journey API (#74) read. Null for every browser event
--   server_event_keys.site_id    the site the key belongs to. A key is unique
--                                within one site only, because sites are
--                                walls. It goes with its site
--   server_event_keys.key        the idempotency key the sender made for one
--                                event, 1 to 128 letters, digits and `-_.:`.
--                                A retry that carries a key the site holds
--                                writes nothing
--   server_event_keys.stored_at  when the key was stored. A key older than
--                                48 hours no longer stops a retry, and the
--                                server deletes such keys lazily
--
-- A server event has no visitor and no session. It is not a visit, and the
-- visitor hash is never worked out for it, so visitor and session counts
-- leave it out. The check below holds that in the table itself.
--
-- The key cannot be a unique column of `events`. That table is partitioned
-- by month, and Postgres can hold a unique index on it only with the time in
-- it, which would let one key be stored once in each month. So the keys have
-- their own table, written in the same transaction as their events, so a key
-- is never stored without its event and an event never without its key.
--
-- What it costs on a table that holds rows. The one `ALTER TABLE` below takes
-- an ACCESS EXCLUSIVE lock on `events` and its partitions, so ingest and the
-- reports wait for it. Adding a column with a constant default rewrites no
-- row. Postgres then validates all three checks against the rows already
-- there in one pass over each partition, because they are in one statement
-- (seen on Postgres 19 on 2026-12-09 in `pg_stat_user_tables`, one sequential
-- scan of a partition, against two with the checks in two statements). The
-- lock is held until the migration's transaction ends. `create index` after
-- it reads each partition once more to build the partial index. The time of
-- both grows with the number of events, and was not measured at size.

alter table events
	add column origin text not null default 'browser'
		check (origin in ('browser', 'server')),
	add column user_id text
		check (user_id is null or char_length(user_id) between 1 and 256),
	add constraint events_server_has_no_visit check (
		origin = 'browser'
		or (visitor_id is null and session_id is null)
	);

-- The latest server event of a site, for freshness. Only server events are
-- in it, so it stays as small as they are few.
create index events_site_server_time
	on events (site_id, received_at)
	where origin = 'server';

create table server_event_keys (
	site_id uuid not null references sites (id) on delete cascade,
	key text not null check (key ~ '^[A-Za-z0-9._:-]{1,128}$'),
	stored_at timestamptz not null,
	primary key (site_id, key)
);

-- For the lazy delete of keys older than 48 hours.
create index server_event_keys_stored_at on server_event_keys (stored_at);
