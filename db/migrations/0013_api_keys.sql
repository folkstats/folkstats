-- API keys and the sites' identify secrets (issue #55).
--
-- A key is `mmk_<id>_<secret>`. The id is public and the secret is 32 random
-- bytes. Only the SHA-256 of the whole key is stored, so a copy of the
-- database holds no key that works. A fast hash is enough because the key is
-- random with 256 bits, see "Security" in docs/architecture.md.
--
-- Stored fields, and why each is stored.
--   api_keys.id            the public part of the key, 12 characters from
--                          a-z0-9. The server finds the row by it and the list
--                          shows it, so the owner can tell keys apart
--   api_keys.name          what the owner called the key, such as the backend
--                          that holds it. Written by the owner, never by a
--                          visitor
--   api_keys.key_hash      the SHA-256 of the whole key. Never the key
--   api_keys.scopes        what the key may do, one or more of ingest, revenue,
--                          read and manage
--   api_keys.site_id       the one site the key may reach, or null for every
--                          site. The key goes with its site
--   api_keys.created_by_key_id  the key that made this one, or null when the
--                          owner made it. Revoking a key revokes every key
--                          it made and every key those made, so the keys a
--                          leaked key made go with it (#165)
--   api_keys.created_at    when the key was made
--   api_keys.last_used_at  when the key was last accepted, written at most
--                          once a minute, so the owner can see a key nobody
--                          uses before revoking it
--   api_keys.revoked_at    when the key was revoked. The row stays, so the
--                          list shows a revoked key as revoked
--
--   site_identify_secrets.site_id      the site the secret signs identifies
--                                      for (#83). One secret per site
--   site_identify_secrets.ciphertext   the secret encrypted with AES-256-GCM
--                                      under METRICS_ENCRYPTION_KEY. It is
--                                      not a hash, because the server has to
--                                      read it back to check a signature
--   site_identify_secrets.nonce        the 12 random bytes the value was
--                                      sealed with, new for each value
--   site_identify_secrets.tag          the 16 byte tag that proves the value
--                                      was not changed
--   site_identify_secrets.key_version  which encryption key sealed it, 1
--                                      today, so a later change of the key
--                                      can still open older values
--   site_identify_secrets.created_at   when the site first had a secret
--   site_identify_secrets.rotated_at   when the current secret was made
--
-- No address and no user agent is stored with a key or a secret.
create table api_keys (
	id text primary key check (id ~ '^[a-z0-9]{12}$'),
	name text not null check (length(name) between 1 and 100),
	key_hash bytea not null check (length(key_hash) = 32),
	scopes text[] not null check (
		cardinality(scopes) between 1 and 4
		and scopes <@ array['ingest', 'revenue', 'read', 'manage']::text[]
	),
	site_id uuid references sites (id) on delete cascade,
	created_by_key_id text references api_keys (id) on delete set null,
	created_at timestamptz not null default now(),
	last_used_at timestamptz,
	revoked_at timestamptz
);

create index api_keys_site_id on api_keys (site_id);
create index api_keys_created_by_key_id on api_keys (created_by_key_id);

create table site_identify_secrets (
	site_id uuid primary key references sites (id) on delete cascade,
	ciphertext bytea not null,
	nonce bytea not null check (length(nonce) = 12),
	tag bytea not null check (length(tag) = 16),
	key_version smallint not null check (key_version >= 1),
	created_at timestamptz not null default now(),
	rotated_at timestamptz not null
);
