import { Help } from "@/components/help";
import { formatNumber, formatUtc } from "@/lib/format";
import { ageWords } from "@/lib/freshness";
import type { Revenue, RevenueStates } from "@/lib/revenue";

const REASONS: Record<RevenueStates["held"][number]["reason"], string> = {
	no_payment: "Payment missing",
	no_figures: "Payment total with tax missing or zero",
	several_payments: "Payment matches several invoices",
	currency_differs: "Currency differs from payment",
};

export function HeldMoney({
	held,
	asOf,
}: {
	held: Revenue["held"];
	asOf?: string;
}) {
	if (held === null)
		return (
			<p role="status" className="text-sm">
				Could not check for refunds or disputes on hold.
			</p>
		);
	if (!held.length) return null;
	const count = held.reduce((sum, group) => sum + group.rows, 0);
	// A missing timestamp in any group makes the oldest receipt uncertain.
	const oldest = Math.min(
		...held.map((group) => Date.parse(group.oldest_received_at)),
	);
	const iso = Number.isFinite(oldest) ? new Date(oldest).toISOString() : null;
	const age = iso && asOf ? ageWords(iso, asOf) : null;
	const received = age ?? (iso ? formatUtc(iso) : null);
	return (
		<div
			role="status"
			data-testid="held-money"
			className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm"
		>
			<span className="font-medium">
				Refunds and disputes · {formatNumber(count)} on hold sitewide
			</span>
			<span className="text-muted-foreground">
				{received
					? `Oldest received ${received}`
					: "Oldest receipt time unknown"}
			</span>
			<Help label="refunds and disputes on hold">
				<span className="grid gap-1">
					<span>
						Counts include reversals across this site in the selected money
						mode. Dates and filters do not apply. Held rows stay out of totals.
					</span>
					{held.map(({ reason, rows }) => (
						<span key={reason}>
							{REASONS[reason]} ({formatNumber(rows)})
						</span>
					))}
				</span>
			</Help>
		</div>
	);
}
