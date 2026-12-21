-- Two indexes for the revenue reports (issue #65).
--
-- A purchase (a payment or a renewal above zero) is a new customer when it is
-- the first stored purchase of its customer id and of its account id, on the
-- same site and in the same mode, ordered by time and then by the row's id
-- (see "Reports and reconciliation" in docs/architecture.md). Each report
-- asks that once for each purchase in its range, as one probe of an index
-- that holds one customer's purchases in that order, so the work grows with
-- the purchases and not with their square, whatever order they were stored
-- in. revenue_events_customer (0020) has no time column, and a customer's
-- purchases stored newest first, as a backfill from a provider's list gives
-- them, made a year of 20,000 purchases of one customer run past the
-- 10 second limit of a query (review of #65).
--
--   revenue_events_customer_purchase   the purchases of one customer id of
--                                      one site, provider and mode, by time
--                                      and id
--   revenue_events_user_purchase       the purchases of one account id of
--                                      one site and mode, by time and id
--
-- No column is added and nothing is stored that was not stored before. Each
-- index holds only purchases that name its id, so it costs about one entry,
-- some 100 bytes with the uuid and the id text, for each such row.
--
-- Locks. The indexes are built inside the migration's transaction, without
-- `concurrently`, which a migration may not use. That holds a SHARE lock on
-- revenue_events while they are built, so a write of money waits, and the
-- server does not take requests before the migrations end. Building them
-- reads the table once each. At a few hundred thousand rows that takes well
-- under a second, and the lock goes unnoticed. At some millions of rows
-- the boot waits for many seconds, and at tens of millions for minutes,
-- with no money written meanwhile. Past a million rows an upgrade should
-- plan for that wait.

create index revenue_events_customer_purchase
	on revenue_events (site_id, provider, livemode, customer_ref, occurred_at, id)
	where customer_ref is not null
		and type in ('payment', 'renewal') and amount_minor > 0;

create index revenue_events_user_purchase
	on revenue_events (site_id, livemode, user_id, occurred_at, id)
	where user_id is not null
		and type in ('payment', 'renewal') and amount_minor > 0;
