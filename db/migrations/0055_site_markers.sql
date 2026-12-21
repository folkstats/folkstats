-- #449. The one extra permission is deliberately disjoint from all other
-- scopes. Existing keys do not gain any new deployment permission.
alter table api_keys drop constraint api_keys_scopes_check;
alter table api_keys add constraint api_keys_scopes_check check (
 (cardinality(scopes) between 1 and 4 and scopes <@ array['ingest','revenue','read','manage']::text[])
 or (site_id is not null and scopes = array['markers']::text[])
);

-- A marker is a site change, never visitor activity. Only currently visible
-- metadata is kept. Removing a referenced marker keeps a digest receipt so
-- an old retry cannot republish it. Other removals delete the entire row.
create table site_markers (
 site_id uuid not null references sites(id) on delete cascade,
 id uuid not null default gen_random_uuid(),
 occurred_at timestamptz,
 category text check(category in ('deployment','launch','pricing','campaign','note')),
 label text check(length(label) between 1 and 64 and label ~ '^[A-Za-z][A-Za-z0-9]*([ -][A-Za-z0-9]+)*$'),
 source text check(source in ('github','vercel','cloudflare','ci','manual')),
 automatic boolean,
 revision integer check(revision >= 1),
 reference_hash bytea check(length(reference_hash)=32),
 primary key(site_id,id),
 unique(site_id,reference_hash),
 check ((occurred_at is null and label is null and category is null and source is null
         and automatic is null and revision is null and reference_hash is not null)
        or (occurred_at is not null and label is not null and category is not null
         and source is not null and automatic is not null and revision is not null
         and (not automatic or reference_hash is not null)))
);
create index site_markers_range on site_markers(site_id,occurred_at,id) where occurred_at is not null;
