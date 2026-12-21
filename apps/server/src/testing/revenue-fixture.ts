import type pg from "pg";
import type { Sess } from "./query-fixture.js";

/**
 * The fixture of the revenue query API (#65), worked out by hand. Every
 * answer the tests expect is written out below, with its arithmetic, so a
 * reviewer can check each one without running anything.
 *
 * Site R is in America/New_York with the base currency EUR. October 2026 is
 * EDT there (UTC-4) from its first day to its last, so the local month
 * October is [2026-10-01T04:00Z, 2026-11-01T04:00Z). The clocks go back on
 * 2026-11-01 at 06:00Z, after the end of the range. September 2026 is
 * [2026-09-01T04:00Z, 2026-10-01T04:00Z).
 *
 * Site W is another site with money of its own, some of it under the same
 * customer id and the same account id as R's. None of it may ever appear in
 * an answer about R, and it must not make a customer of R look returning.
 *
 * Money is counted by `occurred_at`, each row in its own period. A row
 * counts in EUR with its settled amount when its settled currency is EUR,
 * the base currency, and in its own currency with its own amount otherwise.
 *
 * ROWS OF SITE R, LIVE. The touches are channel / source / campaign /
 * landing page, first touch then last touch.
 *
 *  id   type       when (UTC)          amount        settled    counts as   state           customer / user
 *  P13  payment    2026-10-01T03:59Z     800 EUR     -           800 EUR    unattributed    cus_i          Sep 30 local, outside October
 *  P10  payment    2026-10-01T05:00Z       0 EUR     -             0 EUR    attributed      cus_g          a zero invoice (a trial)
 *  P7   renewal    2026-10-02T12:00Z    4000 USD     3500 GBP   4000 USD    before_install  cus_e          settled in a third currency, not used
 *  P1   payment    2026-10-03T12:00Z   10000 EUR     -         10000 EUR    attributed      cus_a / u_a
 *  P3   payment    2026-10-04T12:00Z    5000 USD     4600 EUR   4600 EUR    attributed      cus_b
 *  P4   payment    2026-10-06T12:00Z    3000 USD     -          3000 USD    attributed      cus_c
 *  P5   payment    2026-10-09T12:00Z    2000 EUR     -          2000 EUR    no_web_session  u_d
 *  R1   refund     2026-10-10T12:00Z    2500 EUR     -          2500 EUR    attributed      cus_a, of P1   a partial refund
 *  R2   refund     2026-10-12T12:00Z    1500 EUR     -          1500 EUR    attributed      cus_a, of P1   a second partial refund
 *  D1   dispute    2026-10-14T12:00Z    5000 USD     4600 EUR   4600 EUR    attributed      cus_b, of P3
 *  P8   payment    2026-10-15T12:00Z    1500 EUR     -          1500 EUR    unattributed    none           no customer and no account
 *  P9   payment    2026-10-16T12:00Z     500 USD     -           500 USD    (no state)      cus_f          stored before states existed
 *  D2   dispute    2026-10-18T12:00Z    3000 USD     -          3000 USD    attributed      cus_c, of P4   a dispute lost
 *  P2   renewal    2026-10-20T12:00Z   10000 EUR     -         10000 EUR    attributed      cus_a
 *  P6   payment    2026-10-21T12:00Z    1000 EUR     -          1000 EUR    no_web_session  u_d
 *  D1r  disp_rev   2026-10-25T12:00Z    5000 USD     4600 EUR   4600 EUR    attributed      cus_b, of P3   the dispute D1 was won
 *  P11  renewal    2026-11-01T03:30Z    2000 EUR     -          2000 EUR    attributed      cus_g          Oct 31 23:30 local, the last half hour
 *  P12  payment    2026-11-01T04:00Z    9999 EUR     -          9999 EUR    attributed      cus_h          the first instant after October
 *  P7a  payment    2026-09-02T12:00Z    4000 USD     -          4000 USD    before_install  cus_e          the first payment of cus_e
 *
 * The touches of the attributed rows (a refund and a dispute copy their
 * payment's, a renewal its customer's).
 *   cus_a (P1, P2, R1, R2)  first  search / Google / spring / /pricing
 *                           last   social / Reddit / -      / /blog
 *   cus_b (P3, D1, D1r)     first  social / Reddit / -      / /blog
 *                           last   social / Reddit / -      / /blog
 *   cus_c (P4, D2)          first  direct / -      / -      / /
 *                           last   search / Google / fall   / /pricing
 *   cus_g (P10, P11)        first  paid   / Ads    / black  / /promo
 *                           last   paid   / Ads    / black  / /promo
 *   cus_h (P12)             first  search / Google / -      / /
 *                           last   search / Google / -      / /
 *
 * ROWS OF SITE R, TEST MONEY.
 *  T1   payment    2026-10-05T12:00Z    7000 EUR     attributed, cus_a / u_a, touches of cus_a
 *  T2   refund     2026-10-06T12:00Z    1000 EUR     attributed, of T1
 *
 * ROWS OF SITE W, LIVE. Both name cus_a and u_a, as R's P1 does.
 *  W0   payment    2026-09-01T12:00Z  100000 EUR     attributed, search
 *  W1   payment    2026-10-05T12:00Z   50000 EUR     attributed, search
 *
 * VISITORS OF SITE R. One session of one page view each, so each is one
 * visitor, all in October except v11.
 *   v1 to v4    search / Google, Oct 5 to Oct 8, 14:00Z
 *   v5, v6      social / Reddit, Oct 9 and Oct 10, 14:00Z
 *   v7 to v10   direct, Oct 11 to Oct 14, 14:00Z
 *   v11         direct, 2026-10-01T03:00Z, which is Sep 30 23:00 local
 * October has 10 visitors, 4 of them from search. September has 1.
 *
 * ANSWERS, LIVE, OCTOBER, FIRST TOUCH (the default).
 *
 * In the range: P10 P7 P1 P3 P4 P5 R1 R2 D1 P8 P9 D2 P2 P6 D1r P11. Not in
 * it: P13 (before), P12 (at the end, which is not included), P7a, the test
 * rows and every row of W.
 *
 * EUR. Gross is payments and renewals: P1 10000 + P2 10000 + P3 4600 + P5
 * 2000 + P6 1000 + P8 1500 + P10 0 + P11 2000 = 31100. Refunds: R1 2500 +
 * R2 1500 = 4000, two rows and never a running total (a running total would
 * read 2500 then 4000, and summed 6500). Disputes: D1 4600. Disputes won:
 * D1r 4600. Net: 31100 - 4000 - 4600 + 4600 = 27100. The dispute won leaves
 * net as if there had been no dispute (31100 - 4000 = 27100).
 *
 * USD. Gross: P4 3000 + P7 4000 + P9 500 = 7500. Refunds 0. Disputes: D2
 * 3000, lost, nothing won back. Net: 7500 - 3000 = 4500.
 *
 * Nothing in GBP, because P7's settled currency is not the base currency.
 *
 * Purchases are payments and renewals above zero: P1 P2 P3 P4 P5 P6 P7 P8
 * P9 P11 = 10. P10 is zero and is not one.
 *
 * New customers. A purchase is new when no earlier purchase of the site and
 * mode shares its customer id or its account id.
 *   P1  cus_a, u_a. W0 shares both but is another site.          new
 *   P2  cus_a, P1 is earlier.                                     not new
 *   P3  cus_b.                                                    new
 *   P4  cus_c.                                                    new
 *   P5  u_d.                                                      new
 *   P6  u_d, P5 is earlier.                                       not new
 *   P7  cus_e, P7a in September is earlier.                       not new
 *   P8  no customer and no account, a customer of its own.        new
 *   P9  cus_f.                                                    new
 *   P11 cus_g, P10 is earlier but zero, so not a purchase.        new
 * = 7.
 *
 * Visitors 10. Conversion rate 7 / 10 = 0.7. Revenue per visitor EUR 27100 /
 * 10 = 2710, USD 4500 / 10 = 450.
 *
 * BREAKDOWN BY CHANNEL, FIRST TOUCH. Rows ordered by net EUR, highest first,
 * then purchases, then value.
 *   search  P1 P2 R1 R2      EUR gross 20000, refunds 4000, net 16000.          purchases 2, new 1
 *   social  P3 D1 D1r        EUR gross 4600, disputes 4600, won 4600, net 4600. purchases 1, new 1
 *   paid    P10 P11          EUR gross 2000, net 2000.                          purchases 1, new 1
 *   direct  P4 D2            EUR nothing. USD gross 3000, disputes 3000, net 0. purchases 1, new 1
 *   before_install  P7       USD gross 4000, net 4000.                          purchases 1, new 0
 *   no_web_session  P5 P6    EUR gross 3000, net 3000.                          purchases 2, new 1
 *   unattributed    P8 P9    EUR gross 1500, net 1500. USD gross 500, net 500.  purchases 2, new 2
 * Each row sums the rows named in it, so the rows add up to the totals: net
 * EUR 16000 + 4600 + 2000 + 3000 + 1500 = 27100, net USD 0 + 4000 + 500 =
 * 4500, purchases 2+1+1+1+1+2+2 = 10, new 1+1+1+1+0+1+2 = 7.
 *
 * BREAKDOWN BY CHANNEL, LAST TOUCH. The unexplained rows are the same.
 *   social  P1 P2 R1 R2 P3 D1 D1r  EUR gross 24600, refunds 4000, disputes 4600, won 4600, net 20600. purchases 3, new 2
 *   paid    P10 P11                EUR gross 2000, net 2000. purchases 1, new 1
 *   search  P4 D2                  USD gross 3000, disputes 3000, net 0. purchases 1, new 1
 *
 * BREAKDOWN BY SOURCE, FIRST TOUCH. Google 16000 EUR, Reddit 4600 EUR, Ads
 * 2000 EUR, and no source (cus_c, direct) with USD net 0, last.
 *
 * FILTER channel eq search, FIRST TOUCH. Money of P1 P2 R1 R2 only: EUR
 * gross 20000, refunds 4000, net 16000, no USD. Purchases 2, new 1.
 * Visitors with a session from search: v1 to v4 = 4. Conversion 1 / 4 =
 * 0.25. Revenue per visitor EUR 16000 / 4 = 4000. In a breakdown under it,
 * the three unexplained rows are there with zeros, because none of their
 * money has a channel.
 *
 * TEST MONEY, OCTOBER. T1 and T2: EUR gross 7000, refunds 1000, net 6000.
 * Purchases 1. New 1, because live P1 of cus_a does not make test cus_a
 * returning. Visitors are the same 10 (visitors have no mode), conversion
 * 0.1, revenue per visitor EUR 600.
 *
 * SEPTEMBER, LIVE. P7a and P13: USD gross 4000, EUR gross 800. Purchases
 * 2, new 2 (cus_e first paid in September, cus_i too). cus_e paid in two
 * periods and is new in September only. Visitors 1 (v11), conversion 2.
 *
 * THE TIME SERIES (#285). Added for it, all outside October and September,
 * so no answer above changes:
 *  P14  payment    2026-11-01T05:30Z     300 EUR     attributed  cus_j, touches of cus_h  01:30 EDT, the first pass of the hour
 *  P15  payment    2026-11-01T06:30Z     200 USD     attributed  cus_j, touches of cus_h  01:30 EST, the second pass
 *  v12  a visit,   2026-11-01T06:45Z,    direct                                           01:45 EST, the second pass
 * New York goes back from 02:00 EDT to 01:00 EST at 06:00Z on 2026-11-01,
 * so the local day Nov 1 is [Nov 1 04:00Z, Nov 2 05:00Z), 25 hours, and the
 * hour from 01:00 local happens twice, [05:00Z, 06:00Z) and [06:00Z, 07:00Z).
 *
 * OCTOBER BY DAY, LIVE, FIRST TOUCH. A local day of October is
 * [D 04:00Z, D+1 04:00Z). Each row's day, with what it adds:
 *   Oct 1   P10        EUR gross 0. Not a purchase
 *   Oct 2   P7         USD gross 4000. Purchase 1, new 0
 *   Oct 3   P1         EUR gross 10000. Purchase 1, new 1
 *   Oct 4   P3         EUR gross 4600. Purchase 1, new 1
 *   Oct 5   v1         visitors 1
 *   Oct 6   P4, v2     USD gross 3000. Purchase 1, new 1. Visitors 1
 *   Oct 7   v3         visitors 1
 *   Oct 8   v4         visitors 1
 *   Oct 9   P5, v5     EUR gross 2000. Purchase 1, new 1. Visitors 1
 *   Oct 10  R1, v6     EUR refunds 2500. Visitors 1
 *   Oct 11  v7         visitors 1
 *   Oct 12  R2, v8     EUR refunds 1500. Visitors 1
 *   Oct 13  v9         visitors 1
 *   Oct 14  D1, v10    EUR disputes 4600. Visitors 1
 *   Oct 15  P8         EUR gross 1500. Purchase 1, new 1
 *   Oct 16  P9         USD gross 500. Purchase 1, new 1
 *   Oct 18  D2         USD disputes 3000
 *   Oct 20  P2         EUR gross 10000. Purchase 1, new 0
 *   Oct 21  P6         EUR gross 1000. Purchase 1, new 0
 *   Oct 25  D1r        EUR disputes won 4600
 *   Oct 31  P11        EUR gross 2000 (03:30Z on Nov 1 is 23:30 local). Purchase 1, new 1
 * Every other day of the 31 is zeros, EUR and USD both. Summed, the days
 * are the totals above: EUR gross 0+10000+4600+2000+1500+10000+1000+2000 =
 * 31100, refunds 4000, disputes 4600, won 4600, USD gross 4000+3000+500 =
 * 7500, disputes 3000, purchases 10, new 7. Visitors sum to 10 here only
 * because no visitor id has events on two days.
 *
 * OCT 31 AND NOV 1 BY HOUR, LIVE. 24 + 25 = 49 buckets of one hour from
 * [Oct 31 04:00Z]. Money in four of them:
 *   [Nov 1 03:00Z, 04:00Z) label 2026-10-31T23:00  P11 EUR 2000, new 1
 *   [Nov 1 04:00Z, 05:00Z) label 2026-11-01T00:00  P12 EUR 9999, new 1
 *   [Nov 1 05:00Z, 06:00Z) label 2026-11-01T01:00  P14 EUR 300, new 1
 *   [Nov 1 06:00Z, 07:00Z) label 2026-11-01T01:00  P15 USD 200, new 0 (cus_j paid at 05:30Z), visitors 1 (v12)
 * Totals of the two days: EUR gross 12299, USD gross 200, purchases 4, new
 * 3, visitors 1.
 */

