-- Only the most recent explicit review. Facts are digests of closed
-- categories. No identity, wording, integration labels or traffic rows.
create table privacy_reviews (
 site_id uuid primary key references sites(id) on delete cascade,
 reviewed_at timestamptz not null default clock_timestamp(),
 facts jsonb not null check (jsonb_typeof(facts)='object')
);
