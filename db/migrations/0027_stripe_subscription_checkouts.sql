-- What a subscription's checkout said, kept for its first invoice (#264).
--
-- A Stripe checkout in `subscription` mode moves no money. Its money comes on
-- the subscription's invoices, and the first invoice carries neither the
-- account id nor the checkout ids the checkout session holds. So the
-- webhook keeps them here, keyed on the subscription, and the first invoice
-- reads them when it is mapped. When the invoice came first, the checkout's
-- event fills the stored row through the revenue store's repeat instead. See
-- "Stripe adapter" in `docs/architecture.md` and `docs/stripe-notes.md`.
--
-- Stored fields, and why each is stored.
--   stripe_subscription_checkouts.site_id          the site whose webhook
--                                                  verified the checkout. A
--                                                  link is read only for the
--                                                  same site, and goes with it
--   stripe_subscription_checkouts.livemode         the mode of the checkout.
--                                                  Test money never reads a
--                                                  live link, nor the reverse
--   stripe_subscription_checkouts.subscription_ref the subscription id Stripe
--                                                  gave, which the invoice
--                                                  names too. Letters, digits
--                                                  and `-_.:` only
--   stripe_subscription_checkouts.user_id          the site's own account id,
--                                                  read from where the site's
--                                                  `stripe` setting says, or
--                                                  null. Stored on the first
--                                                  payment's row as on any
--                                                  money with an account
--   stripe_subscription_checkouts.visitor_id       the checkout's visitor id,
--                                                  32 lower case hex
--                                                  characters, or null. A
--                                                  revenue row never stores
--                                                  it. It is kept here
--                                                  because the ids are checked
--                                                  against the stored sessions
--                                                  only when the first invoice
--                                                  is written, which may be
--                                                  later
--   stripe_subscription_checkouts.session_id       the checkout's session id,
--                                                  a lower case UUID, or null,
--                                                  for the same reason
--   stripe_subscription_checkouts.created_at       when the link was first
--                                                  stored
--
-- The first link stored for a subscription is kept, and a repeat of the
-- checkout changes nothing.
--
-- A link is kept no longer than needed (review of #264), because the account
-- id and the visitor id are of no use once the first payment holds them.
--   - The webhook deletes it once its first payment is written with what it
--     said, from the invoice's event or the checkout's fill.
--   - The webhook deletes it when an invoice of its subscription is counted
--     on this site as another site's, another product's or untagged, so a
--     site keeps nothing of a buyer whose money is not its own.
--   - The job `old_stripe_links` deletes a link stored more than 21 days
--     ago. Stripe makes the first invoice with the subscription, a bank
--     debit can take up to 14 days to confirm, and Stripe retries a failed
--     delivery for up to three days, so with four days of margin a link
--     past that belongs to an invoice that never came.
--   - When another product's invoice comes before its checkout, the
--     checkout's link is kept until the job deletes it or a replay of that
--     invoice does, so it is bounded by the job.
--   - It goes with its site. No name, email, amount, metadata or other text
-- of the checkout is stored.
--
-- Locks. A new table, which no running query reads.

create table stripe_subscription_checkouts (
	site_id uuid not null references sites (id) on delete cascade,
	livemode boolean not null,
	subscription_ref text not null check (subscription_ref ~ '^[A-Za-z0-9._:-]{1,255}$'),
	user_id text check (
		user_id is null or (
			char_length(user_id) between 1 and 256 and user_id !~ '[[:cntrl:]]'
		)
	),
	visitor_id text check (visitor_id is null or visitor_id ~ '^[0-9a-f]{32}$'),
	session_id uuid,
	created_at timestamptz not null default now(),
	constraint stripe_subscription_checkouts_ids check (
		(visitor_id is null) = (session_id is null)
	),
	primary key (site_id, livemode, subscription_ref)
);
