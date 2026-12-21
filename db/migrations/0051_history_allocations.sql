-- #400. Optional public application labels on the original evidence.
-- Keep unallocated rows and all earlier revisions unchanged.
alter table history_values
 add column page_id varchar(17),
 add column link_id varchar(17),
 add check(page_id is null or (report in ('page','page_source','page_country','page_device','page_campaign','page_destination')
   and page_id ~ '^p_[a-zA-Z0-9]{1,15}$')),
 add check(link_id is null or (page_id is not null and report='page_destination'
   and link_id ~ '^l_[a-zA-Z0-9]{1,15}$'));
create index history_page_allocations on history_values(site_id,dataset_id,report,page_id,day)
 where page_id is not null;
