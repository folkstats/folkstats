-- Polar (#453). A mode has at most one locally connected endpoint.
-- The scope snapshot binds the reviewed policy to its sealed signing key.
-- Revision changes on replacement, invalidating stale writes and disconnects.
create table polar_connections (
 site_id uuid not null references sites(id) on delete cascade,
 livemode boolean not null,
 scope jsonb not null,
 revision uuid not null default gen_random_uuid(),
 ciphertext bytea not null, nonce bytea not null, tag bytea not null, key_version integer not null,
 last_verified_at timestamptz,
 -- A later healthy delivery does not erase the last need for review.
 last_problem text check (last_problem in ('pending','unsupported')),
 last_problem_at timestamptz,
 check ((last_problem is null)=(last_problem_at is null)),
 last_result text check (last_result in ('recorded','duplicate','ignored','foreign','unsupported','pending')),
 primary key(site_id,livemode)
);

-- A one-way fingerprint prevents repurposing the same signing key on a
-- different endpoint even after disconnect. It cannot verify a delivery.
create table polar_secret_owners (
 fingerprint bytea primary key check (octet_length(fingerprint)=32),
 site_id uuid not null references sites(id) on delete cascade,
 livemode boolean not null, organization_id uuid not null
);

-- A signed object has one owner even if the scope changes later. A generic
-- revenue row alone cannot qualify an order for a webhook refund. Only the
-- owner, tag evidence and stable movement identity are needed here.
create table polar_receipts (
 site_id uuid not null references sites(id) on delete cascade,
 livemode boolean not null, organization_id uuid not null,
 object_id uuid not null, refund boolean not null, tagged boolean not null,
 primary key(livemode,object_id)
);
