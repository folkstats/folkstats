-- #30. A grant is a generation, not a credential. Never revive work after
-- a revocation, even if the same settings are restored between job runs.
alter table sites add column sale_grant uuid;
create function set_sale_grant() returns trigger language plpgsql as $$
begin
  if new.archived_at is null and new.analytics_mode='extended'
    and new.settings#>>'{email,sales}' in ('first','every')
    and jsonb_typeof(new.settings#>'{email,recipients}')='array'
    and new.settings#>'{email,recipients}' <> '[]'::jsonb then
    if tg_op='INSERT' or old.sale_grant is null
       or coalesce(old.settings->'excluded_paths','[]'::jsonb) is distinct from coalesce(new.settings->'excluded_paths','[]'::jsonb)
       or old.settings#>'{email,sales}' is distinct from new.settings#>'{email,sales}'
       or old.settings#>'{email,sales_test}' is distinct from new.settings#>'{email,sales_test}'
       or old.settings#>'{email,recipients}' is distinct from new.settings#>'{email,recipients}' then
      new.sale_grant := gen_random_uuid();
    end if;
  else
    new.sale_grant := null;
  end if;
  return new;
end $$;
create trigger sale_permissions before insert or update of settings,archived_at,analytics_mode
  on sites for each row execute function set_sale_grant();
update sites set settings=settings where settings#>>'{email,sales}' in ('first','every');

-- Existing payments predate every grant. Order new payments by insertion,
-- independent of provider timestamps, retries and late source resolution.
create sequence sale_order;
alter table revenue_events add column sale_grant uuid, add column sale_order bigint,
  add column sale_staged boolean not null default false, add column sale_token uuid;
alter table revenue_events alter column sale_order set default nextval('sale_order');
alter sequence sale_order owned by revenue_events.sale_order;
create index sale_candidates on revenue_events(sale_order)
  where sale_grant is not null and not sale_staged;
create unique index sale_timeline on revenue_events(sale_token)
  where sale_token is not null;
create index sale_envelopes on email_outbox(site_id,created_at) where kind='sale';

-- Keep separate counts of the sales each recipient missed.
create table sale_overflow (
  site_id uuid not null references sites(id) on delete cascade,
  grant_id uuid not null,
  day date not null,
  recipient_id uuid not null,
  live_count bigint not null,
  test_count bigint not null,
  primary key (site_id,grant_id,day,recipient_id)
);
