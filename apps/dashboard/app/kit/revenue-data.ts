import type {
	LoadedRevenue,
	Money,
	RevenueBreakdown,
	RevenueRow,
	RevenueRows,
	RevenueSeries,
	RevenueTotals,
} from "@/lib/revenue";
import { parseRevenueView } from "@/lib/revenue-view";

/**
 * Fixed answers of the revenue routes for the kit pages, in the shape the
 * generated client gives them, so the Revenue page's parts can be seen in
 * every state with no server. The amounts are in minor units, as the API
 * answers them.
 */

const AS_OF = "2026-12-07T12:00:00.000Z";
const FRESHNESS = {
	state: "fresh",
	as_of: AS_OF,
	stale_after_minutes: 60,
	last_event_at: "2026-12-07T11:58:00.000Z",
	last_test_event_at: null,
	kinds: {
		browser: { state: "fresh", last_event_at: "2026-12-07T11:58:00.000Z" },
	},
};
const RANGE = {
	from: "2026-12-01T00:00:00.000Z",
	to: "2026-12-08T00:00:00.000Z",
	from_date: "2026-12-01",
	to_date: "2026-12-07",
	time_zone: "UTC",
};

export const money = (currency: string, net: number, gross = net): Money => ({
	currency,
	minor_unit_digits: 2,
	gross_revenue: gross,
	refunds: gross - net,
	refunds_reversed: 0,
	disputes: 0,
	disputes_won: 0,
	net_revenue: net,
	revenue_per_visitor: null,
});

export const KIT_VIEW = parseRevenueView(new URLSearchParams());
export const KIT_PATH = "/kit";
export const KIT_PARAMS = new URLSearchParams();

export const KIT_TOTALS: LoadedRevenue<RevenueTotals> = {
	ok: true,
	data: {
		site_id: "00000000-0000-4000-8000-000000000000",
		range: RANGE,
		livemode: true,
		touch: "first",
		base_currency: "USD",
		payment_warnings: [],
		visitors: 4210,
		purchases: 38,
		new_customers: 17,
		conversion_rate: 0.004038,
		currencies: [
			{ ...money("USD", 186_300, 192_200), revenue_per_visitor: 44.25 },
			{ ...money("EUR", 9_900), revenue_per_visitor: 2.35 },
		],
		freshness: FRESHNESS,
	} as unknown as RevenueTotals,
};

const DAY_NET = [12_400, 31_900, 0, 24_800, 49_500, -1_900, 69_600];

export const KIT_SERIES: LoadedRevenue<RevenueSeries> = {
	ok: true,
	data: {
		site_id: "00000000-0000-4000-8000-000000000000",
		range: RANGE,
		interval: "day",
		livemode: true,
		touch: "first",
		base_currency: "USD",
		payment_warnings: [],
		points: DAY_NET.map((net, i) => ({
			start: `2026-12-0${i + 1}T00:00:00.000Z`,
			end: `2026-12-0${i + 2}T00:00:00.000Z`,
			label: `2026-12-0${i + 1}`,
			visitors: 600,
			purchases: 5,
			new_customers: 2,
			conversion_rate: 0.0033,
			currencies: [
				{ ...money("USD", net), revenue_per_visitor: net / 600 },
				{
					...money("EUR", i === 4 ? 9_900 : 0),
					revenue_per_visitor: null,
				},
			],
		})),
		freshness: FRESHNESS,
	} as unknown as RevenueSeries,
};

export type KitRow = {
	visitors: number;
	conversion_rate: number | null;
	value: string | null;
	purchases: number;
	new_customers: number;
	currencies: Money[];
};

export const row = (
	value: string | null,
	net: number,
	purchases = 3,
	eur = 0,
): KitRow => ({
	value,
	purchases,
	new_customers: Math.ceil(purchases / 2),
	visitors: 100,
	conversion_rate: Math.ceil(purchases / 2) / 100,
	currencies: [
		{ ...money("USD", net), revenue_per_visitor: net / 100 },
		{ ...money("EUR", eur), revenue_per_visitor: eur / 100 },
	],
});

