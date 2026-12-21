-- All sites from before #405, including archived ones, retain Extended.
-- Postgres uses the original constant for existing rows even after the
-- default changes. A new row needs an explicit opt-in to Extended.
alter table sites add column analytics_mode text not null default 'extended'
    check (analytics_mode in ('privacy', 'extended'));
alter table sites alter column analytics_mode set default 'privacy';
