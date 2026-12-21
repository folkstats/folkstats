-- #254. The single current operator decision. A clear deletes the row,
-- including the actor id. The public key id survives key revocation.
create table actor_overrides (
 site_id uuid not null references sites(id) on delete cascade,
 actor_type text not null check (actor_type in ('user','visitor')),
 actor text not null check (length(actor) between 1 and 256 and
     (actor_type <> 'visitor' or actor ~ '^[0-9a-f]{32}$')),
 kind text not null check (kind in ('person','bot')),
 key_id text check (key_id ~ '^[a-z0-9]{12}$'), -- null for the owner
 decided_at timestamptz not null default clock_timestamp(),
 primary key (site_id,actor_type,actor)
);

-- While overridden, kind is what the indexes and events see. Evidence,
-- reasons and protection continue to describe the underlying decision.
alter table sessions add column underlying_kind text
 check (underlying_kind in ('person','bot','agent','crawler'));

-- A server event has no session. Keep its own prior mark while overridden.
alter table events add column underlying_kind text
 check (underlying_kind is null or
     (origin='server' and underlying_kind in ('person','bot','agent','crawler')));
