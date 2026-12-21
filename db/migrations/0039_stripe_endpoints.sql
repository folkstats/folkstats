-- The endpoint a site's Stripe signing secret belongs to (issue #42).
--
-- `molted-metrics stripe connect` creates a webhook endpoint at Stripe for
-- one site and one mode, and stores the signing secret Stripe answers with
-- through `PUT /v1/sites/{id}/stripe/{mode}`. Before this, no route stored a
-- secret and no row named the endpoint it came from. See
-- `docs/stripe-notes.md`.
--
-- Stored fields added to stripe_webhook_secrets, and why each is stored.
--   endpoint_id       the id of the endpoint at Stripe whose secret the row
--                     holds, such as `we_...`. The command finds its own
--                     endpoint again by it, so a second run never leaves a
--                     second endpoint, and `doctor` reads the endpoint at
--                     Stripe by it. Not a secret
--   event_types       the event types the endpoint was created or last
--                     updated with. When the server's handlers grow (#265),
--                     `doctor` fails a site whose endpoint still has the
--                     older set, and running the command again updates it
--   last_verified_at  when a delivery last matched this secret and was an
--                     event the webhook reads, a snapshot of the pinned
--                     major release in the secret's mode, written at most
--                     once a minute, and only once the delivery was
--                     answered 2xx and only for the endpoint whose secret
--                     verified it. `doctor` reads it for
--                     the age of the last delivery, and with no time at all
--                     says it cannot see. Only a time, never an event, a
--                     payload, a header or an address
--   last_failed_at    when a delivery to the site's webhook address last
--                     carried a signature that matched no held secret,
--                     written on every row of the site, at most once a
--                     minute unless a verified delivery came in between.
--                     Without it `doctor` could compare failures only by
--                     day, and a secret rolled on the day of the last good
--                     delivery passed (review of #42). Only a time, never
--                     the request
--
-- No Stripe account id is stored. Two sites on one account are found from
-- the account's own list of endpoints, which the restricted key can read
-- (issue #42, "Endpoints and accounts" in docs/stripe-notes.md).
--
-- The columns are nullable, because the table may hold rows from before
-- this migration. No route stored one, so in practice it holds none.
--
-- Locks. Adding nullable columns with no default and checks that hold for
-- every row takes an ACCESS EXCLUSIVE lock on stripe_webhook_secrets while
-- its rows are checked, which are none or few. The migrations run at boot,
-- before the server takes requests.

alter table stripe_webhook_secrets
	add column endpoint_id text,
	add column event_types text[],
	add column last_verified_at timestamptz,
	add column last_failed_at timestamptz,
	add constraint stripe_webhook_secrets_endpoint_id check (
		endpoint_id is null
		or (length(endpoint_id) <= 255 and endpoint_id ~ '^we_[A-Za-z0-9]+$')
	),
	add constraint stripe_webhook_secrets_event_types check (
		event_types is null or cardinality(event_types) between 1 and 64
	);
