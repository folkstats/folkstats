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
import { paymentIssueLabel } from "@/lib/api/server";
import { CHANNEL_LABELS } from "@/lib/channels";
import { formatMoney } from "@/lib/currency";
import { formatInZone } from "@/lib/format";
import { hrefWith } from "@/lib/query-state";
import {
	type LoadedRevenue,
	REVENUE_FAILURE_WORDS,
	type RevenueRow,
	type RevenueRows,
} from "@/lib/revenue";
import { UNEXPLAINED } from "@/lib/revenue-present";
import type { RevenueView } from "@/lib/revenue-view";
import { timelineHref } from "@/lib/timeline-view";
import { withAfter, withoutAfter } from "@/lib/visitors-view";

/** The type of a row in words. */
export const MONEY_TYPES: Record<RevenueRow["type"], string> = {
	payment: "Payment",
	renewal: "Renewal",
	refund: "Refund",
	refund_reversed: "Refund reversed",
	dispute: "Dispute",
	dispute_reversed: "Dispute reversed",
};

/** The types that take money back, shown below zero. */
const TAKES_BACK: ReadonlySet<RevenueRow["type"]> = new Set([
	"refund",
	"dispute",
]);

/** A row's amount as the page shows it, below zero when it takes money back. */
export function signedAmount(row: Pick<RevenueRow, "type" | "amount_minor">) {
	return TAKES_BACK.has(row.type) ? -row.amount_minor : row.amount_minor;
}

/** The hex characters of a visitor id that the list shows, as the Visitors table. */
const SHORT_ID = 8;

/**
 * Where each column goes on a narrow screen (docs/design.md). What it was
 * credited to goes below 768 pixels and the type below 640, where it is a
 * small line under the amount. When, who and the amount always stay.
 */
const DROP = {
	credit: "hidden md:table-cell",
	type: "hidden sm:table-cell",
} as const;
const PAD = "px-1.5 sm:px-2";
/** Text in a row sits above the row's link and lets a press through to it. */
const ABOVE_LINK =
	"pointer-events-none relative [&_button]:pointer-events-auto";
const LINK = "text-muted-foreground hover:text-foreground";

/**
 * The list of recent money (#310), one row for each revenue row of the range
 * and the mode, newest first, from `POST /v1/sites/{id}/query/revenue/rows`.
 * The amount is printed by `formatMoney` in its own currency, below zero for
 * a refund and a dispute. A source and a user id are text a stranger may have
 * written, so they go through VisitorText and never into an attribute. A row
 * whose money belongs to a user or a visitor id is one link laid over the row
 * to that actor's timeline (#80), made by `timelineHref` as on the Visitors
 * page with the mode, which shows that money since #210, and a row with
 * none, such as most renewals, money no visit explains or a shared visitor
 * id's, has no link. The card's help explains why.
 * The amounts are as charged, and a line says so when a row counts in the
 * totals by its settled amount. The pages are links with the API's cursor in
 * `after`.
 */
export function RecentMoneyCard({
	slug,
	pathname,
	params,
	view,
	rows: loaded,
}: {
	slug: string;
	pathname: string;
	params: URLSearchParams;
	view: RevenueView;
	rows: LoadedRevenue<RevenueRows>;
}) {
	const first = withoutAfter(params);
	const back =
		view.after !== null ? (
			<Link href={hrefWith(pathname, first)} className={LINK}>
				Back to the first page
			</Link>
		) : null;
	if (!loaded.ok)
		return (
			<div className="space-y-3">
				<DataCard
					name="revenue-rows"
					title="Recent money"
					state={{
						kind: "error",
						message: REVENUE_FAILURE_WORDS[loaded.failure],
					}}
				/>
				{back === null ? null : <p className="text-sm">{back}</p>}
			</div>
		);
	const { rows, next_cursor: next, range } = loaded.data;
	if (rows.length === 0 && view.after === null)
		return (
			<DataCard
				name="revenue-rows"
				title="Recent money"
				state={{
					kind: "empty",
					message:
						view.filters.length === 0
							? "No money moved in this range."
							: "No money in this range matches these filters.",
				}}
			/>
		);
	const anyLink = rows.some((row) => row.actor !== null);
	const anyUnlinked = rows.some((row) => row.actor === null);
	const anySettled = rows.some((row) => row.settled_in_base_currency);
	return (
		<DataCard
			name="revenue-rows"
			title="Recent money"
			help={
				rows.length ? (
					<span className="grid gap-2">
						{rows.some((row) => row.amount_estimated) ? (
							<span>
								An estimated amount uses the original payment to calculate the
								share before tax. Rounding can change if an earlier refund
								arrives later.
							</span>
						) : null}
						{anyLink ? (
							<span data-testid="rows-link-note">
								A row with a user or a visitor under Who opens that timeline.
							</span>
						) : null}
						{anyUnlinked ? (
							<span data-testid="rows-no-timeline-note">
								No timeline means the money names no user id and no checkout
								session of one visitor, nor does the payment it refunds or
								disputes. This is common for renewals.
							</span>
						) : null}
					</span>
				) : null
			}
			state={{ kind: "ready" }}
		>
			<div className="space-y-3">
				{rows.length === 0 ? (
					<p className="text-sm text-muted-foreground">
						There is no more money in this list.
					</p>
				) : (
					<Table aria-label="Recent money">
						<TableHeader>
							<TableRow className="hover:bg-transparent">
								<TableHead className={PAD}>When</TableHead>
								<TableHead className={DROP.type}>Type</TableHead>
								<TableHead className={DROP.credit}>Credited to</TableHead>
								<TableHead className={PAD}>Who</TableHead>
								<TableHead className={`${PAD} text-right`}>Amount</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{rows.map((row, index) => (
								<MoneyRow
									key={row.id}
									row={row}
									index={index}
									slug={slug}
									params={params}
									timeZone={range.time_zone}
								/>
							))}
						</TableBody>
					</Table>
				)}
				{anySettled ? (
					<p
						className="text-xs text-muted-foreground"
						data-testid="rows-settled-note"
					>
						Amounts are as charged. Totals use settled amounts in the site's
						base currency when available.
					</p>
				) : null}
				{back !== null || next !== null ? (
					<nav
						aria-label="Recent money pages"
						className="flex items-center justify-between text-sm"
					>
						{back ?? <span />}
						{next !== null ? (
							<Link
								href={hrefWith(pathname, withAfter(params, next))}
								className={LINK}
							>
								Next
							</Link>
						) : null}
					</nav>
				) : null}
			</div>
		</DataCard>
	);
}

