import { formatMoney } from "@/lib/currency";
import type { Money } from "@/lib/revenue";
import { shownCurrencies } from "@/lib/revenue-present";
import { cn } from "@/lib/utils";

/**
 * Net revenue in each currency that has money, one line each, the base
 * currency first, as the API orders them. Two currencies are never added,
 * because nothing is converted. Each line names its currency in
 * `data-currency`, so a flow can find it, and the lines are apart in the
 * text too, so a screen reader and a copy read them as two amounts.
 */
export function MoneyLines({
	currencies,
	base,
	className,
	otherClassName,
	pick = (money) => money.net_revenue,
}: {
	currencies: readonly Money[];
	base: string;
	className?: string;
	/** The look of a line in a currency that is not the base. */
	otherClassName?: string;
	/** The amount of a currency to show. Net revenue unless said. */
	pick?: (money: Money) => number;
}) {
	const lines = shownCurrencies(currencies, base);
	return (
		<span className="flex flex-col">
			{lines.map((money, i) => (
				<span
					key={money.currency}
					data-currency={money.currency}
					className={cn(
						"tabular-nums whitespace-nowrap",
						className,
						money.currency !== base && otherClassName,
					)}
				>
					{i > 0 ? " " : null}
					{formatMoney(pick(money), money.currency, money.minor_unit_digits)}
				</span>
			))}
		</span>
	);
}
