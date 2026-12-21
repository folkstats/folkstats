-- #104. No target, target digest, operator name, credential or session in
-- the audit. Null key_id denotes the sole owner. Preserve attribution when
-- an API key is revoked. Written in the same transaction as the action.
create table actor_audit (
 site_id uuid not null references sites (id) on delete cascade,
 action text not null check (action in ('delete','exclude')),
 actor_type text not null check (actor_type in ('user','visitor')),
 key_id text check (key_id ~ '^[a-z0-9]{12}$'),
 performed_at timestamptz not null default clock_timestamp()
);

-- Keep negative matches separate from analytics data and its retention.
-- User identifiers can be guessed, so use a keyed digest and a verifier
-- that fails closed if the installation key changes. Session and persistent
-- IDs are high entropy. Retire a deleted session so delayed events can't
-- resurrect its snapshot, including from another server. A blocked cookie
-- must still match after deletion, but never extend its original lifetime.
create table actor_blocks (
 site_id uuid not null references sites (id) on delete cascade,
 kind text not null check(kind in ('key','user','session','visitor','cookie')),
 digest bytea not null check(octet_length(digest)=32),
 expires_at timestamptz,
 primary key(site_id, kind, digest)
);
create index actor_blocks_expiry on actor_blocks(expires_at) where expires_at is not null;