export interface MoneyRow {
	key: string;
	site: "R" | "W";
	livemode: boolean;
	type: "payment" | "renewal" | "refund" | "dispute" | "dispute_reversed";
	/** The money object. A dispute and its reversal share one. */
	object: string;
	payment: string | null;
	at: string;
	amount: number;
	currency: string;
	settled: [number, string] | null;
	/** Null is a row stored before migration 0023, with no state. */
	state:
		| "attributed"
		| "before_install"
		| "no_web_session"
		| "unattributed"
		| null;
	customer: string | null;
	user: string | null;
	/** The snapshot of an attributed row. */
	touches: keyof typeof TOUCHES | null;
}

interface Touch {
	channel: string;
	source: string | null;
	campaign: string | null;
	landing: string | null;
}

const touch = (
	channel: string,
	source: string | null,
	campaign: string | null,
	landing: string | null,
): Touch => ({ channel, source, campaign, landing });

export const TOUCHES = {
	cus_a: {
		first: touch("search", "Google", "spring", "/pricing"),
		last: touch("social", "Reddit", null, "/blog"),
	},
	cus_b: {
		first: touch("social", "Reddit", null, "/blog"),
		last: touch("social", "Reddit", null, "/blog"),
	},
	cus_c: {
		first: touch("direct", null, null, "/"),
		last: touch("search", "Google", "fall", "/pricing"),
	},
	cus_g: {
		first: touch("paid", "Ads", "black", "/promo"),
		last: touch("paid", "Ads", "black", "/promo"),
	},
	cus_h: {
		first: touch("search", "Google", null, "/"),
		last: touch("search", "Google", null, "/"),
	},
} as const;