function MoneyRow({
	row,
	index,
	slug,
	params,
	timeZone,
}: {
	row: RevenueRow;
	index: number;
	slug: string;
	params: URLSearchParams;
	timeZone: string;
}) {
	const who = `money-who-${index}`;
	const actor =
		row.actor === null ? null : { type: row.actor.type, actor: row.actor.id };
	return (
		<TableRow
			data-slot="money-row"
			data-revenue-id={row.id}
			className="relative"
		>
			<TableCell className={PAD}>
				<When iso={row.occurred_at} timeZone={timeZone} />
				{row.payment_issues?.length ? (
					<span
						data-slot="payment-issues"
						className="block max-w-48 whitespace-normal text-xs font-medium text-destructive"
					>
						{row.payment_issues.map(paymentIssueLabel).join(". ")}
					</span>
				) : null}
			</TableCell>
			<TableCell data-slot="money-type" className={DROP.type}>
				{MONEY_TYPES[row.type]}
			</TableCell>
			<TableCell data-slot="money-credit" className={DROP.credit}>
				<span className={ABOVE_LINK}>
					<Credit row={row} />
				</span>
			</TableCell>
			<TableCell className={PAD}>
				{actor === null ? null : (
					<Link
						href={timelineHref(slug, actor, params)}
						aria-labelledby={who}
						className="absolute inset-0 rounded-md outline-offset-[-2px]"
					/>
				)}
				<span id={who} data-slot="money-who" className={ABOVE_LINK}>
					<Who actor={row.actor} />
				</span>
			</TableCell>
			<TableCell className={`${PAD} text-right`}>
				<span
					data-slot="money-value"
					className="inline-block whitespace-nowrap tabular-nums"
				>
					{formatMoney(signedAmount(row), row.currency, row.minor_unit_digits)}
				</span>
				{row.amount_estimated ? (
					<span className="block text-xs text-muted-foreground">Estimated</span>
				) : null}
				<span className="block whitespace-normal text-xs text-muted-foreground sm:hidden">
					{MONEY_TYPES[row.type]}
				</span>
			</TableCell>
		</TableRow>
	);
}

function Credit({ row }: { row: RevenueRow }) {
	if (row.credited_to === null) {
		const kind = UNEXPLAINED.find((u) => u.state === row.attribution_state);
		return (
			<span className="text-muted-foreground">
				{kind?.label ?? "Not attributed"}
			</span>
		);
	}
	const { channel, source } = row.credited_to;
	return (
		<span className="flex max-w-56 min-w-0 items-baseline gap-1.5">
			<span className="shrink-0">{CHANNEL_LABELS[channel]}</span>
			{source === null ? null : (
				<>
					{" "}
					<span className="min-w-0 text-muted-foreground">
						<VisitorText value={source} />
					</span>
				</>
			)}
		</span>
	);
}

function Who({ actor }: { actor: RevenueRow["actor"] }) {
	if (actor === null)
		return <span className="text-muted-foreground">No timeline</span>;
	if (actor.type === "user")
		return (
			<span className="flex max-w-24 min-w-0 sm:max-w-56">
				<VisitorText value={actor.id} />
			</span>
		);
	// A cell of the table does not wrap, so on a narrow screen the id is put
	// under the word, and the amount keeps its room.
	return (
		<span>
			<span className="block sm:inline">Visitor</span>{" "}
			<span className="block font-mono text-muted-foreground sm:inline">
				{actor.id.slice(0, SHORT_ID)}
			</span>
		</span>
	);
}

/**
 * A time as the day and the minute in the site's zone. On a narrow screen the
 * minute goes under the day, as in the Visitors table.
 */
function When({ iso, timeZone }: { iso: string; timeZone: string }) {
	const text = formatInZone(iso, timeZone);
	if (text === null) return null;
	const [day, ...rest] = text.split(" ");
	return (
		<span className="tabular-nums">
			<span className="block sm:inline">{day}</span>{" "}
			<span className="block text-muted-foreground sm:inline sm:text-foreground">
				{rest.join(" ")}
			</span>
		</span>
	);
}
