import { Help } from "@/components/help";
import { Button } from "@/components/ui/button";
import { VisitorText } from "@/components/visitor-text";
import type {
	SearchReport,
	SearchSelection,
	SearchTerms,
} from "@/lib/api/server";
import { formatMoney } from "@/lib/currency";
import { formatNumber } from "@/lib/format";
import { cn } from "@/lib/utils";

type Period = SearchReport["current"];
type Metrics = Period["overall"]["total"];
type Row = SearchReport["pages"][number]["current"];
type Stat = keyof NonNullable<Metrics>;
const quiet = "text-sm text-muted-foreground";
const caption = "text-xs font-medium text-muted-foreground";
const count = (n: number | null) =>
	n === null ? "Unavailable" : formatNumber(n);
const stat = (key: Stat, n: number | null | undefined, change = false) => {
	if (n == null || !Number.isFinite(n)) return "Unavailable";
	const value =
		key === "ctr"
			? (n * 100).toFixed(2) + (change ? " pp" : "%")
			: key === "position"
				? n.toFixed(1)
				: formatNumber(n);
	return change && n > 0 ? `+${value}` : value;
};
const measures = [
	["impressions", "Impressions"],
	["clicks", "Clicks"],
	["ctr", "CTR"],
	["position", "Position"],
] as const;
function Values({
	metrics,
	changes,
	subset = false,
}: {
	metrics: Metrics;
	changes: Metrics;
	subset?: boolean;
}) {
	return (
		<dl
			className={cn(
				"grid gap-3 tabular-nums",
				subset ? "grid-cols-3" : "grid-cols-2 sm:grid-cols-4",
			)}
		>
			{measures.map(([key, title]) =>
				subset && key === "position" ? null : (
					<div key={key} className="min-w-0">
						<dt className={caption}>{title}</dt>
						<dd
							className={cn(
								"mt-1 break-words font-semibold tracking-tight",
								metrics?.[key] == null
									? "text-sm"
									: subset
										? "text-lg"
										: "text-2xl md:text-3xl",
							)}
						>
							{stat(key, metrics?.[key])}
						</dd>
						{changes?.[key] != null ? (
							<dd className={caption}>
								{stat(key, changes[key], true)}
								<span className="sr-only"> change</span>
							</dd>
						) : null}
					</div>
				),
			)}
		</dl>
	);
}
function ScopeLine({
	period,
	scope,
}: {
	period: Period;
	scope: "overall" | "generativeAi";
}) {
	const s = period[scope];
	return (
		<p className={quiet}>
			{scope === "overall" ? "Google web" : "Google AI"} · {s.reported} of{" "}
			{s.days} days · {s.unreported} unreported · {s.unavailable} unavailable ·{" "}
			{s.missing} missing · {s.redacted} labels hidden
			{s.capped ? " · Page limit reached" : ""}
		</p>
	);
}
type ReportView = { report: SearchReport; compare: boolean };

export function SearchTotals({ report, compare }: ReportView) {
	const { current, previous, changes } = report;
	return (
		<section className="space-y-3" aria-label="Search results">
			<div
				className="rounded-xl border bg-card p-5"
				data-testid="search-overall"
			>
				<div className="mb-4 flex flex-wrap items-baseline justify-between gap-1">
					<div className="flex items-center gap-1">
						<h3 className="font-semibold">Google web</h3>
						<Help label="Google web">
							Totals come from separate Google reports. Partial counts include
							only reported days. CTR is clicks per impression. Its change uses
							percentage points. A lower average position is better.
						</Help>
					</div>
					<span className={caption}>
						{current.overall.reported} of {current.overall.days} days ·{" "}
						{current.overall.aggregation === "byProperty"
							? "Property totals"
							: current.overall.aggregation === "byPage"
								? "Approved hosts"
								: "Grouping unavailable"}
					</span>
				</div>
				<Values
					metrics={current.overall.total}
					changes={compare ? (changes?.overall ?? null) : null}
				/>
				{compare && !changes?.overall ? (
					<p className="mt-3 text-sm text-muted-foreground">
						Changes need two fully reported periods with the same grouping.
					</p>
				) : null}
			</div>
			<details className="rounded-xl border px-5 py-3">
				<summary className="cursor-pointer text-sm font-medium">
					Coverage
				</summary>
				{[current, compare ? previous : null].map((p) =>
					p ? (
						<div className="mt-4 space-y-3" key={p.from}>
							<p className="text-sm font-medium">
								{p.from} to {p.to} Pacific
							</p>
							<ScopeLine period={p} scope="overall" />
							<Values metrics={p.overall.total} changes={null} />
							<ScopeLine period={p} scope="generativeAi" />
							<Values metrics={p.generativeAi.total} changes={null} subset />
							<p className={quiet}>
								Native traffic · {p.native.coverage} ·{" "}
								{p.native.unresolved_sessions === null ? (
									"Unmatched count unavailable."
								) : (
									<>
										{count(p.native.unresolved_sessions)} unmatched organic
										sessions in this view.
									</>
								)}
								{report.mode === "extended"
									? ` Revenue coverage · ${p.native.revenue}.`
									: null}
							</p>
						</div>
					) : null,
				)}
			</details>
		</section>
	);
}

