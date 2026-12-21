-- One workspace per database (#579). Existing sites and the optional owner
-- keep their keys. The constant slot lets every v1 writer keep its INSERTs.
create table public.workspace (
	slot smallint primary key check (slot = 1),
	id uuid not null unique,
	mode text not null check (mode in ('self_hosted','cloud'))
);

-- The migration runner overwrites this transaction-local input even on a
-- self-hosted run. Only a verified empty Cloud target supplies an ID.
with provisioning as (
	select nullif(current_setting('folkstats.provision_workspace', true), '')::uuid as id
)
insert into public.workspace(slot, id, mode)
	select 1, coalesce(id, gen_random_uuid()),
		case when id is null then 'self_hosted' else 'cloud' end
	from provisioning;

alter table public.owner add constraint owner_workspace
	foreign key (id) references public.workspace(slot);
alter table public.sites add column workspace_slot smallint not null default 1
	references public.workspace(slot);

-- Includes an empty installation before claim, with no referencing rows yet.
create function public.reject_workspace_change() returns trigger
	language plpgsql as $$
begin
	raise exception 'Workspace identity cannot change.';
end
$$;
create trigger immutable_workspace before update or delete or truncate
	on public.workspace for each statement execute function public.reject_workspace_change();
