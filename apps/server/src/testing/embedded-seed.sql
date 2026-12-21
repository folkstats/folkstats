-- Only the fresh synthetic site exists. The driver fixes the end (exclusive)
-- at today's UTC midnight so live traffic never changes the reports.
begin;
set local timezone = 'UTC';
-- Migration 0004 creates only this month and the next 23. Give the
-- historical months their usual UTC boundaries before loading any rows.
do $$
declare
    first_day date := date_trunc('month',date '__END__' - 366);
begin
    while first_day < date '__END__' loop
        execute format('create table if not exists %I partition of events for values from (%L) to (%L)',
            'events_' || to_char(first_day,'YYYY_MM'), first_day, first_day + interval '1 month');
        first_day := first_day + interval '1 month';
    end loop;
end
$$;
create temporary table visits on commit drop as
select s.id site_id, md5(k)::uuid sid, decode(md5('visitor-'||k),'hex') vid,
       date '__END__' - d + time '12:00' + v * interval '1 minute' ts,
       'p_'||case when p<10 then '0' else '' end||p page_id, v%3=1 clicked,
       2*p-(v+d)%2 placement
from sites s cross join generate_series(1,366) d
cross join generate_series(1,100) p
cross join lateral generate_series(1,case p when 1 then 150 when 2 then 28 else 1 end) v
cross join lateral (select concat_ws('-',p,d,v) k) ids;
insert into sessions(id,site_id,visitor_id,started_at,last_activity_at,entry_page,exit_page,
pageviews,events,duration_seconds,bounce,channel,source,rules_version,landing_page,device,country)
select sid,site_id,vid,ts,ts+clicked::int*interval '1 second','/profiles/'||page_id,
'/profiles/'||page_id,1,1+clicked::int,clicked::int,not clicked,'referral',
'source-'||placement||'.test',1,'/profiles/'||page_id,
case when placement%2=1 then 'desktop' else 'mobile' end,
case when placement%2=1 then 'NO' else 'DE' end from visits;
insert into events(received_at,site_id,visitor_id,session_id,hostname,path,type,name,properties)
select ts+action*interval '1 second',site_id,vid,sid,'profiles.test','/profiles/'||page_id,
case action when 0 then 'pageview' else 'event' end,
case when action=1 then 'outbound_click' end,
jsonb_build_object('page_id',page_id) ||
case action when 0 then '{}'::jsonb else jsonb_build_object(
'link_id','l_'||case when placement<10 then '0' else '' end||placement,
'link_type',case when placement%2=1 then 'primary' else 'secondary' end) end
from visits cross join lateral generate_series(0,clicked::int) action;
do $$
begin
    if exists(select from events_default) then
        raise exception 'history spilled into default';
    end if;
end
$$;
commit;
analyze sessions;
analyze events;
