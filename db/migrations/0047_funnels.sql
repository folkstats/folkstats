-- #84. One complete definition per site and slug. Edits replace the
-- definition, so no historical results or actor data belong here.
create table funnels (
 site_id uuid not null references sites (id) on delete cascade,
 slug text collate "C" not null check (length(slug) <= 63 and slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
 name text not null check (length(name) between 1 and 100),
 steps jsonb not null check (jsonb_typeof(steps) = 'array' and jsonb_array_length(steps) between 2 and 8),
 window_days integer not null check (window_days between 1 and 90),
 managed_by text not null check (managed_by in ('dashboard', 'config')),
 primary key (site_id, slug)
);
