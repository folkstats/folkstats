-- A lone first invoice holds its own checkout session aside (issue #277).
--
-- A site that reads the account id from the checkout
-- (`account_id_from: checkout_metadata`) gets the account of a subscription
-- only through the checkout's event. A first invoice that arrives before
-- that event is stored without its own checkout ids, so that it never
-- resolves on the session alone before the account comes, and both orders
-- end the same (review of #264). Before this, a first invoice whose checkout
-- never came lost those ids for good. Now the session they name is held
-- here, where no rule of attribution reads it, until one of two things ends
-- the hold. See "Money that arrives before its story" in
-- docs/architecture.md and "Invoices" in docs/stripe-notes.md.
--
--   1. The checkout arrives. Its fill brings the account or the checkout's
--      session, and the held session moves into `session_id` as the row is
--      resolved with both, as in the other order.
--   2. The checkout does not arrive. Four days after the server received the
--      invoice, the hourly pass moves the held session into `session_id` and
--      resolves the row again by the usual rules (#24). A row that is
--      attributed by then only loses the held session. Stripe retries a
--      failed delivery for up to three days in live mode, and one day is
--      margin.
--
-- Stored field added to revenue_events, and why it is stored.
--   held_session_id  the checkout session the first invoice's own ids named
--                    (the subscription's metadata), kept only when they
--                    named a stored session of the same site under that
--                    visitor id that was not marked as shared, checked when
--                    the invoice was written as any explicit ids are. The
--                    visitor id is checked and not stored. Never set
--                    together with `session_id`, never set by
--                    `POST /v1/revenue`, held for four days and one pass at
--                    most, and gone with its row
--
-- Index, for one reader.
--   revenue_events_held  the pass's part that ends holds, which reads a
--                        site's rows that hold a session by when they were
--                        received. Rows
--                        that hold none are not in it, so the part reads an
--                        empty range on almost every pass
--
-- Locks. Adding a nullable column with no default and a check that holds
-- for every row takes an ACCESS EXCLUSIVE lock on revenue_events while its
-- rows are checked, which are few. The migrations run at boot, before the
-- server takes requests.

alter table revenue_events
	add column held_session_id uuid,
	add constraint revenue_events_held_session check (
		held_session_id is null or session_id is null
	);

create index revenue_events_held
	on revenue_events (site_id, received_at, id)
	where held_session_id is not null;
