-- Only for sites that explicitly opt into persistent identity (#99).
-- site_id confines lookup, deletion and revocation to one site.
-- generation discards credentials from a previous policy, even after re-enabling.
-- credential_hash verifies the random browser secret without storing it.
-- visitor_id is the independently random report ID. Its disclosure via ids()
-- must not allow anyone to resume this visitor or link their other sessions.
-- expires_at enforces an absolute deadline even if a browser replays the cookie.
create table persistent_visitors (
    site_id uuid not null references sites (id) on delete cascade,
    generation uuid not null,
    credential_hash bytea not null check (octet_length(credential_hash) = 32),
    visitor_id bytea not null check (octet_length(visitor_id) = 16),
    expires_at timestamptz not null,
    primary key (site_id, credential_hash),
    unique (site_id, visitor_id)
);
create index persistent_visitor_expiry on persistent_visitors (expires_at);
