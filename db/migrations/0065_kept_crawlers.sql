-- #213. A former unsupported value fell back to count. Preserve that
-- behaviour until the owner explicitly requests storage after upgrade.
update sites
set settings = settings - 'declared_bots'
where settings ->> 'declared_bots' = 'keep';

-- A nullable, rules-supplied bot label distinguishes retained events from
-- sessions reclassified as crawlers by a traffic rule. No historical event
-- is relabelled. The request check from 0028 still applies to every other
-- request. One pass over each partition validates both checks under the
-- ACCESS EXCLUSIVE lock. No table rewrite or historical backfill.
alter table events
    add column declared_bot text,
    drop constraint events_request_has_visit,
    add constraint events_request_has_visit check (
        origin <> 'request' or declared_bot is not null
        or (visitor_id is not null and session_id is not null)
    ),
    add constraint events_isolated_crawler check (
        declared_bot is null or (
            length(declared_bot) between 1 and 120 and kind = 'crawler'
            and origin in ('browser', 'request')
            and (origin <> 'request' or type = 'pageview')
            and visitor_id is null and session_id is null and user_id is null
            and properties = '{}'::jsonb and params = '{}'::jsonb and not has_click_id
        )
    );

-- A second pass builds an index containing only retained crawler events
-- (empty at upgrade). Counting the overlap with /bots by site and time
-- otherwise fetches heap rows to check the label for sessionless events.
create index events_site_declared_time on events (site_id, received_at)
    where declared_bot is not null;
