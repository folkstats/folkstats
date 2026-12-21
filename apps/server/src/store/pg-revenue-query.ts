import { type QueryExecutorProvider, type RawBuilder, sql } from "kysely";
import {
	LIMITS,
	type Operator,
	REVENUE_DIMENSIONS,
	type RevenueDimension,
	type Touch,
} from "../query/definitions.js";
import { daysBetween } from "../query/range.js";
import type { Channel } from "../sources/channels.js";
import {
	type BreakdownQuery,
	type ConversionMoney,
	type CurrencyMoney,
	type PaymentIssue,
	type PaymentWarning,
	type RevenueBreakdownQuery,
	type RevenueFigures,
	type RevenueFilter,
	type RevenueQuery,
	type RevenueRow,
	type RevenueRowsQuery,
	type RevenueRowType,
	type RevenueSeriesQuery,
	type SiteActivity,
	SumTooLargeError,
	type UnexplainedState,
} from "./event-store.js";
import { revenueRowActors } from "./pg-identity.js";
import { escapeLike } from "./pg-site-store.js";

/**
 * The SQL of the revenue reports (#65), with money from `revenue_events`. It is
 * called inside the query store's read-only transaction, alongside the visitors
 * of the same request, and names no event table.
 *
 * Every figure is a sum over stored rows, grouped, and never what is left of
 * another figure. Money is placed by `occurred_at`, each row in its own
 * period, so a refund lowers the period it happened in. A row counts in the
 * base currency with its settled amount when its settled currency is the
 * base currency, and in its own currency with its own amount otherwise.
 * Nothing is converted.
 *
 * What keeps a request out of SQL is what keeps the query API's out (see
 * "What keeps a request out of SQL" in `docs/architecture.md`). A touch, a
 * dimension and an operator each select a fragment from a map written here,
 * and a value, the site, the dates, the base currency and the limits are
 * bound parameters.
 *
 * `r` is a revenue row and `p` an earlier purchase of the same customer.
 */

type Fragment = RawBuilder<unknown>;

function lookup<T>(map: Record<string, T>, key: string, what: string): T {
	if (!Object.hasOwn(map, key)) throw new Error(`Unknown ${what}.`);
	return map[key] as T;
}

/** The snapshot's column for each touch and label (migration 0023). */
const TOUCH_SQL: Record<Touch, Record<RevenueDimension, Fragment>> = {
	first: {
		channel: sql`r.first_channel`,
		source: sql`r.first_source`,
		utm_campaign: sql`r.first_campaign`,
		landing_page: sql`r.first_landing_page`,
	},
	last: {
		channel: sql`r.last_channel`,
		source: sql`r.last_source`,
		utm_campaign: sql`r.last_campaign`,
		landing_page: sql`r.last_landing_page`,
	},
};

function column(touch: Touch, dimension: RevenueDimension): Fragment {
	return lookup(lookup(TOUCH_SQL, touch, "touch"), dimension, "dimension");
}

function first(values: string[]): string {
	const value = values[0];
	if (value === undefined) throw new Error("A filter needs a value.");
	return value;
}

/**
 * The operators of the query API, with the same meaning (`OPERATOR_SQL` in
 * `pg-query.ts`). `neq` counts a row with no value as not equal, so an
 * unexplained row, which has no label, passes it.
 */
const OPERATOR_SQL: Record<
	Operator,
	(column: Fragment, values: string[]) => Fragment
> = {
	eq: (c, values) => sql`${c} = ${first(values)}::text`,
	neq: (c, values) => sql`${c} is distinct from ${first(values)}::text`,
	contains: (c, values) =>
		sql`${c} ilike ${`%${escapeLike(first(values))}%`}::text escape '\\'`,
	in: (c, values) => sql`${c} = any(${values}::text[])`,
};

/** The rows of the site, the mode and the range, with every filter. */
function where(query: RevenueQuery, from: Date, to: Date): Fragment {
	const parts: Fragment[] = [
		sql`r.site_id = ${query.siteId}::uuid`,
		sql`r.livemode = ${query.livemode}`,
		sql`r.occurred_at >= ${from}::timestamptz`,
		sql`r.occurred_at < ${to}::timestamptz`,
	];
	for (const filter of query.filters) parts.push(predicate(query, filter));
	return sql.join(parts, sql` and `);
}

