import type { ReactNode } from "react";
import { DataCard } from "@/components/data-card";
import { formatPerVisitor } from "@/lib/currency";
import { formatNumber } from "@/lib/format";
import {
	type LoadedRevenue,
	REVENUE_FAILURE_WORDS,
	type RevenueTotals as Totals,
} from "@/lib/revenue";
import { formatConversion, NET_REVENUE_HELP } from "@/lib/revenue-present";
import { cn } from "@/lib/utils";
import { MoneyLines } from "./money-lines";

const BIG = "text-3xl font-semibold tabular-nums sm:text-4xl";
const MONEY = "text-2xl font-semibold sm:text-3xl";
const OTHER = "text-base font-medium text-muted-foreground sm:text-lg";

/** A card that holds money spans two columns on a narrow screen, so an amount is never cut. */
const WIDE = "col-span-2 lg:col-span-1";
// Make room for the help button and align values when a heading wraps.
const COMPACT =
	"max-sm:[&_[data-slot=card-header]]:px-3 max-sm:[&_[data-slot=card-content]]:mt-auto max-sm:[&_[data-slot=card-content]]:px-3";

type Cell = {
	name: string;
	title: string;
	wide?: boolean;
	value: (totals: Totals) => ReactNode;
	help?: string;
};

/**
 * The totals of the range (#65). Net revenue in each currency, purchases, new
 * customers, visitors, the conversion rate and revenue per visitor in each
 * currency. A rate with no visitors is a dash and never a zero. A failure is
 * an error in every card, with the sentence of the failure.
 */
const CELLS: readonly Cell[] = [
	{
		name: "net-revenue",
		title: "Net revenue",
		wide: true,
		value: (t) => (
			<MoneyLines
				currencies={t.currencies}
				base={t.base_currency}
				className={MONEY}
				otherClassName={OTHER}
			/>
		),
		help: NET_REVENUE_HELP,
	},
	{
		name: "purchases",
		title: "Purchases",
		value: (t) => formatNumber(t.purchases),
	},
	{
		name: "new-customers",
		title: "New customers",
		value: (t) => formatNumber(t.new_customers),
	},
	{
		name: "visitors",
		title: "Visitors",
		value: (t) => formatNumber(t.visitors),
		help: "One person can have several visitor IDs, and people can share an ID.",
	},
	{
		name: "conversion",
		title: "New customer conversion rate",
		value: (t) =>
			t.conversion_rate === null ? (
				"–"
			) : (
				<Bound text={formatConversion(t.conversion_rate)} />
			),
		help: "New customers divided by visitors. This can exceed 100% when purchases come from earlier visits.",
	},
	{
		name: "revenue-per-visitor",
		title: "Revenue per visitor",
		wide: true,
		value: (t) => (
			<span className="flex flex-col">
				{t.currencies.map((money, i) => (
					<span
						key={money.currency}
						data-currency={money.currency}
						className={cn(
							"tabular-nums whitespace-nowrap",
							MONEY,
							money.currency !== t.base_currency && OTHER,
						)}
					>
						{i > 0 ? " " : null}
						{money.revenue_per_visitor === null ? (
							"–"
						) : (
							<Bound
								text={formatPerVisitor(
									money.revenue_per_visitor,
									money.currency,
									money.minor_unit_digits,
								)}
							/>
						)}
					</span>
				))}
			</span>
		),
		help: "Net revenue over visitors, in each currency.",
	},
];

/** The words a bound starts with, longest first. */
const BOUNDS = ["a loss of less than", "less than"] as const;

/**
 * A figure that may start with "less than" or "a loss of less than". The
 * words go on a small line of their own above the number, so a large figure
 * keeps its size and never wraps word by word in a narrow card. The text
 * reads the same.
 */
function Bound({ text }: { text: string }) {
	const words = BOUNDS.find((bound) => text.startsWith(`${bound} `));
	if (words === undefined) return text;
	return (
		<>
			<span className="block text-sm font-normal text-muted-foreground">
				{words}
			</span>{" "}
			{text.slice(words.length + 1)}
		</>
	);
}

export function RevenueTotals({ totals }: { totals: LoadedRevenue<Totals> }) {
	return (
		<div className="grid grid-cols-2 gap-4 lg:grid-cols-3">
			{CELLS.map((cell) => (
				<DataCard
					key={cell.name}
					name={`total-${cell.name}`}
					title={cell.title}
					help={totals.ok ? cell.help : undefined}
					className={cell.wide ? WIDE : COMPACT}
					state={
						totals.ok
							? { kind: "ready" }
							: {
									kind: "error",
									message: REVENUE_FAILURE_WORDS[totals.failure],
								}
					}
				>
					{totals.ok ? (
						<div data-testid={`total-${cell.name}`} className={BIG}>
							{cell.value(totals.data)}
						</div>
					) : null}
				</DataCard>
			))}
		</div>
	);
}
