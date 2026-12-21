-- #35. One open site-wide outage. Keep the observation and policy that
-- started it so an unrelated schedule cannot cause a false recovery.
-- Membership hashes let us intersect grants without storing inboxes.
create table silence_alerts (
  site_id uuid primary key references sites(id) on delete cascade,
  opened_at timestamptz not null,
  time_zone text not null,
  window_minutes integer not null check (window_minutes between 5 and 1440),
  threshold integer not null check (threshold between 1 and 10000),
  recipient_hashes text[] not null check (cardinality(recipient_hashes) between 1 and 100)
);