export function SearchAI({ report, compare }: ReportView) {
	const s = report.current.generativeAi;
	return (
		<section
			data-testid="search-generativeAi"
			className="grid gap-4 rounded-xl border bg-card p-5 md:grid-cols-2 md:items-center"
		>
			<div className="space-y-1">
				<div className="flex items-center gap-1">
					<h3 className="font-semibold">Google AI in Search</h3>
					<Help label="Google AI in Search">
						These results are part of Google web totals. AI referrals, agents
						and crawlers are separate.
					</Help>
				</div>
				<p className={quiet}>
					{s.reported} of {s.days} days reported
				</p>
			</div>
			{s.total ? (
				<Values
					subset
					metrics={s.total}
					changes={compare ? (report.changes?.generativeAi ?? null) : null}
				/>
			) : (
				<p className={quiet}>Google AI data unavailable for these dates.</p>
			)}
		</section>
	);
}
const choices = [
	["impressions", "Most impressions"],
	["gains", "Gaining clicks"],
	["losses", "Losing clicks"],
	["opportunities", "Review CTR"],
] as const;
function Money({ row }: { row: Row }) {
	return row.revenue?.length ? (
		<span className="flex flex-col">
			{row.revenue.map((m) => (
				<span key={m.currency}>
					{m.net_minor === null
						? "Unavailable"
						: formatMoney(m.net_minor, m.currency, m.minor_unit_digits)}
				</span>
			))}
		</span>
	) : (
		<>Unavailable</>
	);
}
function More({
	row,
	extended,
	days,
}: {
	row: Row;
	extended: boolean;
	days: number;
}) {
	return (
		<div className="space-y-1">
			<p>
				Web · {row.observations} of {days} days ·{" "}
				{stat("impressions", row.overall?.impressions)} impressions ·{" "}
				{stat("clicks", row.overall?.clicks)} clicks · CTR{" "}
				{stat("ctr", row.overall?.ctr)} · Position{" "}
				{stat("position", row.overall?.position)}
			</p>
			<p>
				Google AI subset · {row.ai_observations} of {days} days ·{" "}
				{stat("impressions", row.generativeAi?.impressions)} impressions ·{" "}
				{stat("clicks", row.generativeAi?.clicks)} clicks · CTR{" "}
				{stat("ctr", row.generativeAi?.ctr)}
			</p>
			<p>
				{count(row.landings)} sessions · {count(row.conversions)} converted
			</p>
			{extended ? (
				<div>
					Net revenue <Money row={row} />
				</div>
			) : null}
		</div>
	);
}
function Cell({ name, children }: { name: string; children: React.ReactNode }) {
	return (
		<div className="min-w-0 break-words text-sm tabular-nums md:text-right">
			<div className="text-xs text-muted-foreground md:hidden">{name}</div>
			{children}
		</div>
	);
}
export function SearchPages({
	report,
	change,
	weak,
	compare = false,
}: {
	report: SearchReport;
	compare?: boolean;
	change: (patch: Partial<SearchSelection>) => void;
	weak: boolean;
}) {
	const { pages, mode, current, sort, offset, next_offset } = report;
	const extended = mode === "extended";
	const days = current.overall.days,
		noChange = weak || !report.changes?.overall;
	const grid = extended
		? "md:grid-cols-[minmax(0,2fr)_repeat(5,minmax(0,1fr))_minmax(0,1.3fr)]"
		: "md:grid-cols-[minmax(0,2fr)_repeat(5,minmax(0,1fr))]";
	return (
		<section className="space-y-4 rounded-xl border bg-card py-5">
			<div className="space-y-3 px-5">
				<div className="flex flex-wrap items-center justify-between gap-3">
					<div className="flex items-center gap-1">
						<h3 className="font-semibold">Landing pages</h3>
						<Help label="landing pages">
							Review CTR below 2% with 100 or more impressions. Click changes
							need that sample in both periods. Each day needs a page row.
							Google may omit pages outside the top results.
						</Help>
					</div>
					<fieldset aria-label="Page ranking" className="flex flex-wrap gap-1">
						{choices
							.filter(
								([value]) =>
									compare ||
									value === "impressions" ||
									value === "opportunities",
							)
							.map(([value, name]) => (
								<Button
									key={value}
									type="button"
									size="sm"
									variant={value === sort ? "secondary" : "ghost"}
									aria-pressed={value === sort}
									disabled={
										value === "opportunities"
											? weak
											: value !== "impressions" && noChange
									}
									onClick={() => change({ sort: value, offset: 0 })}
								>
									{name}
								</Button>
							))}
					</fieldset>
				</div>
				<p className={quiet}>
					Google organic sessions · {current.native.coverage} native coverage ·{" "}
					{current.native.unresolved_sessions === null ? (
						"Unmatched count unavailable"
					) : (
						<>
							{count(current.native.unresolved_sessions)} unmatched in this view
						</>
					)}
					{report.omitted
						? " · " +
							formatNumber(report.omitted) +
							" other pages outside this batch"
						: null}
				</p>
				{!extended ? (
					<p className={quiet}>
						Before the #447 upgrade, Privacy may have counted paid or AI traffic
						as organic. Earlier classifications cannot be corrected.
					</p>
				) : null}
				{weak ? (
					<p className="text-sm text-muted-foreground">
						Review suggestions are paused until the data is current and
						complete.
					</p>
				) : null}
				{!current.native.conversion_declared ? (
					<p className={quiet}>
						Mark a conversion in the tracking plan to count converted sessions.
					</p>
				) : null}
			</div>
			{weak && sort !== "impressions" ? (
				<p className="px-5 text-sm text-muted-foreground">
					Choose Most impressions to see the available sample.
				</p>
			) : pages.length ? (
				<div>
					<div
						className={cn(
							"hidden gap-2 border-b px-5 pb-3 text-right text-xs font-medium text-muted-foreground md:grid",
							grid,
						)}
					>
						<span className="text-left">Page</span>
						<span>Impressions</span>
						<span>Clicks</span>
						<span>CTR</span>
						<span>Sessions</span>
						<span>Converted</span>
						{extended ? <span>Net revenue</span> : null}
					</div>
					{pages.map((p) => (
						<article
							key={p.host + p.path}
							data-testid="search-row"
							className="border-b px-5 py-3 last:border-0"
						>
							<div
								className={cn(
									"grid grid-cols-3 items-center gap-3 md:gap-2",
									grid,
								)}
							>
								<div className="col-span-3 min-w-0 text-sm md:col-span-1">
									<VisitorText value={p.path} className="font-medium" />
									{p.current.opportunity === "low_volume" ? (
										<p className={caption}>Low volume</p>
									) : p.current.opportunity === "low_ctr" && !weak ? (
										<p className={caption}>Low CTR</p>
									) : p.current.opportunity === "unknown" ? (
										<p className={caption}>Incomplete sample</p>
									) : null}
								</div>
								<Cell name="Impressions">
									{stat("impressions", p.current.overall?.impressions)}
								</Cell>
								<Cell name="Clicks">
									{stat("clicks", p.current.overall?.clicks)}
									{compare && p.click_change !== null && !noChange ? (
										<p className={caption}>
											{stat("clicks", p.click_change, true)}
											<span className="sr-only"> change</span>
										</p>
									) : null}
								</Cell>
								<Cell name="CTR">{stat("ctr", p.current.overall?.ctr)}</Cell>
								<Cell name="Sessions">{count(p.current.landings)}</Cell>
								<Cell name="Converted">{count(p.current.conversions)}</Cell>
								{extended ? (
									<Cell name="Net revenue">
										<Money row={p.current} />
									</Cell>
								) : null}
							</div>
							<details className="mt-1 text-xs text-muted-foreground">
								<summary className="cursor-pointer">Page details</summary>
								<div className="mt-2 space-y-2 rounded-lg bg-muted/50 p-3">
									<VisitorText value={p.host} />
									<p className="font-medium text-foreground">Current period</p>
									<More row={p.current} days={days} extended={extended} />
									{compare && p.previous ? (
										<>
											<p className="font-medium text-foreground">
												Previous period
											</p>
											<More row={p.previous} days={days} extended={extended} />
										</>
									) : null}
								</div>
							</details>
						</article>
					))}
				</div>
			) : (
				<p className="px-5 text-sm text-muted-foreground">
					No pages meet this selection. Check coverage or choose another period.
				</p>
			)}
			{offset || next_offset !== null ? (
				<div className="flex gap-2 px-5">
					<Button
						variant="outline"
						disabled={!offset}
						onClick={() => change({ offset: Math.max(0, offset - 250) })}
					>
						Previous pages
					</Button>
					<Button
						variant="outline"
						disabled={next_offset === null}
						onClick={() =>
							next_offset !== null && change({ offset: next_offset })
						}
					>
						Next pages
					</Button>
				</div>
			) : null}
			<details className="px-5 text-xs leading-relaxed text-muted-foreground">
				<summary className="cursor-pointer text-sm font-medium text-foreground">
					Why clicks and sessions differ
				</summary>
				<p className="mt-2">
					Multiple clicks can start one session. Consent, blockers and redirects
					can hide landings. The current collector excludes paid clicks from
					Google organic sessions. Changed hosts and renamed paths stay
					separate. Unmatched counts include other pages and filtered rows.
				</p>
				<p className="mt-2">
					A converted session includes a marked event in that same session and
					period. Native coverage starts at the first retained pageview. Earlier
					windows are unavailable.
				</p>
				{extended ? (
					<p className="mt-2">
						Net revenue uses {report.touch} touch with confirmed host and path.
						Payments count on their own dates, even after an earlier visit.
						Refunds and disputes reduce net when they happen. Currencies stay
						separate. Unresolved movements in this view ·{" "}
						{count(current.native.unresolved_movements)}.
					</p>
				) : null}
			</details>
		</section>
	);
}

export function TermList({ data }: { data: SearchTerms }) {
	return (
		<div className="space-y-2 text-sm">
			{[data, data.previous].map((p) =>
				p ? (
					<div key={p.from} className="space-y-2">
						<p className="font-medium">
							{p.from} to {p.to} · {p.redacted} hidden
							{p.capped ? " · Limit reached" : ""}
						</p>
						{!p.terms.length ? <p>No terms returned.</p> : null}
						{p.terms.map((row) => {
							const match = data.comparisons?.find((d) => d.term === row.term);
							return (
								<div
									key={row.term}
									className="grid gap-1 border-t py-2 sm:grid-cols-2"
								>
									<VisitorText value={row.term} />
									<p>
										{count(row.clicks)} clicks · {count(row.impressions)}{" "}
										impressions · CTR {stat("ctr", row.ctr)} · Position{" "}
										{stat("position", row.position)}
									</p>
									{match && p === data ? (
										<p className={caption}>
											Click change ·{" "}
											{match.click_change === null
												? match.trend === "low_volume"
													? "Low volume"
													: "Unknown"
												: stat("clicks", match.click_change, true)}
										</p>
									) : null}
								</div>
							);
						})}
					</div>
				) : null,
			)}
		</div>
	);
}
