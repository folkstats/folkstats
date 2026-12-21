import { DataCard } from "@/components/data-card";
import { formatNumber } from "@/lib/format";
import {
	type LoadedRevenue,
	REVENUE_FAILURE_WORDS,
	type RevenueBreakdown,
} from "@/lib/revenue";
import { UNEXPLAINED } from "@/lib/revenue-present";
import { MoneyLines } from "./money-lines";

/**
 * The money no visit explains, in its three kinds (#24), each with one plain
 * sentence in the card's help. The breakdown holds all three on every page,
 * each a sum over its own rows and never what is left of a total, so a kind
 * with no money shows a read zero. They do not move with the table's label or
 * its pages. A filter on a label can leave them at zero, because money that
 * no visit explains has no label, so the card says so when the view has one.
 */
export function UnexplainedCard({
	breakdown,
	filtered = false,
}: {
	breakdown: LoadedRevenue<RevenueBreakdown>;
	/** True when the view has a filter on a label of the touch. */
	filtered?: boolean;
}) {
	if (!breakdown.ok)
		return (
			<DataCard
				name="unexplained"
				title="Money that no visit explains"
				state={{
					kind: "error",
					message: REVENUE_FAILURE_WORDS[breakdown.failure],
				}}
			/>
		);
	const { unexplained, base_currency: base } = breakdown.data;
	return (
		<DataCard
			name="unexplained"
			title="Money that no visit explains"
			help={
				<span className="grid gap-2">
					{UNEXPLAINED.map((kind) => (
						<span
							key={kind.state}
							data-slot="unexplained-sentence"
							data-state={kind.state}
						>
							<strong>{kind.label}</strong> · {kind.sentence}
						</span>
					))}
				</span>
			}
			state={{ kind: "ready" }}
		>
			{filtered ? (
				<p
					data-testid="unexplained-filter-note"
					className="mb-3 text-sm text-muted-foreground"
				>
					This money has no channel, source, campaign or landing page, so a
					filter on any of them can leave it out.
				</p>
			) : null}
			<ul className="divide-y">
				{UNEXPLAINED.map((kind) => {
					const row = unexplained.find((u) => u.state === kind.state);
					return (
						<li
							key={kind.state}
							data-slot="unexplained-row"
							data-state={kind.state}
							className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between sm:gap-6"
						>
							<p className="text-sm font-medium">{kind.label}</p>
							{row === undefined ? (
								<p className="shrink-0 text-sm text-muted-foreground">
									Not in this answer.
								</p>
							) : (
								<div className="shrink-0 text-sm sm:text-right">
									<div data-slot="unexplained-net" className="font-medium">
										<MoneyLines
											currencies={row.currencies}
											base={base}
											otherClassName="font-normal text-muted-foreground"
										/>
									</div>
									<p className="text-xs text-muted-foreground">
										<span
											data-slot="unexplained-purchases"
											className="tabular-nums"
										>
											{formatNumber(row.purchases)}
										</span>{" "}
										{row.purchases === 1 ? "purchase" : "purchases"}
									</p>
								</div>
							)}
						</li>
					);
				})}
			</ul>
		</DataCard>
	);
}