function predicate(query: RevenueQuery, filter: RevenueFilter): Fragment {
	const op = lookup(OPERATOR_SQL, filter.operator, "operator");
	return op(column(query.touch, filter.dimension), filter.values);
}

/**
 * One row's amount and currency in the report. A settled pair counts only
 * when it is in the base currency, bound for a report or read from the
 * site for the summary.
 */
function reported(base: string | Fragment): {
	amount: Fragment;
	currency: Fragment;
} {
	return {
		amount: sql`case when r.settled_currency = ${base}::text then r.settled_amount_minor else r.amount_minor end`,
		currency: sql`case when r.settled_currency = ${base}::text then r.settled_currency else r.currency end`,
	};
}

/** A payment or a renewal above zero. */
const PURCHASE = sql`(r.type in ('payment', 'renewal') and r.amount_minor > 0)`;

/**
 * A purchase that is the first stored purchase of its customer, on this site
 * and in this mode. Money is the same customer's when it shares the
 * provider's customer id, or the site's account id. Money with neither is a
 * customer of its own. Purchases at one instant are ordered by the row id, so
 * one of them is the first. The visitor hash is never read.
 *
 * Each lookup is the first purchase of the customer id or of the account id,
 * one probe of `revenue_events_customer_purchase` or
 * `revenue_events_user_purchase`, which hold the purchases in that order. So
 * the work is one probe a purchase, whatever order the rows were stored in.
 * Before the review of #65 the lookup asked whether any earlier purchase
 * existed, through an index with no time in it, and a customer's purchases
 * stored newest first cost the square of their number (`testing/revenue-old.ts`).
 * A link between the two ids counts from the row that makes it onward (see
 * "Reports and reconciliation" in `docs/architecture.md`).
 */
export const NEW_CUSTOMER = sql`(${PURCHASE}
	and (r.customer_ref is null or r.id = (
		select p.id from revenue_events p
		where p.site_id = r.site_id and p.provider = r.provider
			and p.livemode = r.livemode and p.customer_ref = r.customer_ref
			and p.type in ('payment', 'renewal') and p.amount_minor > 0
		order by p.occurred_at, p.id
		limit 1))
	and (r.user_id is null or r.id = (
		select p.id from revenue_events p
		where p.site_id = r.site_id and p.livemode = r.livemode
			and p.user_id = r.user_id
			and p.type in ('payment', 'renewal') and p.amount_minor > 0
		order by p.occurred_at, p.id
		limit 1)))`;

function signed(amount: Fragment): Fragment {
	return sql`case when r.type in ('refund', 'dispute') then -(${amount}) else ${amount} end`;
}

/**
 * Both windows of the Sites page (#171). Probe each selected site for
 * live money of any age. Freshness already identified live webhooks.
 * Read just the two days for the sums. No secret value, customer or visitor is needed.
 */
export async function siteRevenue(
	exec: QueryExecutorProvider,
	sites: Map<string, SiteActivity>,
	previousSince: Date,
	since: Date,
	until: Date,
) {
	const { amount, currency } = reported(sql`s.base_currency`);
	const result = await sql<{
		site_id: string;
		has_money: boolean | null;
		base: string;
		currency: string | null;
		current: boolean | null;
		net: string | null;
	}>`
		select s.id as site_id, s.base_currency as base, m.currency, m.current, m.net,
			case when m.currency is null then (
				select true from revenue_events e where e.site_id=s.id and e.livemode limit 1
			) end as has_money
		from sites s
		left join lateral (
			select ${currency} as currency, r.occurred_at >= ${since}::timestamptz as current,
				sum(${signed(amount)})::text as net
			from revenue_events r
			where r.site_id = s.id and r.livemode
				and r.occurred_at >= ${previousSince}::timestamptz
				and r.occurred_at < ${until}::timestamptz
			group by 1, 2
		) m on true
		where s.id = any(${[...sites.keys()]}::uuid[])
		order by m.currency collate "C"
	`.execute(exec);
	for (const row of result.rows) {
		const site = sites.get(row.site_id);
		if (!site) throw new Error("Unrequested site in revenue summary.");
		if (
			row.currency === null &&
			!row.has_money &&
			site.lastEventAtByKind.stripe === undefined
		)
			continue;
		site.revenue ??= {
			current: [{ currency: row.base, netMinor: 0 }],
			previous: [{ currency: row.base, netMinor: 0 }],
		};
		if (row.currency === null || row.net === null) continue;
		const period = row.current ? site.revenue.current : site.revenue.previous;
		const net = Number(row.net);
		const entry = {
			currency: row.currency,
			netMinor: Number.isSafeInteger(net) ? net : null,
		};
		if (row.currency === row.base) period[0] = entry;
		else period.push(entry);
	}
}