const row = (
	key: string,
	fields: Omit<MoneyRow, "key" | "site" | "livemode" | "object"> &
		Partial<Pick<MoneyRow, "site" | "livemode" | "object">>,
): MoneyRow => ({
	key,
	site: "R",
	livemode: true,
	object: `obj_${key}`,
	...fields,
});

const none = { payment: null, settled: null } as const;

export const MONEY: MoneyRow[] = [
	row("P13", {
		...none,
		type: "payment",
		at: "2026-10-01T03:59:00Z",
		amount: 800,
		currency: "EUR",
		state: "unattributed",
		customer: "cus_i",
		user: null,
		touches: null,
	}),
	row("P10", {
		...none,
		type: "payment",
		at: "2026-10-01T05:00:00Z",
		amount: 0,
		currency: "EUR",
		state: "attributed",
		customer: "cus_g",
		user: null,
		touches: "cus_g",
	}),
	row("P7", {
		payment: null,
		type: "renewal",
		at: "2026-10-02T12:00:00Z",
		amount: 4000,
		currency: "USD",
		settled: [3500, "GBP"],
		state: "before_install",
		customer: "cus_e",
		user: null,
		touches: null,
	}),
	row("P1", {
		...none,
		type: "payment",
		at: "2026-10-03T12:00:00Z",
		amount: 10000,
		currency: "EUR",
		state: "attributed",
		customer: "cus_a",
		user: "u_a",
		touches: "cus_a",
	}),
	row("P3", {
		payment: null,
		type: "payment",
		at: "2026-10-04T12:00:00Z",
		amount: 5000,
		currency: "USD",
		settled: [4600, "EUR"],
		state: "attributed",
		customer: "cus_b",
		user: null,
		touches: "cus_b",
	}),
	row("P4", {
		...none,
		type: "payment",
		at: "2026-10-06T12:00:00Z",
		amount: 3000,
		currency: "USD",
		state: "attributed",
		customer: "cus_c",
		user: null,
		touches: "cus_c",
	}),
	row("P5", {
		...none,
		type: "payment",
		at: "2026-10-09T12:00:00Z",
		amount: 2000,
		currency: "EUR",
		state: "no_web_session",
		customer: null,
		user: "u_d",
		touches: null,
	}),
	row("R1", {
		payment: "obj_P1",
		settled: null,
		type: "refund",
		at: "2026-10-10T12:00:00Z",
		amount: 2500,
		currency: "EUR",
		state: "attributed",
		customer: "cus_a",
		user: null,
		touches: "cus_a",
	}),
	row("R2", {
		payment: "obj_P1",
		settled: null,
		type: "refund",
		at: "2026-10-12T12:00:00Z",
		amount: 1500,
		currency: "EUR",
		state: "attributed",
		customer: "cus_a",
		user: null,
		touches: "cus_a",
	}),
	row("D1", {
		object: "dp_1",
		payment: "obj_P3",
		type: "dispute",
		at: "2026-10-14T12:00:00Z",
		amount: 5000,
		currency: "USD",
		settled: [4600, "EUR"],
		state: "attributed",
		customer: "cus_b",
		user: null,
		touches: "cus_b",
	}),
	row("P8", {
		...none,
		type: "payment",
		at: "2026-10-15T12:00:00Z",
		amount: 1500,
		currency: "EUR",
		state: "unattributed",
		customer: null,
		user: null,
		touches: null,
	}),
	row("P9", {
		...none,
		type: "payment",
		at: "2026-10-16T12:00:00Z",
		amount: 500,
		currency: "USD",
		state: null,
		customer: "cus_f",
		user: null,
		touches: null,
	}),
	row("D2", {
		object: "dp_2",
		payment: "obj_P4",
		settled: null,
		type: "dispute",
		at: "2026-10-18T12:00:00Z",
		amount: 3000,
		currency: "USD",
		state: "attributed",
		customer: "cus_c",
		user: null,
		touches: "cus_c",
	}),
	row("P2", {
		...none,
		type: "renewal",
		at: "2026-10-20T12:00:00Z",
		amount: 10000,
		currency: "EUR",
		state: "attributed",
		customer: "cus_a",
		user: null,
		touches: "cus_a",
	}),
	row("P6", {
		...none,
		type: "payment",
		at: "2026-10-21T12:00:00Z",
		amount: 1000,
		currency: "EUR",
		state: "no_web_session",
		customer: null,
		user: "u_d",
		touches: null,
	}),
	row("D1r", {
		object: "dp_1",
		payment: "obj_P3",
		type: "dispute_reversed",
		at: "2026-10-25T12:00:00Z",
		amount: 5000,
		currency: "USD",
		settled: [4600, "EUR"],
		state: "attributed",
		customer: "cus_b",
		user: null,
		touches: "cus_b",
	}),
	row("P11", {
		...none,
		type: "renewal",
		at: "2026-11-01T03:30:00Z",
		amount: 2000,
		currency: "EUR",
		state: "attributed",
		customer: "cus_g",
		user: null,
		touches: "cus_g",
	}),
	row("P12", {
		...none,
		type: "payment",
		at: "2026-11-01T04:00:00Z",
		amount: 9999,
		currency: "EUR",
		state: "attributed",
		customer: "cus_h",
		user: null,
		touches: "cus_h",
	}),
	row("P7a", {
		...none,
		type: "payment",
		at: "2026-09-02T12:00:00Z",
		amount: 4000,
		currency: "USD",
		state: "before_install",
		customer: "cus_e",
		user: null,
		touches: null,
	}),
	row("P14", {
		...none,
		type: "payment",
		at: "2026-11-01T05:30:00Z",
		amount: 300,
		currency: "EUR",
		state: "attributed",
		customer: "cus_j",
		user: null,
		touches: "cus_h",
	}),
	row("P15", {
		...none,
		type: "payment",
		at: "2026-11-01T06:30:00Z",
		amount: 200,
		currency: "USD",
		state: "attributed",
		customer: "cus_j",
		user: null,
		touches: "cus_h",
	}),
	row("T1", {
		...none,
		livemode: false,
		type: "payment",
		at: "2026-10-05T12:00:00Z",
		amount: 7000,
		currency: "EUR",
		state: "attributed",
		customer: "cus_a",
		user: "u_a",
		touches: "cus_a",
	}),
	row("T2", {
		livemode: false,
		payment: "obj_T1",
		settled: null,
		type: "refund",
		at: "2026-10-06T12:00:00Z",
		amount: 1000,
		currency: "EUR",
		state: "attributed",
		customer: "cus_a",
		user: null,
		touches: "cus_a",
	}),
	row("W0", {
		...none,
		site: "W",
		type: "payment",
		at: "2026-09-01T12:00:00Z",
		amount: 100000,
		currency: "EUR",
		state: "attributed",
		customer: "cus_a",
		user: "u_a",
		touches: "cus_h",
	}),
	row("W1", {
		...none,
		site: "W",
		type: "payment",
		at: "2026-10-05T12:00:00Z",
		amount: 50000,
		currency: "EUR",
		state: "attributed",
		customer: "cus_a",
		user: "u_a",
		touches: "cus_h",
	}),
];

