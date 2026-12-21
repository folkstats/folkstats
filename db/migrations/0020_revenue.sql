-- Revenue events and customers (issue #14).
--
-- One row per movement of money, in a shape no provider owns, written by
-- `POST /v1/revenue` with a key that holds the `revenue` scope, and later by
-- the Stripe adapter (#36). See "The revenue event" in docs/architecture.md.
-- The attribution snapshot and its state are added by #18 and #24, which
-- compute them. Nothing here is computed.
--
-- A row is unique on its site, its provider, livemode, the provider's money
-- object and the kind of movement, never on a webhook event. So a replay, or
-- a second event about the same invoice, cannot count twice. A payment and a
-- renewal of one object are one movement. A dispute and the reversal that
-- ends it are two movements of one dispute object, so both are kept. A
-- repeat about a stored object may fill a settled pair or a ref the row lacks,
-- and never changes a value it holds (`decideRepeat` in the server).
--
-- Stored fields of revenue_events, and why each is stored.
--   id                    the row, for #18 and #24 to resolve one row later
--   site_id               the site the money belongs to. Rows go with the site,
--                         and a key restricted to a site never writes another
--   provider              who moved the money, such as `stripe`, a short lower
--                         case word. The money object is unique per provider
--   provider_object_id    the provider's id of the invoice, payment, refund or
--                         dispute. What a replay is recognised by
--   type                  payment, renewal, refund, dispute or
--                         dispute_reversed. It gives the direction, so the
--                         amount is never negative
--   movement              made from the type by the database. A renewal is a
--                         payment. Part of the unique key
--   payment_object_id     the payment a refund, a dispute or a reversal is
--                         about, so a refund nets against its payment (#18,
--                         #65). Null for a payment or a renewal. It may name
--                         a payment that is not stored yet, and a read shows
--                         that, so such money is never dropped
--   occurred_at           when the money moved at the provider, from
--                         2000-01-01. Reports count money by it, and a repeat
--                         never changes it
--   received_at           when the server stored the row. A late webhook and
--                         the settle window of #24 tell the two apart
--   amount_minor          the amount in the currency's minor unit, excluding
--                         tax, from 0 up to 2^53 - 1, the largest whole number
--                         JSON carries exactly
--   currency              the ISO 4217 code of the amount
--   settled_amount_minor  what the provider settled it as, when it says.
--                         Reports use it for the site's base currency and
--                         never convert with a rate of their own
--   settled_currency      the currency of the settled amount. Both or neither
--   livemode              real money or test money. They are stored apart,
--                         and a read shows live money unless it asks
--   customer_ref          the provider's customer id. Renewals and refunds
--                         find the customer's snapshot by it (#18)
--   subscription_ref      the provider's subscription id, which ties a
--                         renewal to the first payment of the subscription
--   product_ref           the provider's product or price id, for revenue by
--                         product
--   user_id               the site's own id for the account, when the sender
--                         knows it. The first way money is resolved to a
--                         journey (#18). Shown as text and never as markup
--
-- Stored fields of customers, and why each is stored.
--   site_id, provider, livemode, customer_ref
--                         the customer, as the provider names it. #18 copies
--                         the first touch and last touch of the first payment
--                         onto this row, so renewals do not depend on
--                         metadata surviving at the provider
--   first_seen_at         the earliest time any of its money moved, which
--                         #24 compares with the time collecting started to
--                         decide "before install"
--
-- No address, user agent, visitor id, session id, email, name, card detail
-- or amount of tax is stored. The refs are held to letters, digits and
-- `-_.:`, so none can carry markup.
--
-- Locks. Two new tables, which no running query reads.

create table customers (
	site_id uuid not null references sites (id) on delete cascade,
	provider text not null check (provider ~ '^[a-z][a-z0-9_]{0,31}$'),
	livemode boolean not null,
	customer_ref text not null check (customer_ref ~ '^[A-Za-z0-9._:-]{1,255}$'),
	first_seen_at timestamptz not null check (
		first_seen_at >= '2000-01-01T00:00:00Z'
	),
	constraint customers_key primary key (site_id, provider, livemode, customer_ref)
);

create table revenue_events (
	id uuid primary key default gen_random_uuid(),
	site_id uuid not null references sites (id) on delete cascade,
	provider text not null check (provider ~ '^[a-z][a-z0-9_]{0,31}$'),
	provider_object_id text not null check (
		provider_object_id ~ '^[A-Za-z0-9._:-]{1,255}$'
	),
	type text not null check (
		type in ('payment', 'renewal', 'refund', 'dispute', 'dispute_reversed')
	),
	movement text not null generated always as (
		case when type = 'renewal' then 'payment' else type end
	) stored,
	payment_object_id text check (
		payment_object_id ~ '^[A-Za-z0-9._:-]{1,255}$'
	),
	-- The floor of the API's schema (review of #14), so no row is dated before it.
	occurred_at timestamptz not null check (occurred_at >= '2000-01-01T00:00:00Z'),
	received_at timestamptz not null,
	-- Up to the largest whole number JSON carries exactly, which is how it is read.
	amount_minor bigint not null check (
		amount_minor between 0 and 9007199254740991
	),
	currency text not null check (currency ~ '^[A-Z]{3}$'),
	settled_amount_minor bigint check (
		settled_amount_minor between 0 and 9007199254740991
	),
	settled_currency text check (settled_currency ~ '^[A-Z]{3}$'),
	livemode boolean not null,
	customer_ref text check (customer_ref ~ '^[A-Za-z0-9._:-]{1,255}$'),
	subscription_ref text check (
		subscription_ref ~ '^[A-Za-z0-9._:-]{1,255}$'
	),
	product_ref text check (product_ref ~ '^[A-Za-z0-9._:-]{1,255}$'),
	user_id text check (
		char_length(user_id) between 1 and 256 and user_id !~ '[[:cntrl:]]'
	),
	-- A refund, a dispute and a reversal name their payment, and nothing else does.
	constraint revenue_events_payment_named check (
		(type in ('refund', 'dispute', 'dispute_reversed'))
			= (payment_object_id is not null)
	),
	constraint revenue_events_settled_pair check (
		(settled_amount_minor is null) = (settled_currency is null)
	),
	-- The guard against counting money twice.
	constraint revenue_events_money_object unique (
		site_id, provider, livemode, provider_object_id, movement
	),
	-- A customer row is written with its first event, in the same transaction.
	constraint revenue_events_customer_fkey
		foreign key (site_id, provider, livemode, customer_ref)
		references customers (site_id, provider, livemode, customer_ref)
);

-- A site's money over time, live and test apart.
create index revenue_events_site_time
	on revenue_events (site_id, livemode, occurred_at);
-- The refunds and disputes of one payment.
create index revenue_events_payment
	on revenue_events (site_id, provider, livemode, payment_object_id)
	where payment_object_id is not null;
-- The money of one customer, and the foreign key's checks.
create index revenue_events_customer
	on revenue_events (site_id, provider, livemode, customer_ref)
	where customer_ref is not null;
