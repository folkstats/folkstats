-- The signing secrets of the Stripe webhook (issue #29).
--
-- Stripe signs every delivery to a webhook endpoint with that endpoint's
-- signing secret, and `POST /v1/integrations/stripe/{site}` checks the
-- signature before it reads anything else. A site has one endpoint in test
-- mode and one in live mode, each with its own secret, so a site holds one
-- secret for each mode. A rolled secret needs no second row, because Stripe
-- signs with the old and the new secret while the old one is still active.
-- See `docs/stripe-notes.md`.
--
-- No route stores a secret yet. `molted-metrics stripe connect` (#42) does.
--
-- Stored fields, and why each is stored.
--   stripe_webhook_secrets.site_id      the site whose endpoint the secret
--                                       belongs to. A secret never checks a
--                                       delivery for another site
--   stripe_webhook_secrets.livemode     the mode of the endpoint. The route
--                                       refuses an event whose `livemode`
--                                       is not the mode of the secret that
--                                       matched
--   stripe_webhook_secrets.ciphertext   the secret encrypted with AES-256-GCM
--                                       under METRICS_ENCRYPTION_KEY, with the
--                                       site and the mode as its context, so
--                                       a value copied to another row does
--                                       not open. Not a hash, because the
--                                       server needs the secret itself to
--                                       compute the HMAC
--   stripe_webhook_secrets.nonce        the 12 random bytes it was sealed
--                                       with, new for each value
--   stripe_webhook_secrets.tag          the 16 byte tag that proves the value
--                                       was not changed
--   stripe_webhook_secrets.key_version  which encryption key sealed it, 1
--                                       today, so a later change of the key
--                                       can still open older values
--   stripe_webhook_secrets.created_at   when the secret was stored
--
-- No event, event id, payload, header or address is stored. A refused
-- delivery is a count in ingest_drops, by site, day and reason.
--
-- Locks. A new table, which no running query reads.

create table stripe_webhook_secrets (
	site_id uuid not null references sites (id) on delete cascade,
	livemode boolean not null,
	ciphertext bytea not null,
	nonce bytea not null check (length(nonce) = 12),
	tag bytea not null check (length(tag) = 16),
	key_version smallint not null check (key_version >= 1),
	created_at timestamptz not null default now(),
	primary key (site_id, livemode)
);