/** The sessions of site R's visitors, for `eventsOf` in `query-fixture.ts`. */
const visit = (
	n: number,
	at: string,
	channel: "search" | "social" | "direct",
): Sess => ({
	n: 100 + n,
	site: "A",
	visitor: 100 + n,
	source: {
		channel,
		source:
			channel === "search" ? "Google" : channel === "social" ? "Reddit" : null,
		referrerHost:
			channel === "search"
				? "www.google.com"
				: channel === "social"
					? "www.reddit.com"
					: null,
		utmSource: null,
		utmMedium: null,
		utmCampaign: null,
		utmTerm: null,
		utmContent: null,
		landingPage: "/",
		rulesVersion: 1,
	},
	events: [{ at, type: "pageview", path: "/" }],
});

export const VISITS: Sess[] = [
	visit(1, "2026-10-05T14:00:00Z", "search"),
	visit(2, "2026-10-06T14:00:00Z", "search"),
	visit(3, "2026-10-07T14:00:00Z", "search"),
	visit(4, "2026-10-08T14:00:00Z", "search"),
	visit(5, "2026-10-09T14:00:00Z", "social"),
	visit(6, "2026-10-10T14:00:00Z", "social"),
	visit(7, "2026-10-11T14:00:00Z", "direct"),
	visit(8, "2026-10-12T14:00:00Z", "direct"),
	visit(9, "2026-10-13T14:00:00Z", "direct"),
	visit(10, "2026-10-14T14:00:00Z", "direct"),
	visit(11, "2026-10-01T03:00:00Z", "direct"),
	visit(12, "2026-11-01T06:45:00Z", "direct"),
];