export const KIT_ROWS: KitRow[] = [
	row("search", 98_000, 14, 9_900),
	row("email", 41_300, 7),
	row("referral", 19_600, 4),
	row("direct", 4_900, 1),
	row(null, 1_900, 1),
];

export function kitBreakdown(
	rows: KitRow[],
	unexplained: [number, number, number] = [3, 2, 1],
	hasMore = false,
): LoadedRevenue<RevenueBreakdown> {
	const states = ["before_install", "no_web_session", "unattributed"] as const;
	return {
		ok: true,
		data: {
			site_id: "00000000-0000-4000-8000-000000000000",
			range: RANGE,
			livemode: true,
			touch: "first",
			base_currency: "USD",
			payment_warnings: [],
			dimension: "channel",
			rows,
			unexplained: states.map((state, i) => ({
				state,
				visitors: null,
				conversion_rate: null,
				purchases: unexplained[i] ?? 0,
				new_customers: 0,
				currencies: [money("USD", (unexplained[i] ?? 0) * 4_900)],
			})),
			limit: 10,
			offset: 0,
			has_more: hasMore,
			freshness: FRESHNESS,
		} as unknown as RevenueBreakdown,
	};
}

export const TOO_LARGE = { ok: false, failure: "too_large" } as const;
export const FAILED = { ok: false, failure: "failed" } as const;

/** A row of the list of recent money (#310). */
const moneyRow = (over: Partial<RevenueRow>): RevenueRow => ({
	id: "00000000-0000-4000-8000-000000000000",
	occurred_at: "2026-12-06T14:05:00.000Z",
	type: "payment",
	amount_minor: 4900,
	currency: "USD",
	minor_unit_digits: 2,
	attribution_state: "attributed",
	attribution_basis: "session",
	credited_to: { channel: "search", source: "google" },
	actor: { type: "visitor", id: "0123456789abcdef0123456789abcdef" },
	settled_in_base_currency: false,
	amount_with_tax_minor: null,
	payment_issues: [],
	amount_estimated: false,
	...over,
});

export const KIT_MONEY_ROWS: RevenueRow[] = [
	moneyRow({
		id: "00000000-0000-4000-8000-000000000004",
		occurred_at: "2026-12-07T09:12:00.000Z",
		type: "refund",
		amount_minor: 1900,
		attribution_basis: "payment",
		actor: null,
	}),
	moneyRow({
		id: "00000000-0000-4000-8000-000000000003",
		occurred_at: "2026-12-06T18:40:00.000Z",
		type: "renewal",
		amount_minor: 9900,
		currency: "EUR",
		attribution_basis: "user",
		credited_to: { channel: "email", source: "newsletter-december-2026" },
		actor: { type: "user", id: "account-4c1e9b7a-long-user-id" },
		settled_in_base_currency: true,
	}),
	moneyRow({ id: "00000000-0000-4000-8000-000000000002" }),
	moneyRow({
		id: "00000000-0000-4000-8000-000000000001",
		occurred_at: "2026-12-05T08:00:00.000Z",
		amount_minor: 123456,
		currency: "HUF",
		attribution_state: "before_install",
		attribution_basis: null,
		credited_to: null,
		actor: null,
	}),
];

export function kitMoneyRows(
	rows: RevenueRow[],
	next: string | null = null,
): LoadedRevenue<RevenueRows> {
	return {
		ok: true,
		data: {
			site_id: "00000000-0000-4000-8000-00000000000a",
			range: RANGE,
			as_of: AS_OF,
			livemode: true,
			touch: "first",
			rows,
			limit: 25,
			next_cursor: next,
			freshness: FRESHNESS,
		} as unknown as RevenueRows,
	};
}
