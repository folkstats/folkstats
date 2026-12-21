import type { SearchReport } from "@folkstats/core";
import { CompiledQuery, type Transaction } from "kysely";
import type { EventDatabase } from "../db/event-tables.js";
import { minorUnitDigits } from "../query/currency.js";
import { PT } from "../search-console/analytics.js";

type Window = SearchReport["current"];
type Page = SearchReport["pages"][number];
type Native = Window["native"];
type Money = NonNullable<Page["current"]["revenue"]>[number];
type Site = { id: string; mode: SearchReport["mode"]; base: string };
type Bounds = { start: Date; end: Date; first: Date | null; declared: boolean };

// Restrict labels inside the database. Null page groups count unresolved
// mappings, including native labels outside this result's top 250.
const pages =
	"pages as (select host,path,n::int as page from unnest($4::text[],$5::text[]) with ordinality as p(host,path,n))";
// There must be a single first page address at the exact start instant.
// Multiple simultaneous copies at the same address still count once.
const firstHost = `case when count(distinct (e.hostname,e.path)) filter(where e.received_at=s.started_at and e.type='pageview')=1
 then min(e.hostname) filter(where e.received_at=s.started_at and e.type='pageview' and e.path=s.landing_page) end`;
const sessions = `with ${pages}, landings as (
 select s.id,s.landing_page,${firstHost} as host,bool_or(t.name is not null) as converted
 from sessions s
 left join events e on e.site_id=$1 and e.session_id=s.id and e.visitor_id=s.visitor_id and e.kind='person'
  and e.received_at >= $2 and e.received_at < $3 and e.received_at between s.started_at and s.last_activity_at
 left join tracking_plan_events t on t.site_id=$1 and t.conversion and e.type='event' and e.name=t.name
 where s.site_id=$1 and s.kind='person' and s.started_at >= $2 and s.started_at < $3
 and s.channel='search' and s.source='Google'
 group by s.id
)
select p.page,count(*)::float8 as landings,count(*) filter(where l.converted)::float8 as conversions
from landings l left join pages p on p.host=l.host and p.path=l.landing_page group by p.page`;

// Preserve the recorded snapshot. Earlier touches may still support a
// payment in this interval. Verify the retained touch rather than assigning
// a host from today's site settings or looking up the account.
function movements(touch: SearchReport["touch"]) {
	const side = touch === "first" ? "first" : "last";
	return `with ${pages}, money as (
 select r.${side}_session_id as session_id,r.${side}_landing_page as path,
 case when r.settled_currency=$6 then r.settled_currency else r.currency end as currency,
 (case when r.type in ('refund','dispute') then -1 else 1 end) *
 (case when r.settled_currency=$6 then r.settled_amount_minor else r.amount_minor end) as net
 from revenue_events r where r.site_id=$1 and r.livemode and r.occurred_at >= $2 and r.occurred_at < $3
 and (r.attribution_state is distinct from 'attributed' or (r.${side}_channel='search' and r.${side}_source='Google'))
 ), touches as (
 select s.id,s.landing_page,${firstHost} as host from sessions s
 join events e on e.site_id=$1 and e.session_id=s.id and e.visitor_id=s.visitor_id and e.received_at=s.started_at and e.kind='person'
 where s.site_id=$1 and s.kind='person' and s.channel='search' and s.source='Google' and s.id in (select session_id from money)
 group by s.id
 )
 select p.page,m.currency,count(*)::float8 as count,sum(m.net)::text as net
 from money m left join touches t on t.id=m.session_id and t.landing_page=m.path
 left join pages p on p.host=t.host and p.path=m.path
 group by p.page,m.currency order by m.currency`;
}

type DB = Transaction<EventDatabase>;
const execute = <T>(db: DB, statement: string, values: unknown[]) =>
	db.executeQuery<T>(CompiledQuery.raw(statement, values));
