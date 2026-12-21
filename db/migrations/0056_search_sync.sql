-- One resumable cursor per grant. A disconnected grant keeps no key here.
create table search_runs (
 site_id uuid not null references sites(id) on delete cascade,
 connection_id uuid not null,
 revision uuid not null,
 property text not null,
 -- Unpublished ranges survive an unrelated successful import.
 pending datemultirange not null default '{}', automatic boolean not null default false,
 from_day date, to_day date, next_day date, scheduled_day date,
 state text not null default 'idle' check (state in ('idle','queued','waiting','failed','done','paused')),
 claimed_until timestamptz, failure text, retry_at timestamptz, last_success timestamptz,
 attempts integer not null default 0,
 generation uuid not null default gen_random_uuid(),
 touched_at timestamptz not null default now(),
 primary key (site_id,connection_id)
);
-- One transaction replaces both independently fetched scopes for a day.
-- No query text or provider URLs in this schema.
create table search_days (
 site_id uuid not null, connection_id uuid not null,
 property text not null,
 source text not null default 'google_search_console' check(source='google_search_console'),
 search_type text not null default 'web' check(search_type='web'),
 day date not null, scope text not null check(scope in ('overall','generativeAi')),
 aggregation text not null check(aggregation in ('byProperty','byPage')),
 coverage text not null check(coverage in ('reported','unreported','unavailable')),
 fetched_at timestamptz not null,
 total jsonb, pages jsonb not null,
 redacted integer not null check(redacted>=0), capped boolean not null,
 primary key(site_id,connection_id,day,scope),
 foreign key(site_id,connection_id) references search_runs on delete cascade,
 check ((coverage='reported')=(total is not null)),
 check (jsonb_typeof(pages)='array' and jsonb_array_length(pages)<=500)
);
create index search_days_retention on search_days(day);
