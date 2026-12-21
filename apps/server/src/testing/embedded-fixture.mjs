import { readFileSync } from "node:fs";

// Only for #393's disposable single-site database. The test driver
// supplies the synchronous psql connection to its own scratch stack.
export function seedEmbedded(sql) {
	const postgres = sql("select version()");
	const end = new Date().toISOString().slice(0, 10);
	sql(
		readFileSync(
			new URL("./embedded-seed.sql", import.meta.url),
			"utf8",
		).replaceAll("__END__", end),
	);
	const partitions = Number(sql("select count(distinct tableoid) from events"));
	const distribution = JSON.parse(
		sql(`select json_agg(t order by page_id) from (
select properties->>'page_id' page_id,count(distinct (received_at at time zone 'UTC')::date) days,
count(*) filter(where type='pageview') views,count(*) filter(where name='outbound_click') clicks,
count(distinct properties->>'link_id') placements from events group by 1) t`),
	);
	const counters = () =>
		JSON.parse(
			sql(
				`select json_build_object('stored',(select count(*) from events where path='/live'),'drops',(select coalesce(sum(count),0) from ingest_drops))`,
			),
		);
	return { postgres, exclusiveEnd: end, partitions, distribution, counters };
}
