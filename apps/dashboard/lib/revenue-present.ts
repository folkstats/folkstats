import type { Money, RevenueSeries } from "@/lib/revenue";

/**
 * What the Revenue page (#70) prints, worked out from what the API answered
 * and nothing else. Money comes as whole minor units of one currency, and it
 * is shown in that currency with its code by `formatMoney` in
 * `lib/currency.ts`. Two currencies are never added together, because nothing
 * is converted. Nothing here reads the clock.
 */

export const NET_REVENUE_HELP =
	"Payments and renewals, less refunds and disputes, plus reversals.";

/**
 * A conversion rate as a percent with one decimal, `2.3%`. Small rates are
 * the normal case, so a whole percent would call most of them 0%. It can be
 * above 100%, as the API says, and a rate above zero is never printed as zero.
 */
export function formatConversion(rate: number): string {
	// A rate above zero that would print as 0.0% says so instead.
	if (rate > 0 && Math.round(rate * 1000) === 0) return "less than 0.1%";
	return new Intl.NumberFormat("en-US", {
		style: "percent",
		minimumFractionDigits: 1,
		maximumFractionDigits: 1,
	}).format(rate);
}

/**
 * The currencies of a row that are worth a line. The base currency always, so
 * a row is never blank, and every other currency with money in it. The API
 * puts the base first.
 */
export function shownCurrencies(
	currencies: readonly Money[],
	base: string,
): Money[] {
	return currencies.filter(
		(c) =>
			c.currency === base ||
			c.net_revenue !== 0 ||
			c.gross_revenue !== 0 ||
			c.refunds !== 0 ||
			c.refunds_reversed !== 0 ||
			c.disputes !== 0 ||
			c.disputes_won !== 0,
	);
}

/** The three kinds of money no visit explains, in the API's order, with what each means. */
export const UNEXPLAINED = [
	{
		state: "before_install",
		label: "Before install",
		sentence:
			"The customer first paid before this site started sending events, so there was no visit to credit.",
	},
	{
		state: "no_web_session",
		label: "No web session",
		sentence:
			"The account is known but had no visit before it paid, as with a sign-up through an API.",
	},
	{
		state: "unattributed",
		label: "Unattributed",
		sentence:
			"No visit with a known source could be credited with it. The payment named no account and no checkout session, or the visits it named came with no source.",
	},
] as const;

/** An hour label is `YYYY-MM-DDTHH:MM`. It is shortened for an axis and never converted. */
function axisLabel(label: string): string {
	return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(label)
		? `${label.slice(5, 10)} ${label.slice(11)}`
		: label;
}

/**
 * The rows of the chart, net revenue of the base currency in each bucket in
 * whole minor units, which the chart draws as they are and prints with the
 * money formatter, and the other currencies of the range, which the chart
 * leaves out and the page names.
 */
export function revenueChart(series: RevenueSeries): {
	rows: { x: string; net: number }[];
	xLabel: string;
	currency: string;
	digits: number | undefined;
	others: string[];
} {
	const base = series.base_currency;
	const rows = series.points.map((point) => ({
		x: axisLabel(point.label),
		net: point.currencies.find((c) => c.currency === base)?.net_revenue ?? 0,
	}));
	const others = [
		...new Set(
			series.points.flatMap((point) =>
				point.currencies
					.filter((c) => c.currency !== base)
					.map((c) => c.currency),
			),
		),
	];
	return {
		rows,
		xLabel: series.interval === "hour" ? "Hour" : "Day",
		currency: base,
		digits: series.points[0]?.currencies.find(
			(entry) => entry.currency === base,
		)?.minor_unit_digits,
		others,
	};
}

/** What a site with no revenue row of the mode at all says, in place of every number of money. */
export function noMoneyWords(mode: "live" | "test"): string {
	return mode === "test"
		? "No test money has been reported for this site."
		: "No payment has been reported for this site yet. Money arrives from the site's backend through the API, the Node SDK or the command line.";
}
