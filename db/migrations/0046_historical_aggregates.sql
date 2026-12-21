-- #396. Independent of events, sessions and money. A dataset is one
-- immutable revision of all the reports selected for a site. Its plan
-- fingerprint comes from the operator's sanitized plan. No provider key.
create table history_datasets (
 site_id uuid not null references sites(id) on delete cascade,
 id uuid not null default gen_random_uuid(),
 source varchar(253) not null,
 api text not null check (api in ('v1','v2')),
 version smallint not null default 1 check (version = 1),
 zone varchar(128) not null,
 first_day date not null,
 last_day date not null,
 cutoff date not null,
 plan text not null check (plan ~ '^[0-9a-f]{64}$'),
 base_generation bigint not null check (base_generation >= 0),
 created_at timestamptz not null default now(),
 published_at timestamptz,
 primary key(site_id,id),
 check (last_day - first_day between 0 and 3659 and last_day < cutoff)
);

-- Exactly one active pointer. Each switch advances the generation, so even
-- staging that saw the same pointer before a rollback cannot replace it.
create table history_active (
 site_id uuid primary key references sites(id) on delete cascade,
 generation bigint not null default 0 check (generation >= 0),
 dataset_id uuid,
 foreign key(site_id,dataset_id) references history_datasets(site_id,id)
);

-- A report name and contract version define exact dimensions, metric
-- meanings and grain. The period total is keyed by the first day and
-- valid only over the dataset's exact first_day through last_day.
create table history_slices (
 site_id uuid not null,
 dataset_id uuid not null,
 report text not null check(report in (
  'total','day','page','source','country','device','campaign',
  'page_source','page_country','page_device','page_campaign','goal','page_destination'
 )),
 day date not null,
 coverage text not null check (coverage in ('complete','partial','empty','missing')),
 imports text not null check (imports in ('included','excluded','unknown')),
 expected integer not null check(expected between 0 and 100000),
 primary key(site_id,dataset_id,report,day),
 foreign key(site_id,dataset_id) references history_datasets(site_id,id) on delete cascade,
 check (report not in ('day','total') or expected <= 1),
 check (case when coverage='complete' then expected>0
             when coverage='partial' then true else expected=0 end)
);

-- Chunk numbers start at zero. The digest covers the ordered typed
-- rows, so an identical retry after a lost response writes nothing.
create table history_chunks (
 site_id uuid not null,
 dataset_id uuid not null,
 report text not null,
 day date not null,
 part smallint not null check(part between 0 and 199),
 digest bytea not null check(octet_length(digest)=32),
 row_count smallint not null check (row_count between 1 and 500),
 primary key(site_id,dataset_id,report,day,part),
 foreign key(site_id,dataset_id,report,day) references history_slices on delete cascade
);

-- Unique across every chunk of a slice. Nullable metric columns mean
-- unavailable, never zero. No raw provider payload or visitor field.
create table history_values (
 site_id uuid not null,
 dataset_id uuid not null,
 report text not null,
 day date not null,
 part smallint not null,
 labels varchar(256)[] not null,
 visitors bigint not null check(visitors between 0 and 9007199254740991),
 visits bigint check(visits between 0 and 9007199254740991),
 pageviews bigint check(pageviews between 0 and 9007199254740991),
 events bigint check(events between 0 and 9007199254740991),
 primary key(site_id,dataset_id,report,day,labels),
 foreign key(site_id,dataset_id,report,day,part) references history_chunks on delete cascade,
 check(cardinality(labels)=case when report in ('day','total') then 0
                               when left(report,5)='page_' then 2 else 1 end),
 check(array_position(labels,null) is null),
 check(case when report in ('goal','page_destination')
       then events is not null and visits is null and pageviews is null
       else events is null and visits is not null and pageviews is not null end)
);
create index history_chunk_values on history_values(site_id,dataset_id,report,day,part);
