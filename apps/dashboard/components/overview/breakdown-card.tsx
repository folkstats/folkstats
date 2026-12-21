import Link from "next/link";
import { DataCard } from "@/components/data-card";
import { INLINE_MAX, VisitorText } from "@/components/visitor-text";
import { formatMoney } from "@/lib/currency";
import { formatNumber } from "@/lib/format";
import { explain } from "@/lib/history";
import { FAILURE_WORDS, type Overview } from "@/lib/overview";
import {
	type CardName,
	type FilterDimension,
	hrefWith,
	PAGE_SIZE,
	withFilter,
	withOffset,
	withTab,
} from "@/lib/query-state";
import { formatConversion } from "@/lib/revenue-present";
import { cn } from "@/lib/utils";

type Tab = { value: string; label: string; dimension: FilterDimension };

/**
 * A card of rows, counted in visitors. The tabs, the rows and the paging are
 * links to this same page with a changed query, so the view is in the address
 * and no script is needed. Every value in a row is text a stranger may have
 * written, so it goes through VisitorText and is never an address. A row is a
 * link that adds a filter, drawn as one link laid over the whole row, named by
 * the row's own text with `aria-labelledby`, so no text is repeated or put in
 * an attribute. The row's own text stays above the link only when it is long,
 * because then it is a button that opens the whole value.
 */
