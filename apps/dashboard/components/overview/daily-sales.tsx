"use client";

import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { DataCard } from "@/components/data-card";
import type { loadDailySales } from "@/lib/daily-sales";
import { formatNumber } from "@/lib/format";

type DailySalesReport = NonNullable<Awaited<ReturnType<typeof loadDailySales>>>;
type DailyCurrency = DailySalesReport["currencies"][number];

// Split the minor units before formatting. Even an exact integer can lose
// its final digit if divided and rounded through a fractional Number.
function amount(n: number | null, digits: number) {
	if (n === null) return "Unavailable";
	const raw = String(Math.abs(n)).padStart(digits + 1, "0");
	const split = raw.length - digits;
	return (
		(n < 0 ? "-" : "") +
		formatNumber(Number(raw.slice(0, split))) +
		(digits ? `.${raw.slice(split)}` : "")
	);
}
function Currency({
	report,
	c,
}: {
	report: DailySalesReport;
	c: DailyCurrency;
}) {
	const [open, setOpen] = useState(false);
	const money = (n: number | null) => amount(n, c.minor_unit_digits);
	return (
		<details
			onToggle={(event) => setOpen(event.currentTarget.open)}
			className="group py-3 text-sm tabular-nums"
		>
			<summary className="flex cursor-pointer list-none items-start gap-2 rounded-sm focus-visible:outline-2 [&::-webkit-details-marker]:hidden">
				<ChevronRight
					aria-hidden="true"
					className="mt-1 size-4 shrink-0 text-muted-foreground group-open:rotate-90"
				/>
				<span className="grid min-w-0 flex-1 gap-2 sm:grid-cols-3">
					<span className="flex flex-col">
						<span className="font-medium">{c.currency} net</span>
						<span className="text-xs text-muted-foreground">
							{c.reported_days} of {report.days}{" "}
							{report.days === 1 ? "day" : "days"} reported
						</span>
					</span>
					<span className="flex flex-col gap-1 text-xs text-muted-foreground wrap-anywhere">
						<span>
							{c.sales === null ? "Unavailable" : formatNumber(c.sales)}{" "}
							{c.sales === 1 ? "sale" : "sales"} · {money(c.gross_minor)} gross
						</span>
						<span>
							{c.refunds === null ? "Unavailable" : formatNumber(c.refunds)}{" "}
							{c.refunds === 1 ? "refund" : "refunds"} ·{" "}
							{money(c.refunded_minor)} refunded
						</span>
					</span>
					<strong className="text-lg font-medium wrap-anywhere sm:text-right">
						{money(c.net_minor)}
					</strong>
				</span>
			</summary>
			{c.other_zone_days.length ? (
				<p className="mt-2 text-xs">
					Different time zone on {c.other_zone_days.length}{" "}
					{c.other_zone_days.length === 1 ? "day" : "days"}. Excluded until
					corrected.
				</p>
			) : null}
			{open ? (
				<div className="mt-4 max-h-80 overflow-auto rounded-md border">
					<table className="w-full text-right text-xs whitespace-nowrap">
						<caption className="sr-only">Daily sales in {c.currency}</caption>
						<thead className="sticky top-0 bg-muted">
							<tr>
								{["Day", "Net", "Sales", "Gross", "Refunds", "Refunded"].map(
									(label) => (
										<th
											key={label}
											scope="col"
											className="px-3 py-2 font-medium first:text-left"
										>
											{label}
										</th>
									),
								)}
							</tr>
						</thead>
						<tbody>
							{c.rows.map(({ day, row, gap }) => (
								<tr key={day} className="border-t [&>*]:px-3 [&>*]:py-2">
									<th scope="row" className="text-left font-normal">
										{day}
									</th>
									{row ? (
										<>
											<td>{money(row.net_minor)}</td>
											<td>{formatNumber(row.sales)}</td>
											<td>{money(row.gross_minor)}</td>
											<td>{formatNumber(row.refunds)}</td>
											<td>{money(row.refunded_minor)}</td>
										</>
									) : (
										<td colSpan={5} className="text-left text-muted-foreground">
											{gap}
										</td>
									)}
								</tr>
							))}
						</tbody>
					</table>
				</div>
			) : null}
		</details>
	);
}
export function DailySalesCard({
	report,
}: {
	report: DailySalesReport | null;
}) {
	return (
		<section data-testid="daily-sales" className="min-w-0">
			<DataCard
				name="daily-sales"
				title="Daily sales"
				help="Net is gross less refunds for reported days only. Traffic filters and imported visits have no effect on sales."
				description={
					report
						? `Supplied by the site · ${report.from} to ${report.to} · ${report.time_zone} · Unfiltered`
						: "Supplied by the site"
				}
				state={
					!report
						? { kind: "error", message: "Daily sales could not be read." }
						: !report.currencies.length
							? {
									kind: "empty",
									message:
										report.open_days === report.days
											? "This period is still open."
											: "No days reported. Missing days have no sales total.",
								}
							: { kind: "ready" }
				}
			>
				{report ? (
					<div className="divide-y">
						{report.currencies.map((c) => (
							<Currency key={c.currency} c={c} report={report} />
						))}
					</div>
				) : null}
			</DataCard>
		</section>
	);
}