/**
 * Net first-touch money for exactly the labels of a traffic page (#51).
 * No revenue ranking or customer probes. A filter the attribution snapshot
 * cannot express makes the column unavailable. Unattributed rows never
 * enter a missing-label group.
 */
export async function conversionRevenue(
	exec: QueryExecutorProvider,
	query: BreakdownQuery,
	base: string,
	from: Date,
	to: Date,
	labels: (string | null)[],
) {
	const dimension = REVENUE_DIMENSIONS.find((d) => d === query.dimension);
	if (
		!dimension ||
		(query.kinds && (query.kinds.length !== 1 || query.kinds[0] !== "person"))
	)
		return null;
	const filters: RevenueFilter[] = [];
	for (const filter of query.filters) {
		const dimension = REVENUE_DIMENSIONS.find((d) => d === filter.dimension);
		if (!dimension) return null;
		filters.push({ ...filter, dimension });
	}
	const value = column("first", dimension);
	const { amount, currency } = reported(base);
	const report: RevenueQuery = {
		...query,
		baseCurrency: base,
		filters,
		touch: "first",
		livemode: true,
	};
	const result = await sql<{
		label: string | null;
		currency: string;
		net: string;
	}>`
		select ${value} as label, ${currency} as currency, sum(${signed(amount)})::text as net
		from revenue_events r
		where ${where(report, from, to)} and r.attribution_state='attributed'
			and (${value}=any(${labels}::text[]) or (${value} is null and ${labels.includes(null)}::boolean))
		group by 1, 2
		order by 2
	`.execute(exec);
	// As on the Sites page (#171), a real zero requires a live connection
	// or stored live money. A matching row is already that evidence.
	if (!result.rows.length) {
		const connected = await sql`
			select 1 from stripe_webhook_secrets where site_id=${query.siteId}::uuid and livemode
			union all
			select 1 from polar_connections where site_id=${query.siteId}::uuid and livemode
			union all
			select 1 from revenue_events where site_id=${query.siteId}::uuid and livemode
			limit 1
		`.execute(exec);
		if (!connected.rows.length) return null;
	}
	const money = new Map<string | null, ConversionMoney[]>(
		labels.map((label) => [label, [{ currency: base, netMinor: 0 }]]),
	);
	for (const row of result.rows) {
		const entries = money.get(row.label);
		if (!entries) throw new Error("Unexpected conversion label.");
		const net = Number(row.net);
		const entry = {
			currency: row.currency,
			netMinor: Number.isSafeInteger(net) ? net : null,
		};
		if (row.currency === base) entries[0] = entry;
		else entries.push(entry);
	}
	return money;
}

/** The sums of a group, as text, because a sum of bigints is numeric. */
function sums(amount: Fragment): Fragment {
	return sql`
		coalesce(sum(${amount}) filter (where r.type in ('payment', 'renewal')), 0)::text as gross,
		coalesce(sum(${amount}) filter (where r.type = 'refund'), 0)::text as refunds,
		coalesce(sum(${amount}) filter (where r.type = 'refund_reversed'), 0)::text as refunds_reversed,
		coalesce(sum(${amount}) filter (where r.type = 'dispute'), 0)::text as disputes,
		coalesce(sum(${amount}) filter (where r.type = 'dispute_reversed'), 0)::text as disputes_won,
		coalesce(sum(${signed(amount)}), 0)::text as net,
		(count(*) filter (where ${PURCHASE}))::int as purchases,
		(count(*) filter (where ${NEW_CUSTOMER}))::int as new_customers`;
}

interface SumRow {
	currency: string;
	gross: string;
	refunds: string;
	refunds_reversed: string;
	disputes: string;
	disputes_won: string;
	net: string;
	purchases: number;
	new_customers: number;
}

