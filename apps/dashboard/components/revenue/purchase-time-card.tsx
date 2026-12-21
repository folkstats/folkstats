import { DataCard } from "@/components/data-card";
import { formatDuration, formatNumber } from "@/lib/format";
import {
	type LoadedRevenue,
	type PurchaseTime,
	REVENUE_FAILURE_WORDS,
} from "@/lib/revenue";

const title = "Time to first purchase";
const help =
	"Dates select each account’s first positive live payment across stored history. We measure from its earliest retained linked person visit, even before these dates. Missing visits can shorten the median. Test payments, renewals and payments without an account are excluded. Changing the credited touch has no effect.";

function duration(seconds: number) {
	if (seconds < 1) return "Under 1 second";
	if (seconds < 3600) return formatDuration(seconds);
	const hours = Math.floor(seconds / 3600);
	if (hours < 24) {
		const minutes = Math.floor((seconds % 3600) / 60);
		return minutes ? `${hours} hr ${minutes} min` : `${hours} hr`;
	}
	const days = Math.floor(hours / 24);
	return `${days} ${days === 1 ? "day" : "days"}${hours % 24 ? ` ${hours % 24} hr` : ""}`;
}

export function PurchaseTimeCard({
	report,
}: {
	report: LoadedRevenue<PurchaseTime>;
}) {
	if (!report.ok)
		return (
			<DataCard
				name="purchase-time"
				title={title}
				state={{
					kind: "error",
					message: REVENUE_FAILURE_WORDS[report.failure],
				}}
			/>
		);
	const {
		buyers,
		eligible,
		median_seconds,
		buckets,
		without_session,
		unlinked_payments,
	} = report.data;
	const coverage = `${formatNumber(eligible)} of ${formatNumber(buyers)} ${buyers === 1 ? "buyer" : "buyers"} measured · ${formatNumber(without_session)} without an earlier linked visit · ${formatNumber(unlinked_payments)} ${unlinked_payments === 1 ? "payment" : "payments"} without an account`;
	if (median_seconds === null) {
		const reason = buyers
			? "No earlier visit could be linked to these buyers."
			: "No identified first buyers in this period.";
		return (
			<DataCard
				name="purchase-time"
				title={title}
				help={help}
				state={{
					kind: "empty",
					message: `${reason} Try a wider date range. ${coverage}`,
				}}
			/>
		);
	}
	const times = [
		["Under 1 hour", buckets.under_hour],
		["1 to under 24 hours", buckets.hour_to_day],
		["1 to under 7 days", buckets.day_to_week],
		["7 days or more", buckets.week_or_more],
	] as const;
	return (
		<DataCard
			name="purchase-time"
			title={title}
			help={help}
			state={{ kind: "ready" }}
		>
			<div className="flex flex-col gap-4 xl:flex-row xl:items-center xl:gap-10">
				<div className="shrink-0">
					<p className="text-xs text-muted-foreground">Observed median</p>
					<p className="text-2xl font-medium tabular-nums">
						{duration(median_seconds)}
					</p>
				</div>
				<dl
					aria-label="Buyers by time to first purchase"
					className="grid grow grid-cols-2 gap-3 sm:grid-cols-4"
				>
					{times.map(([label, count]) => (
						<div key={label}>
							<dt className="text-xs text-muted-foreground">{label}</dt>
							<dd className="font-medium tabular-nums">
								{formatNumber(count)}
							</dd>
						</div>
					))}
				</dl>
			</div>
			<p className="mt-4 text-sm text-muted-foreground">{coverage}</p>
		</DataCard>
	);
}
