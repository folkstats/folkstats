-- The tax of a refund, and refunds that wait for their payment (issue #265).
--
-- A Stripe refund carries its tax and does not say how much of it is tax,
-- while `amount_minor` is without tax. The owner decided on 2026-12-11
-- (option B of D2) that a refund is scaled by its own payment's ratio of the
-- amount without tax to the total with tax, marked as estimated when that is
-- not exact, and held until the payment's figures are known. See "D2, the
-- tax of a refund" in docs/architecture.md and "Refunds" in
-- docs/stripe-notes.md.
--
-- Stored fields added to revenue_events, and why each is stored.
--   amount_with_tax_minor  for a payment or a renewal, the total the customer
--                          paid with tax, the `g` its scaled refunds are
--                          scaled by. For a refund, a dispute or a reversal,
--                          the amount as the provider or the sender gave it,
--                          with its tax, kept beside the scaled amount so the
--                          fact is never lost and reconciliation (#81) can
--                          compare it with the provider's own totals (added
--                          by the orchestrating session, the owner can
--                          overrule). Null when the sender did not say, and
--                          for every row stored before this migration. Never
--                          below `amount_minor`
--   amount_scaled          true when `amount_minor` was scaled from
--                          `amount_with_tax_minor` by the payment's figures.
--                          Only such rows are worked out again when another
--                          refund of their payment arrives, so a row whose
--                          sender gave its own amount without tax is never
--                          changed
--   amount_estimated       true when the scaled amount is an estimate, a
--                          partial refund of a payment that carries tax.
--                          Answered with the row by
--                          `POST /v1/sites/{id}/query/revenue/rows` and
--                          shown by `molted-metrics revenue list`. The
--                          Revenue page shows it with #339
--
-- Stored fields of revenue_held_refunds, a scaled refund that waits for its
-- payment to be stored with its total with tax in the same currency. The
-- reason it waits is worked out from the stored rows when it is read, so it
-- is never stored and never goes stale.
--   site_id, provider, livemode, provider_object_id, type
--                          the refund, as it will be keyed in revenue_events
--   payment_object_id      the payment it names, which releases it
--   occurred_at            the refund's own time at the provider, which also
--                          orders a payment's refunds
--   received_at            when the server first received it, so the wait is
--                          seen to age
--   amount_with_tax_minor  the amount as the provider sent it
--   currency               its currency, never converted
-- It is released in the transaction that stores its payment or fills the
-- payment's figures, and goes with its site. Two other things end its wait,
-- and each is counted. A payment this site counts as another site's
-- (`stripe_refund_other_site`), and a row of the same refund stored through
-- another door, such as `POST /v1/revenue`, which then carries the money
-- (`revenue_held_refund_stored`). No name, reason text, metadata or other
-- text of a refund is stored.
--
-- Stored fields of stripe_other_payments, the payment intent of a one-off
-- checkout a site counted as another site's or as untagged, so that a refund
-- of it on an account several sites share is counted and never waits.
--   site_id, livemode      the site and mode that counted it
--   payment_ref            the payment intent id, letters, digits and `-_.:`
--   created_at             when it was first counted. The job
--                          `old_stripe_links` deletes it after 400 days
--
-- Locks and cost. The `alter table` takes an ACCESS EXCLUSIVE lock on
-- revenue_events until the transaction of the boot ends. Adding the three
-- columns changes only the catalogue, because a nullable column and a column
-- with a constant default need no rewrite of the table. The two checks are
-- validated by reading every row of revenue_events once, and the partial
-- index reads every row once more and finds none. So on a table of many rows
-- the migration costs two full scans of revenue_events, and no row of it can
-- be read or written meanwhile. Measured twice on 2026-12-11 on 1,000,000
-- rows (521 MB) with a warm cache, the `alter table` took 236 to 322 ms and
-- the partial index 250 to 313 ms, under a second in all. A cold cache
-- reads the table from disk and takes longer. The two tables are new. The migrations run at boot, before the
-- server takes requests, so the cost is a longer boot.

alter table revenue_events
	add column amount_with_tax_minor bigint,
	add column amount_scaled boolean not null default false,
	add column amount_estimated boolean not null default false,
	add constraint revenue_events_amount_with_tax check (
		amount_with_tax_minor is null or (
			amount_with_tax_minor between 0 and 9007199254740991
			and amount_with_tax_minor >= amount_minor
		)
	),
	-- Only a refund, a dispute or a reversal is scaled, and it keeps what it
	-- was scaled from. Only a scaled row is an estimate.
	add constraint revenue_events_amount_scaled check (
		(not amount_scaled or (
			type in ('refund', 'dispute', 'dispute_reversed')
			and amount_with_tax_minor is not null
		))
		and (not amount_estimated or amount_scaled)
	);

-- The scaled refunds of one payment, which a refund of it works out again.
create index revenue_events_scaled
	on revenue_events (site_id, provider, livemode, payment_object_id)
	where amount_scaled;

create table revenue_held_refunds (
	site_id uuid not null references sites (id) on delete cascade,
	provider text not null check (provider ~ '^[a-z][a-z0-9_]{0,31}$'),
	livemode boolean not null,
	provider_object_id text not null check (
		provider_object_id ~ '^[A-Za-z0-9._:-]{1,255}$'
	),
	type text not null check (type in ('refund', 'dispute', 'dispute_reversed')),
	payment_object_id text not null check (
		payment_object_id ~ '^[A-Za-z0-9._:-]{1,255}$'
	),
	occurred_at timestamptz not null check (occurred_at >= '2000-01-01T00:00:00Z'),
	received_at timestamptz not null,
	amount_with_tax_minor bigint not null check (
		amount_with_tax_minor between 0 and 9007199254740991
	),
	currency text not null check (currency ~ '^[A-Z]{3}$'),
	primary key (site_id, provider, livemode, provider_object_id, type)
);

-- The refunds a payment releases.
create index revenue_held_refunds_payment
	on revenue_held_refunds (site_id, provider, livemode, payment_object_id);

create table stripe_other_payments (
	site_id uuid not null references sites (id) on delete cascade,
	livemode boolean not null,
	payment_ref text not null check (payment_ref ~ '^[A-Za-z0-9._:-]{1,255}$'),
	created_at timestamptz not null,
	primary key (site_id, livemode, payment_ref)
);

-- The job's delete of old rows.
create index stripe_other_payments_created
	on stripe_other_payments (created_at);