/** A sum as a JSON number, or an error when JSON could not carry it exactly. */
function whole(text: string): number {
	const value = Number(text);
	if (!Number.isSafeInteger(value)) throw new SumTooLargeError();
	return value;
}

/** The base currency first, then the others in code order. */
function byCurrency(base: string) {
	return (a: CurrencyMoney, b: CurrencyMoney): number =>
		a.currency === base
			? -1
			: b.currency === base
				? 1
				: a.currency < b.currency
					? -1
					: a.currency > b.currency
						? 1
						: 0;
}

/**
 * The figures of one group from its rows, one row for each currency. The
 * counts of the currencies add, because a row is in one currency only.
 */
export function figuresOf(rows: SumRow[], base: string): RevenueFigures {
	const money: CurrencyMoney[] = rows.map((row) => ({
		currency: row.currency,
		gross: whole(row.gross),
		refunds: whole(row.refunds),
		refundsReversed: whole(row.refunds_reversed),
		disputes: whole(row.disputes),
		disputesWon: whole(row.disputes_won),
		net: whole(row.net),
	}));
	if (!money.some((entry) => entry.currency === base)) {
		money.push({
			currency: base,
			gross: 0,
			refunds: 0,
			refundsReversed: 0,
			disputes: 0,
			disputesWon: 0,
			net: 0,
		});
	}
	money.sort(byCurrency(base));
	return {
		purchases: rows.reduce((n, row) => n + row.purchases, 0),
		newCustomers: rows.reduce((n, row) => n + row.new_customers, 0),
		money,
	};
}

function checkRange(query: RevenueQuery): void {
	const days = daysBetween(query.range.startDate, query.range.endDate);
	if (days < 1 || days > LIMITS.maxRangeDays) {
		throw new Error("The range is empty or longer than the limit.");
	}
}

/** The money of one site over `[from, to)`, one statement. */
export async function runRevenueTotals(
	exec: QueryExecutorProvider,
	query: RevenueQuery,
	from: Date,
	to: Date,
): Promise<RevenueFigures> {
	checkRange(query);
	const { amount, currency } = reported(query.baseCurrency);
	const result = await sql<SumRow>`-- revenue totals
		select ${currency} as currency, ${sums(amount)}
		from revenue_events r
		where ${where(query, from, to)}
		group by 1`.execute(exec);
	return figuresOf(result.rows, query.baseCurrency);
}

/**
 * The money of one site over `[from, to)` in the buckets that start at
 * `starts` (#285), one statement. The starts are the query API's own buckets
 * of the same range, in time order, and they tile it, so `width_bucket` puts
 * each row in the bucket whose start and end hold its `occurred_at`, as the
 * Overview's series places an event. A bucket is a sum over its own rows and
 * never what is left of the totals. Every currency with money anywhere in the
 * range is in every bucket, the base currency first, with zeros, so the
 * buckets of a figure add up to the totals.
 */
export async function runRevenueSeries(
	exec: QueryExecutorProvider,
	query: RevenueSeriesQuery,
	starts: Date[],
	from: Date,
	to: Date,
): Promise<RevenueFigures[]> {
	checkRange(query);
	if (starts.length === 0) return [];
	const { amount, currency } = reported(query.baseCurrency);
	const result = await sql<SumRow & { n: number }>`-- revenue series
		select width_bucket(r.occurred_at, ${starts.map((at) => at.toISOString())}::timestamptz[]) as n,
			${currency} as currency, ${sums(amount)}
		from revenue_events r
		where ${where(query, from, to)}
		group by 1, 2`.execute(exec);
	const buckets = starts.map((): SumRow[] => []);
	const currencies = new Set<string>([query.baseCurrency]);
	for (const row of result.rows) {
		const rows = buckets[Number(row.n) - 1];
		if (rows === undefined) throw new Error("A row fell outside the buckets.");
		rows.push(row);
		currencies.add(row.currency);
	}
	return buckets.map((rows) => {
		const figures = figuresOf(rows, query.baseCurrency);
		for (const code of currencies) {
			if (!figures.money.some((entry) => entry.currency === code)) {
				figures.money.push({
					currency: code,
					gross: 0,
					refunds: 0,
					refundsReversed: 0,
					disputes: 0,
					disputesWon: 0,
					net: 0,
				});
			}
		}
		figures.money.sort(byCurrency(query.baseCurrency));
		return figures;
	});
}

