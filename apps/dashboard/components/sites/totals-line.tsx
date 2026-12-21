import { ChangeIndicator } from "@/components/change-indicator";
import { Help } from "@/components/help";
import { describeChange, formatNumber } from "@/lib/format";

/**
 * The line over the rows. It adds only what can honestly be added, page views,
 * for the same window as the rows and against the 24 hours before, over the
 * sites in view. Visitors are never added, because a visitor id is made for one
 * site and one day, so one person on two sites would be counted twice, and
 * nothing follows a person from one site to another. The sentence says so, and
 * this component has no prop and no field for a visitor total.
 */
export function TotalsLine({
	pageviews,
	previousPageviews,
	sites,
}: {
	pageviews: number;
	previousPageviews: number;
	sites: number;
}) {
	const change = describeChange("count", pageviews, previousPageviews);
	return (
		<section
			data-testid="totals"
			aria-label="Totals"
			className="space-y-1 rounded-xl border p-4"
		>
			<p className="text-sm text-muted-foreground">
				Page views · Last 24 hours ·{" "}
				{sites === 1 ? "1 site" : `${formatNumber(sites)} sites`}{" "}
				<Help label="page view totals">
					The change is relative to the previous 24 hours. Visitors are not
					added up across sites, because one person on two sites would be
					counted twice.
				</Help>
			</p>
			<p className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
				<span
					data-testid="pageviews"
					className="text-3xl font-semibold tabular-nums sm:text-4xl"
				>
					{formatNumber(pageviews)}
				</span>
				<span
					data-testid="pageviews-change"
					className="text-xs text-muted-foreground"
				>
					<ChangeIndicator change={change} />
				</span>
			</p>
		</section>
	);
}
