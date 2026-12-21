-- #16. One sealed message per recipient and logical send. Keep the receipt
-- and its daily reservation after discarding the envelope on a final result.
create table email_outbox (
  site_id uuid not null references sites(id) on delete cascade,
  idempotency_key text primary key check (idempotency_key ~ '^[0-9a-f]{64}$'),
  kind text not null check (kind in ('sale','silence','digest','test')),
  -- A digest can include several sites. The owning site is always a member.
  site_ids uuid[] not null check (site_id = any(site_ids) and
      (kind = 'digest' or site_ids = array[site_id])),
  created_at timestamptz not null,
  state text not null default 'pending' check (state in (
    'pending','sending','retry','cap','budget_unavailable','budget_low',
    'accepted','approval','uncertain','failed','cancelled'
  )),
  attempts integer not null default 0 check (attempts between 0 and 5),
  first_attempt_at timestamptz,
  next_at timestamptz,
  connection_hash bytea,
  reserved_at timestamptz,
  daily_caps integer[] check (cardinality(daily_caps) = cardinality(site_ids)),
  ciphertext bytea, nonce bytea, tag bytea, key_version integer,
  check ((next_at is null) = (state in ('accepted','approval','uncertain','failed','cancelled'))),
  check (num_nonnulls(ciphertext,nonce,tag,key_version) = case when next_at is null then 0 else 4 end),
  check (num_nonnulls(first_attempt_at,reserved_at,connection_hash) = case when attempts = 0 then 0 else 3 end)
);
-- Select due rows by time. The worker ranks alerts before digests
-- across all eligible rows, before limiting the batch.
create index email_due on email_outbox (next_at,created_at)
  where next_at is not null;
create index email_reservations on email_outbox (kind,reserved_at)
  where reserved_at is not null;
create index email_health on email_outbox (kind,state)
  where state not in ('accepted','cancelled');
