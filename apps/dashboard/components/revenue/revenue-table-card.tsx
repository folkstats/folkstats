import Link from "next/link";
import { DataCard } from "@/components/data-card";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import { VisitorText } from "@/components/visitor-text";
import { CHANNEL_LABELS } from "@/lib/channels";
import { formatNumber } from "@/lib/format";
import { hrefWith, PAGE_SIZE } from "@/lib/query-state";
import {
	type LoadedRevenue,
	REVENUE_FAILURE_WORDS,
	type RevenueBreakdown,
} from "@/lib/revenue";
import {
	REVENUE_TABS,
	type RevenueView,
	withRevenueOffset,
	withRevenueTab,
} from "@/lib/revenue-view";
import { MoneyLines } from "./money-lines";

const LINK =
	"rounded-md px-2.5 py-1 text-muted-foreground hover:text-foreground aria-[current=true]:bg-accent aria-[current=true]:text-foreground";

/** New customers goes below 640 pixels. The label, purchases and net revenue always stay. */
const DROP = "hidden sm:table-cell";
const PAD = "px-1.5 sm:px-2";
/** A heading of a number may wrap on a narrow screen, so the table never scrolls sideways. */
const WRAP =
	"h-auto py-2 whitespace-normal sm:h-10 sm:py-0 sm:whitespace-nowrap";

/**
 * The money that a visit explains, split by one label of the first or the
 * last touch (#65). Each row shows purchases, new customers and net
 * revenue in each currency. The API and CLI also report rates by row
 * (#286). The label is text a stranger
 * may have written, so it goes through VisitorText. A channel is a word of
 * the tool's own rules. The tabs and the pages are links to this same page.
 */
export function RevenueTableCard({
	pathname,
	params,
	view,
	breakdown,
}: {
	pathname: string;
	params: URLSearchParams;
	view: RevenueView;
	breakdown: LoadedRevenue<RevenueBreakdown>;
}) {
	const touch = view.touch === "first" ? "first" : "last";
	const title = `Revenue by ${view.tab.label.toLowerCase()} of the ${touch} touch`;
	const tabs = (
		<nav aria-label="Split by" className="flex flex-wrap gap-1 text-sm">
			{REVENUE_TABS.map((tab) => (
				<Link
					key={tab.value}
					href={hrefWith(pathname, withRevenueTab(params, tab.value))}
					aria-current={tab.value === view.tab.value ? "true" : undefined}
					className={LINK}
				>
					{tab.label}
				</Link>
			))}
		</nav>
	);
	// A failure keeps the tabs, so another label is one press away.
	if (!breakdown.ok)
		return (
			<div className="space-y-3">
				<DataCard
					name="revenue-table"
					title="Where the money came from"
					state={{
						kind: "error",
						message: REVENUE_FAILURE_WORDS[breakdown.failure],
					}}
				/>
				{tabs}
			</div>
		);
	const { rows, base_currency: base, has_more: hasMore } = breakdown.data;
	const offset = view.offset;
	const earlier = withRevenueOffset(params, offset - PAGE_SIZE);
	const later = withRevenueOffset(params, offset + PAGE_SIZE);
	return (
		<DataCard
			name="revenue-table"
			title="Where the money came from"
			state={{ kind: "ready" }}
		>
			<div className="space-y-3">
				{tabs}
				{rows.length === 0 ? (
					<p className="text-sm text-muted-foreground">
						{offset > 0
							? "There are no more rows."
							: "No money in this range was credited to a visit."}
					</p>
				) : (
					<Table aria-label={title}>
						<TableHeader>
							<TableRow className="hover:bg-transparent">
								<TableHead className={PAD}>{view.tab.label}</TableHead>
								<TableHead className={`${PAD} ${WRAP} text-right`}>
									Purchases
								</TableHead>
								<TableHead className={`${DROP} ${PAD} text-right`}>
									New customers
								</TableHead>
								<TableHead className={`${PAD} ${WRAP} text-right`}>
									Net revenue
								</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{rows.map((row, i) => (
								<TableRow
									// biome-ignore lint/suspicious/noArrayIndexKey: a row is its place on the page
									key={i}
									data-slot="revenue-row"
								>
									<TableCell
										data-slot="revenue-value"
										className={`${PAD} max-w-24 sm:max-w-72`}
									>
										<Label
											value={row.value}
											channel={view.tab.value === "channel"}
										/>
									</TableCell>
									<TableCell
										data-slot="revenue-purchases"
										className={`${PAD} text-right tabular-nums`}
									>
										{formatNumber(row.purchases)}
									</TableCell>
									<TableCell
										data-slot="revenue-new-customers"
										className={`${DROP} ${PAD} text-right tabular-nums`}
									>
										{formatNumber(row.new_customers)}
									</TableCell>
									<TableCell
										data-slot="revenue-net"
										className={`${PAD} text-right`}
									>
										<MoneyLines
											currencies={row.currencies}
											base={base}
											otherClassName="text-muted-foreground"
										/>
									</TableCell>
								</TableRow>
							))}
						</TableBody>
					</Table>
				)}
				{offset > 0 || hasMore ? (
					<nav
						aria-label="Revenue pages"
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

function Label({ value, channel }: { value: string | null; channel: boolean }) {
	if (value === null)
		return <span className="text-muted-foreground">None</span>;
	if (channel && Object.hasOwn(CHANNEL_LABELS, value))
		return <span>{CHANNEL_LABELS[value as keyof typeof CHANNEL_LABELS]}</span>;
	return (
		<span className="flex min-w-0">
			<VisitorText value={value} />
		</span>
	);
}
