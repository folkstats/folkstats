// Only the disposable #101 stack calls these checks. Return counts alone.
export function distribution(sql) {
	return JSON.parse(
		sql(`select json_agg(t order by events desc) from (
 select count(*) events,count(distinct visitor_id) actors
 from events group by site_id
 ) t`),
	);
}

export function counters(sql) {
	return JSON.parse(
		sql(`select json_build_object(
 'stored',(select count(*) from events where path='/sizing'
 and received_at >= current_date - interval '1 day'),
 'drops',(select coalesce(json_object_agg(reason,total),'{}') from
 (select reason,sum(count) total from ingest_drops group by reason) t)
 )`),
	);
}