const UNEXPLAINED: readonly UnexplainedState[] = [
	"before_install",
	"no_web_session",
	"unattributed",
];

interface GroupRow extends SumRow {
	grp: "attributed" | UnexplainedState;
	value: string | null;
	n: string | null;
}

/**
 * A page of the attributed money by one label of the touch, and the three
 * kinds of unexplained money, in one statement. Each group is a sum over the
 * rows that hold its state, and a row with no state (stored before 0023) is
 * `unattributed`, as `GET /v1/sites/{id}/revenue/states` counts it. The page
 * is ordered by net revenue in the base currency, then purchases, then the
 * value in byte order with no value last. One row past the page is read to
 * say whether there is more.
 */
export async function runRevenueBreakdown(
	exec: QueryExecutorProvider,
	query: RevenueBreakdownQuery,
	from: Date,
	to: Date,
): Promise<{
	rows: { value: string | null; figures: RevenueFigures }[];
	unexplained: { state: UnexplainedState; figures: RevenueFigures }[];
	hasMore: boolean;
}> {
	checkRange(query);
	const limit = Math.min(Math.max(1, query.limit), LIMITS.maxPageSize);
	const offset = Math.max(0, query.offset);
	if (offset + limit > LIMITS.maxBreakdownRows) {
		throw new Error("The page is past the row limit.");
	}
	const { amount, currency } = reported(query.baseCurrency);
	const value = column(query.touch, query.dimension);
	const result = await sql<GroupRow>`-- revenue breakdown
		with g as (
			select
				case when r.attribution_state = 'attributed' then 'attributed'
					else coalesce(r.attribution_state, 'unattributed') end as grp,
				case when r.attribution_state = 'attributed' then ${value} end as value,
				${currency} as currency,
				${sums(amount)}
			from revenue_events r
			where ${where(query, from, to)}
			group by 1, 2, 3
		),
		page as (
			select value, row_number() over (
				order by key desc, purchases desc, value collate "C" asc nulls last
			) as n
			from (
				select value,
					coalesce(sum(net::numeric) filter (where currency = ${query.baseCurrency}::text), 0) as key,
					sum(purchases) as purchases
				from g where grp = 'attributed'
				group by value
				order by key desc, purchases desc, value collate "C" asc nulls last
				limit ${limit + 1} offset ${offset}
			) k
		)
		select g.*, page.n::text as n
		from g left join page
			on g.grp = 'attributed' and g.value is not distinct from page.value
		where g.grp <> 'attributed' or page.n is not null
		order by page.n nulls last, g.currency`.execute(exec);
	const pages = new Map<number, { value: string | null; rows: SumRow[] }>();
	const kinds = new Map<UnexplainedState, SumRow[]>(
		UNEXPLAINED.map((state) => [state, []]),
	);
	for (const row of result.rows) {
		if (row.grp === "attributed") {
			const n = Number(row.n);
			const entry = pages.get(n) ?? { value: row.value, rows: [] };
			entry.rows.push(row);
			pages.set(n, entry);
		} else {
			const rows = kinds.get(row.grp);
			if (rows === undefined) throw new Error("A state that is not known.");
			rows.push(row);
		}
	}
	const ordered = [...pages.entries()]
		.sort(([a], [b]) => a - b)
		.map(([, entry]) => ({
			value: entry.value,
			figures: figuresOf(entry.rows, query.baseCurrency),
		}));
	return {
		rows: ordered.slice(0, limit),
		unexplained: UNEXPLAINED.map((state) => ({
			state,
			figures: figuresOf(kinds.get(state) ?? [], query.baseCurrency),
		})),
		hasMore: ordered.length > limit,
	};
}

/**
 * Payment checks (#204). Only the side being reported is cut by the range,
 * filters or cursor. Probe the payment index once per distinct payment in
 * that selection and group all its movements by object, kind and charged
 * currency. Each reversal offsets at most its own original. An orphan or
 * an excess credit must never hide an excessive refund on another object.
 * Sum bigint differences in Postgres as numeric, including across dates.
 */
