-- The money of one account, for its journey (issue #210).
--
-- A user's journey shows the money whose row names the account by
-- `user_id`, in the order it moved, one page at a time. No index reached all
-- of one account's rows. `revenue_events_user_purchase` (0031) holds only
-- purchases above zero and `revenue_events_user_open` (0029) only rows that
-- are not attributed, so a journey would read the site's revenue rows to find
-- a refund or a zero invoice of the account. See "Money in a journey" in
-- docs/architecture.md.
--
--   revenue_events_user_time   every row of one account id of one site and
--                              mode, by time and id, the journey's order
--
-- No column is added and nothing is stored that was not stored before. The
-- index holds only rows that name an account, so it costs about one entry,
-- some 100 bytes with the uuid and the id text, for each such row. Money of
-- a checkout session is found through `revenue_events_session` (0023) and a
-- refund through its payment by `revenue_events_payment` (0020).
--
-- Locks. The index is built inside the migration's transaction, without
-- `concurrently`, which a migration may not use. That holds a SHARE lock on
-- revenue_events while it is built, so a write of money waits, and the server
-- does not take requests before the migrations end. Building it reads the
-- table once. At a few hundred thousand rows that takes well under a second.
-- At some millions of rows the boot waits for many seconds, with no money
-- written meanwhile, as for 0031.

create index revenue_events_user_time
	on revenue_events (site_id, livemode, user_id, occurred_at, id)
	where user_id is not null;
