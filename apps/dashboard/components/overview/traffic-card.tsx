import {
	ArrowRight,
	BookOpen,
	Bot,
	ChartColumnStacked,
	ChevronDown,
	Eye,
	Globe,
	ListFilter,
	type LucideIcon,
	Table2,
} from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { Help } from "@/components/help";
import { TrafficBars, trafficTones } from "@/components/traffic-bars";
import { TrafficPlot } from "@/components/traffic-plot";
import { VisitorText } from "@/components/visitor-text";
import { botReason, DEMO_BOT_REASON } from "@/lib/bot-reason";
import { formatNumber, formatUtc } from "@/lib/format";
import {
	hrefWith,
	KIND_LABELS,
	KINDS,
	type Kind,
	parseRangeChoice,
	withKinds,
} from "@/lib/query-state";
import { siteHref } from "@/lib/site-href";
import { timelineHref } from "@/lib/timeline-view";
import type { loadTraffic } from "@/lib/traffic";

type Traffic = Awaited<ReturnType<typeof loadTraffic>>;
const compactTones = {
	person: "fill-foreground",
	agent: "fill-foreground/65",
	bot: "fill-foreground/40",
	crawler: "fill-foreground/20",
};
const DAY = 86400000;
function share(count: number, total: number) {
	if (!total) return "–";
	const pct = (count / total) * 100;
	return pct > 0 && pct < 0.1
		? "<0.1%"
		: pct < 100 && pct > 99.9
			? ">99.9%"
			: pct.toFixed(1) + "%";
}

function Details({
	label,
	icon: Icon,
	children,
}: {
	label: string;
	icon: LucideIcon;
	children: ReactNode;
}) {
	return (
		<details className="group min-w-0 open:basis-full">
			<summary className="flex min-h-9 cursor-pointer list-none items-center gap-1.5 rounded-md px-2 text-sm text-muted-foreground hover:bg-muted hover:text-foreground group-open:text-foreground [&::-webkit-details-marker]:hidden">
				<Icon className="size-4" aria-hidden="true" />
				{label}
				<ChevronDown
					className="size-3.5 group-open:rotate-180"
					aria-hidden="true"
				/>
			</summary>
			<div className="space-y-2 px-2 py-3 text-sm">{children}</div>
		</details>
	);
}

function classification(row: NonNullable<Traffic>["data"]["sessions"][number]) {
	if (
		row.override?.kind === "bot" ||
		row.reasons.includes("An operator marked this actor as a bot.")
	) {
		return {
			label: "Marked as bot",
			detail: "A site operator marked this visitor or account as a bot.",
		};
	}
	if (
		row.reasons.includes("A site traffic rule marked this session as a bot.")
	) {
		return {
			label: "Site rule",
			detail: "This visit matched a rule that labels traffic as a bot.",
		};
	}
	if (row.reasons.includes(DEMO_BOT_REASON)) {
		return {
			label: "Demo bot",
			detail: "This sample simulates a bot visit. No bot was detected.",
		};
	}
	return row.reasons.length
		? { label: "Likely bot", detail: row.reasons.join(" ") }
		: {
				label: "Reason unknown",
				detail: "No reason was recorded for this session.",
			};
}