function paymentIssues(query: RevenueQuery, selected: Fragment): Fragment {
	const site = sql`${query.siteId}::uuid`;
	const live = sql`${query.livemode}`;
	return sql`
		with target as materialized (
			select r.id, r.provider, r.payment_object_id, r.provider_object_id,
				r.type, r.currency, r.amount_minor, r.attribution_state,
				r.first_channel, r.first_source, r.first_campaign, r.first_landing_page,
				r.last_channel, r.last_source, r.last_campaign, r.last_landing_page
			from revenue_events r
			where r.payment_object_id is not null and ${selected}
		),
		pairs as (
			select k.provider, k.payment_object_id, m.provider_object_id, m.currency,
				m.type in ('refund','refund_reversed') as refund,
				max(m.amount_minor) filter (where m.type in ('refund','dispute')) as taken,
				max(m.amount_minor) filter (where m.type in ('refund_reversed','dispute_reversed')) as returned
			from (select distinct provider, payment_object_id from target) k
			cross join lateral (
				select type, currency, provider_object_id, amount_minor
				from revenue_events m
				where m.site_id = ${site} and m.livemode = ${live}
					and m.provider = k.provider and m.payment_object_id = k.payment_object_id
				offset 0
			) m
			group by 1, 2, 3, 4, 5
		),
		balances as (
			select pairs.*,
				sum(greatest(taken - coalesce(returned,0),0)) over
					(partition by provider, payment_object_id, currency, refund) as outstanding
			from pairs
		)
		select t.id, issues.issue
		from target t
		join balances b on b.provider = t.provider and b.payment_object_id = t.payment_object_id
			and b.provider_object_id = t.provider_object_id and b.currency = t.currency
			and b.refund = (t.type in ('refund','refund_reversed'))
		left join revenue_events p on p.site_id = ${site} and p.livemode = ${live}
			and p.provider = t.provider and p.provider_object_id = t.payment_object_id
			and p.movement = 'payment'
		cross join lateral unnest(array[
			case when p.id is null then 'payment_missing' end,
			case when t.currency <> p.currency then 'currency_mismatch' end,
			case when t.currency = p.currency and b.outstanding > p.amount_minor
				and t.type in ('refund','dispute') and b.taken > coalesce(b.returned,0)
				then case when b.refund then 'refunds_exceed_payment' else 'disputes_exceed_payment' end end,
			case when t.type in ('refund_reversed','dispute_reversed') and b.taken is null
				then 'reversal_without_original' end,
			case when t.type in ('refund_reversed','dispute_reversed') and t.amount_minor > b.taken
				then 'reversal_exceeds_original' end,
			case when p.id is not null and
				row(coalesce(t.attribution_state,'unattributed'),
					t.first_channel, t.first_source, t.first_campaign, t.first_landing_page,
					t.last_channel, t.last_source, t.last_campaign, t.last_landing_page)
				is distinct from
				row(coalesce(p.attribution_state,'unattributed'),
					p.first_channel, p.first_source, p.first_campaign, p.first_landing_page,
					p.last_channel, p.last_source, p.last_campaign, p.last_landing_page)
				then 'attribution_mismatch' end
		]) issues(issue)
		where issues.issue is not null`;
}

/** One count per reason across the entire filtered report, never a page. */
export async function paymentWarnings(
	exec: QueryExecutorProvider,
	query: RevenueQuery,
	from: Date,
	to: Date,
): Promise<PaymentWarning[]> {
	const checked = paymentIssues(query, where(query, from, to));
	const result = await sql<PaymentWarning>`-- payment warnings
		select issue, count(*)::float8 as rows from (${checked}) checks
		group by issue order by issue collate "C"`.execute(exec);
	return result.rows;
}

async function pageIssues(
	exec: QueryExecutorProvider,
	query: RevenueQuery,
	listed: ListedRow[],
) {
	const ids = listed
		.filter((row) => row.payment_object_id !== null)
		.map((row) => row.id);
	const issues = new Map<string, PaymentIssue[]>();
	if (!ids.length) return issues;
	const checked = paymentIssues(
		query,
		sql`r.site_id = ${query.siteId}::uuid and r.livemode = ${query.livemode} and r.id = any(${ids}::uuid[])`,
	);
	const result = await sql<{
		id: string;
		issues: PaymentIssue[];
	}>`-- payment issues
		select id, array_agg(issue order by issue collate "C") as issues
		from (${checked}) checks group by id`.execute(exec);
	for (const row of result.rows) issues.set(row.id, row.issues);
	return issues;
}

