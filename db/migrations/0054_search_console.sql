-- Owner-approved property and exact host set. Search performance has
-- its own lifecycle. Never store an assertion, token or provider body.
create table search_console_connections (
 site_id uuid primary key references sites(id) on delete cascade,
 property text not null unique,
 hostnames text[] not null,
 connection_id uuid not null unique,
 revision uuid not null unique,
 ciphertext bytea not null,
 nonce bytea not null,
 tag bytea not null,
 key_version integer not null,
 checked_at timestamptz not null,
 state text not null check (state in ('connected','mismatch','denied','expired_or_revoked','unreachable','quota'))
);
