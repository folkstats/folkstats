-- The drop counters of ingest (issue #66).
--
-- `POST /api/event` answers 202 to everything, so an event it refuses would
-- otherwise disappear without a trace. Every drop has a reason, a fixed word
-- from the closed list in `packages/core/src/drops.ts`, and its count is
-- added here by site, UTC day and reason, so the owner, `doctor` (#97) and an
-- agent can see what was refused and why, and a count survives a restart.
--
-- Stored fields, and why each is stored.
--   ingest_drops.site_id  the site the drop named. Null for a drop that named
--                         no site, such as an unknown site key, which belongs
--                         to the install. A site's rows go with the site
--   ingest_drops.day      the UTC day of the drops
--   ingest_drops.reason   why, one word of the fixed list. Never a value from
--                         a request
--   ingest_drops.count    how many, added to by the server about once a
--                         second
--
-- No address, hash of an address, user agent, path, host name, event name,
-- property or site key from a request is stored. The rate limits hash the
-- address in memory only, and that hash is never written anywhere.
--
-- A null site is one install row for each day and reason, so the key treats
-- nulls as equal.
--
-- Locks. A new table, which no running query reads.

create table ingest_drops (
	site_id uuid references sites (id) on delete cascade,
	day date not null,
	reason text not null check (reason ~ '^[a-z][a-z_]{0,47}$'),
	count bigint not null check (count > 0),
	constraint ingest_drops_key unique nulls not distinct (site_id, day, reason)
);

-- The install's rows are read by day too, and they have no site to lead with.
create index ingest_drops_day on ingest_drops (day);