export function BreakdownCard({
	privacy,
	card,
	title,
	tabs,
	active,
	offset,
	pathname,
	params,
	answer,
	empty,
}: {
	privacy: boolean;
	card: CardName;
	title: string;
	tabs: readonly Tab[];
	active: Tab;
	offset: number;
	pathname: string;
	params: URLSearchParams;
	answer: Overview["sources"];
	empty: boolean;
}) {
	const state =
		empty || answer === "skipped"
			? ({ kind: "empty", message: "No data in this range." } as const)
			: answer.ok
				? ({ kind: "ready" } as const)
				: ({ kind: "error", message: FAILURE_WORDS[answer.failure] } as const);
	const data = answer !== "skipped" && answer.ok ? answer.data : null;
	const history = data?.history;
	const metric =
		history && data?.metrics.includes("pageviews") ? "pageviews" : "visitors";
	const problem = explain(history, metric);
	const rows =
		answer !== "skipped" && answer.ok
			? answer.data.rows.filter((row) =>
					history
						? row.metrics[metric] != null
						: (row.metrics[metric] ?? 0) > 0,
				)
			: [];
	const conversions = rows.some((row) => row.conversions || row.revenue);
	const columns = privacy
		? "grid grid-cols-[minmax(0,1fr)_minmax(3.25rem,0.55fr)_4.75rem] items-center gap-1 px-2 py-1 text-right tabular-nums"
		: "grid grid-cols-[minmax(0,1fr)_minmax(3.25rem,0.55fr)_4.75rem_minmax(0,1fr)] items-center gap-1 px-2 py-1 text-right tabular-nums";
	const hasMore = answer !== "skipped" && answer.ok && answer.data.has_more;
	const earlier = withOffset(params, card, offset - PAGE_SIZE);
	const later = withOffset(params, card, offset + PAGE_SIZE);
	const max = Math.max(0, ...rows.map((row) => row.metrics[metric] ?? 0));
	return (
		<DataCard
			name={card}
			title={title}
			state={state}
			help={
				conversions ? (
					<>
						Conversion is the share of visitors with any marked goal in the same
						session. Pages and events can occur in any order.
						{!privacy && rows[0]?.conversions?.revenue === null
							? " Net needs a live connection and attribution data for this view and its filters. Top and exit pages have no revenue attribution."
							: null}
					</>
				) : null
			}
		>
			<div className="space-y-3">
				<nav
					aria-label={`${title} by`}
					className="flex flex-wrap gap-1 text-sm"
				>
					{tabs.map((tab) => (
						<Link
							key={tab.value}
							href={hrefWith(pathname, withTab(params, card, tab.value))}
							aria-current={tab.value === active.value ? "true" : undefined}
							className="rounded-md px-2.5 py-1 text-muted-foreground hover:text-foreground aria-[current=true]:bg-accent aria-[current=true]:text-foreground"
						>
							{tab.label}
						</Link>
					))}
				</nav>
				{conversions ? (
					<div className={cn(columns, "text-xs text-muted-foreground")}>
						<span className="text-left">{active.label}</span>
						<span>Visitors</span>
						<span>Conversion</span>
						{privacy ? null : <span>Net</span>}
					</div>
				) : null}
				{history ? (
					<p className="text-xs text-muted-foreground">
						{metric === "pageviews" ? "Page views" : "Visitors"}
					</p>
				) : null}
				{problem ? (
					<p className="text-sm text-muted-foreground">{problem}</p>
				) : rows.length === 0 ? (
					<p className="text-sm text-muted-foreground">
						Nothing in this tab for this range.
					</p>
				) : (
					<ul className="space-y-1">
						{rows.map((row, i) => {
							const count = row.metrics[metric] ?? 0;
							const share = max === 0 ? 0 : Math.round((count / max) * 100);
							const id = `${card}-row-${offset + i}`;
							const value = row.value;
							const next =
								value === null
									? params
									: withFilter(params, {
											dimension: active.dimension,
											operator: "eq",
											value,
										});
							const linked = next.toString() !== params.toString();
							const long = value !== null && value.length > INLINE_MAX;
							return (
								<li
									key={id}
									data-slot="breakdown-row"
									className={cn(
										"relative text-sm",
										conversions
											? columns
											: "flex items-center justify-between gap-4",
									)}
								>
									<svg
										aria-hidden="true"
										className="absolute inset-0 size-full fill-foreground/15"
									>
										<rect width={`${share}%`} height="100%" rx="6" />
									</svg>
									{linked ? (
										<Link
											href={hrefWith(pathname, next)}
											aria-labelledby={id}
											className="absolute inset-0 rounded-md hover:bg-accent/40"
										/>
									) : null}
									<span
										id={id}
										className={cn(
											"relative min-w-0",
											conversions
												? "text-left [overflow-wrap:anywhere]"
												: "px-2 py-1",
											!long && "pointer-events-none",
										)}
									>
										{value === null ? (
											<span className="text-muted-foreground">None</span>
										) : (
											<VisitorText
												value={value}
												className={long ? undefined : "pointer-events-none"}
											/>
										)}
									</span>
									<span
										className={cn(
											"pointer-events-none relative tabular-nums",
											conversions && "[overflow-wrap:anywhere]",
											!conversions && "px-2",
										)}
									>
										{formatNumber(count)}
									</span>
									{row.conversions || row.revenue ? (
										<>
											<span className="pointer-events-none relative">
												{row.conversions?.rate == null
													? "–"
													: formatConversion(row.conversions.rate)}
											</span>
											{privacy ? null : (
												<span className="pointer-events-none relative min-w-0 text-xs [overflow-wrap:anywhere]">
													{(row.conversions?.revenue ?? row.revenue)?.map(
														({ currency, net_minor, minor_unit_digits }) => (
															<span className="block" key={currency}>
																{net_minor === null
																	? `${currency} unavailable`
																	: formatMoney(
																			net_minor,
																			currency,
																			minor_unit_digits,
																		)}
															</span>
														),
													) ?? "Unavailable"}
												</span>
											)}
										</>
									) : null}
								</li>
							);
						})}
					</ul>
				)}
				{offset > 0 || hasMore ? (
					<nav
						aria-label={`${title} pages`}
						className="flex items-center justify-between text-sm"
					>
						{offset > 0 ? (
							<Link
								href={hrefWith(pathname, earlier)}
								className="text-muted-foreground hover:text-foreground"
							>
								Previous
							</Link>
						) : (
							<span />
						)}
						{hasMore ? (
							<Link
								href={hrefWith(pathname, later)}
								className="text-muted-foreground hover:text-foreground"
							>
								More
							</Link>
						) : null}
					</nav>
				) : null}
			</div>
		</DataCard>
	);
}
