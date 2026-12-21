-- #102. A missing actor ordinarily invites enrichment on a repeat delivery
-- or late attribution. Distinguish intentional unlinking without retaining
-- the id or a hash of it. Existing rows start unchanged. Constant default,
-- no table rewrite. The ALTER requires an exclusive lock on revenue_events.
alter table revenue_events add column actor_unlinked boolean not null default false;
