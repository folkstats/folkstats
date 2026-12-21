-- Late resolution and the three kinds of unexplained money (issue #24).
--
-- Money can arrive before its story. A row that is not attributed is resolved
-- again when a link for its user arrives, on a schedule for a settle window
-- after it was received, and on an explicit recompute. A row that stays
-- unexplained is stored with one of three named states. See "Money that
-- arrives before its story" in docs/architecture.md.
--
--   attributed       a first touch was found or copied. Fixed, as #18 built it
--   before_install   not attributed, and the payer's first money moved before
--                    the site started collecting
--   no_web_session   not attributed, not before install, the money resolved
--                    to an account, and no session of that account started at
--                    or before the money
--   unattributed     everything else
--
-- Stored fields added to sites, and why each is stored.
--   collecting_since the earliest stored time of an event of the site, the
--                    start "before install" is decided against. A server
--                    event keeps a `time` up to 24 hours back as its
--                    `received_at`, so when one is the site's first, this is
--                    up to 24 hours before the server first heard from it. Backfilled below
--                    from the events the site holds, and set the first time
--                    money is resolved on a site that has an event. It is
--                    stored, not read from the events each time, so the
--                    answer stays the same when old events are deleted. Null
--                    while the site has received no event, and then no money
--                    is called before install, because a label needs evidence
--
-- No other field is added. The state's column exists since 0023.
--
-- Indexes, each for one reader.
--   revenue_events_unexplained   the scheduled pass: the rows of a site that
--                                are not attributed, by when they were
--                                received. Attributed rows are not in it, so a
--                                pass with nothing to do reads an empty range
--   revenue_events_no_state      the rows stored before 0023, which the pass
--                                gives a state once, whatever their age
--   revenue_events_user_open     the link trigger: a user's rows that are not
--                                attributed
--
-- Locks. Replacing the checks takes an ACCESS EXCLUSIVE lock on
-- revenue_events and customers while their rows are checked, which are few.
-- The backfill reads the earliest event of each site through
-- events_site_time. The indexes are built inside the transaction, on a table
-- that is small. The migrations run at boot, before the server takes
-- requests.

alter table revenue_events
	drop constraint revenue_events_attribution_state,
	add constraint revenue_events_attribution_state check (
		attribution_state in (
			'attributed', 'before_install', 'no_web_session', 'unattributed'
		)
	);

alter table customers
	drop constraint customers_attribution_state,
	add constraint customers_attribution_state check (
		attribution_state in (
			'attributed', 'before_install', 'no_web_session', 'unattributed'
		)
	);

alter table sites
	add column collecting_since timestamptz;

update sites set collecting_since = (
	select min(e.received_at) from events e where e.site_id = sites.id
);

create index revenue_events_unexplained
	on revenue_events (site_id, received_at, id)
	where attribution_state is distinct from 'attributed';

create index revenue_events_no_state
	on revenue_events (site_id, id)
	where attribution_state is null;

create index revenue_events_user_open
	on revenue_events (site_id, user_id)
	where user_id is not null and attribution_state is distinct from 'attributed';