async function nativeWindow(
	db: DB,
	site: Site,
	from: string,
	to: string,
	labels: Pick<Page, "host" | "path">[],
	touch: SearchReport["touch"],
	now: Date,
) {
	const { id, mode, base } = site;
	const bounds = (
		await execute<Bounds>(
			db,
			`
 select $2::date::timestamp at time zone $4 as start,($3::date+1)::timestamp at time zone $4 as end,
 (select min(received_at) from events where site_id=$1 and type='pageview' and kind='person') as first,
 exists(select 1 from tracking_plan_events where site_id=$1 and conversion) as declared`,
			[id, from, to, PT],
		)
	).rows[0];
	if (!bounds) throw Error();
	const { start, end, first, declared } = bounds;
	const coverage =
		!first || first >= end || now <= start
			? "unavailable"
			: first > start || now < end
				? "partial"
				: "observed";
	const enabled =
		mode === "extended" &&
		coverage !== "unavailable" &&
		(
			await execute(
				db,
				"select 1 where exists(select 1 from revenue_events where site_id=$1 and livemode and occurred_at < $2) or exists(select 1 from stripe_webhook_secrets where site_id=$1 and livemode and created_at < $2)",
				[id, end],
			)
		).rows.length === 1;
	const native: Native = {
		coverage,
		first_event: first?.toISOString() ?? null,
		conversion_declared: declared,
		unresolved_sessions: coverage === "unavailable" ? null : 0,
		revenue:
			mode === "privacy" ? "privacy" : enabled ? "observed" : "unavailable",
		unresolved_movements: enabled ? 0 : null,
	};
	const zero = coverage === "unavailable" ? null : 0;
	const outcomes = labels.map(() => ({
		landings: zero as number | null,
		conversions: declared ? (zero as number | null) : null,
		revenue: enabled
			? ([
					{
						currency: base,
						net_minor: 0,
						minor_unit_digits: minorUnitDigits(base),
					},
				] as Money[])
			: null,
	}));
	const args = [
		id,
		start,
		end,
		labels.map((l) => l.host),
		labels.map((l) => l.path),
	];
	if (coverage !== "unavailable") {
		const traffic = await execute<{
			page: number | null;
			landings: number;
			conversions: number;
		}>(db, sessions, args);
		for (const row of traffic.rows) {
			const result = row.page && outcomes[row.page - 1];
			if (!result) {
				native.unresolved_sessions =
					(native.unresolved_sessions ?? 0) + row.landings;
				continue;
			}
			result.landings = row.landings;
			if (declared) result.conversions = row.conversions;
		}
	}
	if (enabled) {
		const money = await execute<{
			page: number | null;
			currency: string;
			count: number;
			net: string;
		}>(db, movements(touch), [...args, base]);
		for (const row of money.rows) {
			const list = row.page && outcomes[row.page - 1]?.revenue;
			if (!list) {
				native.unresolved_movements =
					(native.unresolved_movements ?? 0) + row.count;
				continue;
			}
			const net = Number(row.net);
			const entry = {
				currency: row.currency,
				net_minor: Number.isSafeInteger(net) ? net : null,
				minor_unit_digits: minorUnitDigits(row.currency),
			};
			if (row.currency === base) list[0] = entry;
			else list.push(entry);
		}
	}
	return {
		bounds: {
			from,
			to,
			start: start.toISOString(),
			end: end.toISOString(),
			native,
		},
		outcomes,
	};
}

type Period = { from: string; to: string };
export type SearchEvidenceQuery = {
	id: string;
	labels: Pick<Page, "host" | "path">[];
	current: Period;
	previous: Period | null;
	touch: SearchReport["touch"];
	now: Date;
};
export async function readSearchEvidence(db: DB, q: SearchEvidenceQuery) {
	const site = (
		await execute<Site>(
			db,
			"select id,analytics_mode as mode,base_currency as base from sites where id=$1 and archived_at is null",
			[q.id],
		)
	).rows[0];
	if (!site) return null;
	const measure = (p: Period) =>
		nativeWindow(db, site, p.from, p.to, q.labels, q.touch, q.now);
	return {
		mode: site.mode,
		current: await measure(q.current),
		previous: q.previous && (await measure(q.previous)),
	};
}
export type SearchEvidence = NonNullable<
	Awaited<ReturnType<typeof readSearchEvidence>>
>;