/**
 * Writes the money of the fixture into a scratch database, with a customer
 * row for every customer id, as the write path would. The test names the
 * tables directly, because the snapshot and the state are the input here.
 */
export async function insertMoney(
	pool: pg.Pool,
	sites: { R: string; W: string },
): Promise<void> {
	const customers = new Map<string, MoneyRow>();
	for (const money of MONEY) {
		if (money.customer === null) continue;
		const key = `${money.site}|${money.livemode}|${money.customer}`;
		const seen = customers.get(key);
		if (seen === undefined || money.at < seen.at) customers.set(key, money);
	}
	for (const money of customers.values()) {
		await pool.query(
			`insert into customers (site_id, provider, livemode, customer_ref, first_seen_at)
			values ($1, 'billing', $2, $3, $4)`,
			[sites[money.site], money.livemode, money.customer, money.at],
		);
	}
	for (const money of MONEY) {
		const t = money.touches === null ? null : TOUCHES[money.touches];
		await pool.query(
			`insert into revenue_events (
				site_id, provider, provider_object_id, type, payment_object_id,
				occurred_at, received_at, amount_minor, currency,
				settled_amount_minor, settled_currency, livemode,
				customer_ref, user_id, attribution_state, attribution_basis,
				attributed_at,
				first_channel, first_source, first_campaign, first_landing_page,
				last_channel, last_source, last_campaign, last_landing_page
			) values (
				$1, 'billing', $2, $3, $4, $5, $5, $6, $7, $8, $9, $10, $11, $12,
				$13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23
			)`,
			[
				sites[money.site],
				money.object,
				money.type,
				money.payment,
				money.at,
				money.amount,
				money.currency,
				money.settled?.[0] ?? null,
				money.settled?.[1] ?? null,
				money.livemode,
				money.customer,
				money.user,
				money.state,
				money.state === "attributed" ? "user" : null,
				money.state === null ? null : money.at,
				t?.first.channel ?? null,
				t?.first.source ?? null,
				t?.first.campaign ?? null,
				t?.first.landing ?? null,
				t?.last.channel ?? null,
				t?.last.source ?? null,
				t?.last.campaign ?? null,
				t?.last.landing ?? null,
			],
		);
	}
}