export function TrafficCard({
	report = false,
	privacy,
	slug,
	params,
	kinds,
	traffic,
}: {
	report?: boolean;
	privacy: boolean;
	slug: string;
	params: URLSearchParams;
	kinds: Kind[];
	traffic: Traffic;
}) {
	if (!traffic)
		return (
			<p id="traffic" role="status">
				Traffic could not be read.
			</p>
		);
	const { data, bots } = traffic;
	const range = parseRangeChoice(params);
	const showDates =
		range.kind !== "dates" || range.from !== data.from || range.to !== data.to;
	const first = Date.parse(data.from);
	const rows = Array.from(
		{ length: 1 + Math.round((Date.parse(data.to) - first) / DAY) },
		(_, i) => ({
			date: new Date(first + i * DAY).toISOString().slice(0, 10),
			counts: { person: 0, agent: 0, bot: 0, crawler: 0 },
			total: 0,
		}),
	);
	const counts = { person: 0, agent: 0, bot: 0, crawler: 0 };
	let total = 0;
	for (const entry of data.days) {
		const row = rows[(Date.parse(entry.day) - first) / DAY];
		if (!row || !kinds.includes(entry.kind)) continue;
		row.counts[entry.kind] += entry.events;
		row.total += entry.events;
		counts[entry.kind] += entry.events;
		total += entry.events;
	}
	const pathname = report ? siteHref(slug, "traffic") : siteHref(slug);
	const tone = report ? trafficTones : compactTones;
	const single = kinds.length === 1;
	const peak = rows.reduce((max, row) => Math.max(max, row.total), 0);
	return (
		<section
			id="traffic"
			tabIndex={-1}
			aria-label="Traffic"
			data-testid="traffic-card"
			className="scroll-mt-6 space-y-4 rounded-xl border bg-card p-4 sm:p-6"
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex items-center gap-1">
					<h2
						className={
							report
								? "text-xl font-semibold tracking-tight"
								: "font-semibold tracking-tight"
						}
					>
						Traffic
					</h2>
					<Help label="Traffic">
						{report
							? "The chart compares stored events for each selected traffic kind."
							: single
								? "Each bar counts the day’s stored events."
								: "Each bar splits the day’s stored events by traffic kind."}{" "}
						Counts cover the whole site before report filters. Compare all
						updates the whole report. Declared crawlers have separate UTC
						counts. Bot detection is a best effort.
					</Help>
					{!report && params.has("filter") ? (
						<span className="text-xs text-muted-foreground">Site-wide</span>
					) : null}
				</div>
				<div className="flex items-center gap-2">
					{kinds.length < KINDS.length ? (
						<Link
							prefetch={false}
							className="inline-flex min-h-9 items-center gap-2 rounded-md border px-3 text-sm font-medium hover:bg-muted"
							href={`${hrefWith(pathname, withKinds(params, KINDS))}#traffic`}
							aria-label="Compare all traffic"
							title="Compare all traffic"
						>
							<ChartColumnStacked className="size-4" aria-hidden="true" />
							Compare all
						</Link>
					) : null}
					<a
						className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
						aria-label="How detection works"
						title="How detection works"
						href="/bot-detection.md"
					>
						<BookOpen aria-hidden="true" className="size-4" />
					</a>
				</div>
			</div>
			{report ? (
				<p className="text-sm text-muted-foreground">
					<strong className="text-foreground tabular-nums">
						{formatNumber(total)}
					</strong>{" "}
					{total === 1 ? "stored event" : "stored events"}
					{showDates
						? ` · ${data.from}${data.to !== data.from ? ` to ${data.to}` : ""}`
						: null}
				</p>
			) : null}
			<div className={report ? "space-y-5" : "space-y-3"}>
				<div
					className={
						report
							? single
								? "flex"
								: "grid grid-cols-2 gap-3 sm:grid-cols-4"
							: single
								? "flex"
								: "grid grid-cols-2 gap-3 sm:flex sm:flex-wrap sm:gap-x-8"
					}
				>
					{kinds.map((k) => (
						<div
							key={k}
							className={
								report
									? "flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 rounded-xl bg-muted/60 p-3 text-sm"
									: "flex flex-wrap items-center gap-x-1.5 gap-y-1 text-sm"
							}
						>
							<svg width="12" height="12" aria-hidden="true">
								<rect width="12" height="12" rx="2" className={tone[k]} />
							</svg>
							{KIND_LABELS[k]}{" "}
							<span
								className={
									report
										? "flex basis-full flex-wrap items-baseline gap-x-2 tabular-nums"
										: single
											? "inline-flex gap-x-1.5 tabular-nums"
											: "flex basis-full flex-wrap gap-x-1.5 tabular-nums sm:basis-auto"
								}
							>
								<strong
									className={
										report ? "text-xl tracking-tight wrap-anywhere" : undefined
									}
								>
									{formatNumber(counts[k])}
								</strong>{" "}
								{!single && total ? (
									<span className="text-muted-foreground">
										{share(counts[k], total)}
									</span>
								) : null}
							</span>
						</div>
					))}
				</div>
				{total ? (
					<>
						{report ? (
							<TrafficPlot rows={rows} kinds={kinds} peak={peak} />
						) : (
							<TrafficBars
								rows={rows}
								kinds={kinds}
								peak={single ? peak : null}
								tone={tone}
								compact
							/>
						)}
						<details className="group" open={report}>
							<summary
								aria-label="Daily counts and shares"
								title="Daily counts and shares"
								className="grid min-h-8 cursor-pointer list-none grid-cols-[1fr_auto_1fr] items-center rounded-md text-xs tabular-nums text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden"
							>
								<span>{data.from}</span>
								<span className="flex items-center justify-center gap-1">
									{report ? (
										<span className="hidden sm:inline">
											Daily counts and shares
										</span>
									) : null}
									<Table2
										className="size-8 rounded-md p-2 group-hover:bg-muted group-open:bg-muted group-open:text-foreground"
										aria-hidden="true"
									/>
								</span>
								{data.to !== data.from ? (
									<span className="text-right">{data.to}</span>
								) : null}
							</summary>
							<div
								className={
									report
										? "mt-2 max-h-80 overflow-auto max-sm:[&_td]:pl-1 max-sm:[&_th:not(:first-child)]:pl-1"
										: "mt-2 max-h-56 overflow-auto"
								}
							>
								<table
									className={
										report
											? "w-full text-right text-xs tabular-nums sm:text-sm"
											: "w-full text-right text-xs tabular-nums"
									}
								>
									<caption className="sr-only">Daily counts and shares</caption>
									<thead>
										<tr>
											<th className="sticky top-0 bg-card py-2 text-left">
												Date
											</th>
											{report ? (
												<th className="sticky top-0 bg-card pl-3">Total</th>
											) : null}
											{kinds.map((k) => (
												<th key={k} className="sticky top-0 bg-card pl-3">
													{KIND_LABELS[k]}
												</th>
											))}
										</tr>
									</thead>
									<tbody>
										{rows.map((row) => (
											<tr key={row.date} className="border-t">
												<th
													scope="row"
													className="py-2 text-left font-normal whitespace-nowrap"
												>
													{row.date}
												</th>
												{report ? (
													<td className="pl-3 font-medium">
														{formatNumber(row.total)}
													</td>
												) : null}
												{kinds.map((k) => (
													<td key={k} className="pl-3">
														{formatNumber(row.counts[k])}{" "}
														<span
															className={
																report
																	? "text-muted-foreground max-sm:block"
																	: "text-muted-foreground"
															}
														>
															{share(row.counts[k], row.total)}
														</span>
													</td>
												))}
											</tr>
										))}
									</tbody>
								</table>
							</div>
						</details>
					</>
				) : (
					<p className="text-sm">No stored events.</p>
				)}
			</div>
			{bots !== undefined || kinds.includes("bot") ? (
				<div className="-mx-2 flex flex-wrap items-start gap-x-3 gap-y-1 border-t pt-2">
					{bots !== undefined ? (
						<Details label="Declared crawlers" icon={Globe}>
							<p className="text-xs text-muted-foreground">Top five · UTC</p>
							{bots?.length ? (
								bots.map((row) => (
									<p
										key={row.bot}
										className="flex justify-between gap-2 text-sm"
									>
										<VisitorText value={row.bot} />
										<span className="tabular-nums">
											{formatNumber(row.count)}
										</span>
									</p>
								))
							) : (
								<p className="text-sm">
									{bots === null
										? "Counts unavailable."
										: "No declared crawlers counted."}
								</p>
							)}
						</Details>
					) : null}
					{kinds.includes("bot") ? (
						<Details label="Bot reasons" icon={ListFilter}>
							<p className="text-xs text-muted-foreground">
								Sessions by reason
							</p>
							{data.reasons.length ? (
								data.reasons.map((row) => (
									<p
										key={row.reason}
										className="flex justify-between gap-2 text-sm"
									>
										<bdi className="wrap-anywhere">{botReason(row.reason)}</bdi>
										<strong className="tabular-nums">
											{formatNumber(row.sessions)}
										</strong>
									</p>
								))
							) : (
								<p className="text-sm">No recorded reasons.</p>
							)}
						</Details>
					) : null}
					{!privacy && data.sessions_available && kinds.includes("bot") ? (
						<Details label="Bot sessions" icon={Bot}>
							{data.sessions.length ? (
								data.sessions.map((row) => {
									const { label, detail } = classification(row);
									return (
										<article
											key={row.id}
											className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 border-t pt-2 sm:grid-cols-[11rem_6rem_minmax(0,1fr)_auto]"
											data-testid="bot-session"
										>
											<time
												className="text-xs tabular-nums text-muted-foreground"
												dateTime={row.started_at}
											>
												<span className="sr-only">Started </span>
												{formatUtc(row.started_at) ?? "Time unavailable"}
											</time>
											<span
												title="Page views"
												className="inline-flex items-center gap-1.5 justify-self-end tabular-nums sm:justify-self-start"
											>
												<Eye
													className="size-4 text-muted-foreground"
													aria-hidden="true"
												/>
												<span className="sr-only">Page views </span>
												{formatNumber(row.pageviews)}
											</span>
											<span className="inline-flex items-center gap-1">
												{label}
												<Help label="bot classification">
													<bdi>{detail}</bdi>
												</Help>
											</span>
											<Link
												className="inline-flex min-h-9 items-center gap-1 justify-self-end rounded-md px-2 font-medium hover:bg-muted"
												prefetch={false}
												href={timelineHref(slug, row, params)}
											>
												Review
												<ArrowRight className="size-4" aria-hidden="true" />
											</Link>
										</article>
									);
								})
							) : (
								<p className="text-sm">
									No bot sessions started in this period.
								</p>
							)}
						</Details>
					) : null}
				</div>
			) : null}
		</section>
	);
}
