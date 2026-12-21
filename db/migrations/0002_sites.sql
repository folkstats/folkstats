-- Sites, and the host names that belong to them (issue #40).
--
-- Every column is stored for one reason, given beside it.
--
--   sites.id             the key that events, keys and config files will refer
--                        to. Made by the database, a random UUID
--   sites.slug           the site's name in dashboard addresses, the config
--                        file and the command line. Unique on the install
--   sites.name           what a person calls the site
--   sites.site_key       the public key the tracker script names its site
--                        with. Made by the server, unique, not a secret and
--                        not authentication
--   sites.time_zone      day buckets are cut in the site's own time
--   sites.base_currency  revenue is reported in this currency
--   sites.settings       an object with no keys yet. The API accepts no key
--                        in it, so nothing a client invents is stored
--   sites.archived_at    an archived site stops accepting events and is
--                        hidden from lists. Its data stays
--   sites.created_at     for sorting
--   sites.updated_at     to tell when a setting last changed
--
--   site_hostnames       one row per host name of a site, in the order given
--     hostname           the primary key, so a host name belongs to one site
--                        only and the database enforces it. Lower case, ASCII
--                        form, no trailing dot, no scheme, path, port or
--                        wildcard
--     site_id            the site it belongs to. The rows go with the site
--     position           the order the owner gave, kept for display
create table sites (
	id uuid primary key default gen_random_uuid(),
	slug text not null,
	name text not null,
	site_key text not null,
	time_zone text not null,
	base_currency text not null,
	settings jsonb not null default '{}'::jsonb,
	archived_at timestamptz,
	created_at timestamptz not null default now(),
	updated_at timestamptz not null default now(),
	constraint sites_slug_key unique (slug),
	constraint sites_site_key_key unique (site_key),
	constraint sites_slug_shape check (
		slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(slug) <= 63
	),
	constraint sites_settings_object check (jsonb_typeof(settings) = 'object')
);

create table site_hostnames (
	hostname text primary key,
	site_id uuid not null references sites (id) on delete cascade,
	position integer not null,
	constraint site_hostnames_site_position_key unique (site_id, position),
	constraint site_hostnames_shape check (
		length(hostname) <= 253
		and hostname ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$'
	)
);
