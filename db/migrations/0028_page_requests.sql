-- Page requests reported by a site's own server (issue #89). The site's
-- backend reports a page request it served through `POST /v1/page-requests`
-- with an API key that holds the `ingest` scope, passing on the browser's
-- address and user agent. The server makes the visitor id and the session a
-- browser event would make from them, and drops both.
--
-- Stored fields, and why each is stored.
--   events.origin    gains the value `request`, a page view that a site's
--                    server reported. It is told apart from `browser`
--                    because the freshness of the script must not look
--                    alive when only the server reports, because the host
--                    names the script was seen on must not count it, and
--                    because the rule against counting a page twice matches
--                    a page view from one origin with one from the other.
--                    No other field is added. The address and the user
--                    agent are not stored, and neither is any hash of them
--                    beyond the visitor id every browser event has
--
-- The checks. A server event still has no visitor and no session. A page
-- request always has both, because it is a visit like a browser's page view.
-- The checks are replaced, not loosened. A browser event is held to nothing
-- new, and every row already stored passes them.
--
-- The partial index holds the page requests only. The store finds the row of
-- a page request through it when the script's page view of the same page
-- takes its place, which turns the row into a browser event (see
-- "Script-free collection" in docs/architecture.md).
--
-- The latest event of each kind (#38, #73, #89). Every query answer and the
-- Sites page show the freshness of each kind of source. Before this file the
-- latest browser event of a site whose latest event was from its server was
-- found by walking the site's events from the newest down to the first one
-- from a browser, which reads its whole history when it has no script. The
-- docs named the change for that, a stored time for each kind.
--   site_latest_events.site_id   the site. It goes with its site
--   site_latest_events.origin    `browser`, `server` or `request`
--   site_latest_events.at        the latest time an event of that kind was
--                                written for the site. The store raises it
--                                in the transaction that writes the events,
--                                and never lowers it
-- No visitor, address or text a visitor wrote is in it. A page request that
-- the script's page view took the place of leaves its time here, because the
-- site's server did report it.
--
-- What it costs on a table that holds rows. The one `ALTER TABLE` below takes
-- an ACCESS EXCLUSIVE lock on `events` and its partitions, so ingest and the
-- reports wait for it. Dropping a check reads nothing. Postgres validates the
-- three new checks against the rows already there in one pass over each
-- partition, because they are in one statement, as in 0014. `create index`
-- reads each partition once more and holds only the rows it selects, none on
-- an install that has never had a page request. The fill of
-- `site_latest_events` reads the table once more. The time of all three grows
-- with the number of events, and was not measured at size.

alter table events
	drop constraint events_origin_check,
	drop constraint events_server_has_no_visit,
	add constraint events_origin_check
		check (origin in ('browser', 'server', 'request')),
	add constraint events_server_has_no_visit check (
		origin <> 'server'
		or (visitor_id is null and session_id is null)
	),
	add constraint events_request_has_visit check (
		origin <> 'request'
		or (visitor_id is not null and session_id is not null)
	);

create index events_site_request_time
	on events (site_id, received_at)
	where origin = 'request';

create table site_latest_events (
	site_id uuid not null references sites (id) on delete cascade,
	origin text not null check (origin in ('browser', 'server', 'request')),
	at timestamptz not null,
	primary key (site_id, origin)
);

-- Filled once from the events already stored, one pass over the table.
insert into site_latest_events (site_id, origin, at)
select site_id, origin, max(received_at)
from events
group by site_id, origin;
