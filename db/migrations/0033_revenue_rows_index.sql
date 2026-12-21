-- The index of the list of a site's revenue rows (issue #310).
--
-- `POST /v1/sites/{id}/query/revenue/rows` lists one site's money of one
-- mode, newest first by `occurred_at` and then by the row's id, a page at a
-- time with a cursor that holds the time and the id of the last row sent.
-- `revenue_events_site_time` (0020) has no id, so a page of it had to sort
-- the rows of each instant, and the cursor's place could not be part of the
-- index's condition. This index holds the same columns and the id after
-- them, so a page is read backwards from the end of the range or from the
-- cursor's place, and stops one row past the page.
--
--   revenue_events_site_time_id   a site's money of one mode by time and id
--
-- It holds what `revenue_events_site_time` holds and more, in the same
-- order, so every report that read that index reads this one the same way,
-- and that index is dropped. No column is added and nothing is stored that
-- was not stored before. An entry is about 16 bytes larger than before, the
-- uuid of the row.
--
-- Locks. The index is built inside the migration's transaction, without
-- `concurrently`, which a migration may not use. That holds a SHARE lock on
-- revenue_events while it is built, so a write of money waits, and the drop
-- takes an ACCESS EXCLUSIVE lock for a moment. The server does not take
-- requests before the migrations end. Building it reads the table once. At a
-- few hundred thousand rows that takes well under a second. Past a million
-- rows an upgrade should plan for a wait of some seconds, and at tens of
-- millions for minutes, with no money written meanwhile.

create index revenue_events_site_time_id
	on revenue_events (site_id, livemode, occurred_at, id);

drop index revenue_events_site_time;