interface ListedRow {
	actor_unlinked: boolean;
	id: string;
	occurred_at: Date;
	at_us: string;
	type: RevenueRowType;
	amount_minor: string;
	currency: string;
	state: "attributed" | UnexplainedState;
	basis: RevenueRow["basis"];
	channel: Channel | null;
	source: string | null;
	user_id: string | null;
	session_id: string | null;
	provider: string;
	livemode: boolean;
	payment_object_id: string | null;
	settled_in_base: boolean;
	amount_with_tax_minor: string | null;
	amount_estimated: boolean;
}

/**
 * One page of a site's revenue rows (#310), newest first by `occurred_at` and
 * then by id. Payment checks read only the named payments on this page
 * and their movements.
 *
 * The list statement reads the page from `revenue_events` alone, through
 * `revenue_events_site_time_id` backwards from the end of the range, or from
 * the cursor's place, which is part of the index's condition, and stops one
 * row past the page. The time and the id of a row never change once it is
 * stored (late resolution rewrites a row's attribution and not its time), and
 * the pair is unique, so a page from a cursor neither repeats nor skips a row
 * that was there when the page before was read. A row written later with an
 * earlier time is found by a later page, and one with a later time by none.
 * `revenue-plan.itest.ts` holds the plan.
 *
 * The actor lookup gives each row its actor by the rule of the actor of
 * a revenue row, `revenueRowActors` in the identity module (#210), with the
 * links and marks made before `asOf`, for the rows of the page only. It is
 * the rule a journey shows money by, written there a second time in SQL, and
 * a guard test holds that every row with an actor is on that actor's journey
 * in its mode. Its lookup of payments is marked `-- revenue row payments`
 * and `revenue-plan.itest.ts` holds its plan too.
 */
export async function runRevenueRows(
	exec: QueryExecutorProvider,
	query: RevenueRowsQuery,
	from: Date,
	to: Date,
): Promise<{ rows: RevenueRow[]; hasMore: boolean }> {
	checkRange(query);
	const limit = Math.min(Math.max(1, query.limit), LIMITS.maxPageSize);
	const parts: Fragment[] = [where(query, from, to)];
	if (query.after !== null) {
		parts.push(
			sql`(r.occurred_at, r.id) < (timestamptz 'epoch' + ${query.after.at}::bigint * interval '1 microsecond', ${query.after.id}::uuid)`,
		);
	}
	const page = await sql<ListedRow>`-- revenue rows
		select r.id, r.occurred_at,
			((extract(epoch from r.occurred_at) * 1000000)::bigint)::text as at_us,
			r.type, r.amount_minor::text as amount_minor, r.currency,
			coalesce(r.attribution_state, 'unattributed') as state,
			r.attribution_basis as basis,
			case when r.attribution_state = 'attributed' then ${column(query.touch, "channel")} end as channel,
			case when r.attribution_state = 'attributed' then ${column(query.touch, "source")} end as source,
			r.actor_unlinked,r.user_id, r.session_id, r.provider, r.livemode, r.payment_object_id,
			coalesce(r.settled_currency = ${query.baseCurrency}::text, false) as settled_in_base,
			r.amount_with_tax_minor::text as amount_with_tax_minor, r.amount_estimated
		from revenue_events r
		where ${sql.join(parts, sql` and `)}
		order by r.occurred_at desc, r.id desc
		limit ${limit + 1}::int`.execute(exec);
	const listed = page.rows.slice(0, limit);
	const issues = await pageIssues(exec, query, listed);
	const actors = await revenueRowActors(exec, query.siteId, listed, query.asOf);
	return {
		rows: listed.map((row) => ({
			id: row.id,
			occurredAt: row.occurred_at,
			type: row.type,
			amountMinor: whole(row.amount_minor),
			currency: row.currency,
			state: row.state,
			basis: row.basis,
			creditedTo:
				row.channel === null
					? null
					: { channel: row.channel, source: row.source },
			actor: actors.get(row.id) ?? null,
			settledInBase: row.settled_in_base,
			amountWithTaxMinor:
				row.amount_with_tax_minor === null
					? null
					: whole(row.amount_with_tax_minor),
			amountEstimated: row.amount_estimated,
			paymentIssues: issues.get(row.id) ?? [],
			key: { at: row.at_us, id: row.id },
		})),
		hasMore: page.rows.length > limit,
	};
}
