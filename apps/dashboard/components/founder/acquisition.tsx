import { ChevronRight } from "lucide-react";
import { Fragment } from "react";
import { Country } from "@/components/shell/country";
import { VisitorText } from "@/components/visitor-text";
import { CHANNEL_LABELS, type Channel } from "@/lib/channels";
import { formatMoney, formatPerVisitor } from "@/lib/currency";
import { formatNumber as count } from "@/lib/format";
import {
	breakdown,
	type Question,
	type Row,
	rate,
	shiftDay,
	signed,
} from "@/lib/founder";
import { signupGoal } from "@/lib/overview";
import type { RevenueBreakdown } from "@/lib/revenue";
import { isSlug } from "@/lib/sites";
import { cn } from "@/lib/utils";
import { Dot, Momentum, Opportunities } from "./acquisition-charts";
import {
	average,
	channel,
	credited as channelCredit,
	channelDetails,
	dailySeries,
	efficiency,
	type Outcome,
	sourceChanges,
} from "./acquisition-data";
import {
	Brief,
	choices,
	line,
	Message,
	Meter,
	note,
	panel,
	period,
	ReportLink,
	row,
	segment,
	subtle,
	title,
	tone,
} from "./shared";

const quantity = (n: number | null | undefined) => (n == null ? "–" : count(n));
function Delta({
	change,
	format = signed,
}: {
	change: number | null;
	format?: (n: number) => string;
}) {
	return change == null ? (
		<span>
			–<span className="sr-only">No matching prior value</span>
		</span>
	) : (
		<span className={tone(change)}>{format(change)}</span>
	);
}
function funnel({ site, query }: Question) {
	const value = query.get("funnel") ?? site.primaryFunnel;
	return value && isSlug(value) ? value : null;
}
function name(r: Row) {
	const key = channel(r.value);
	return key ? CHANNEL_LABELS[key] : "Unknown";
}
const people = (r: Row) => r.metrics.visitors ?? 0;
const goals = (r: Row) => r.conversions?.visitors;
const pages = (r: Row) => r.metrics.pageviews;
function net(r: Row, currency: string | undefined) {
	return (r.conversions?.revenue ?? r.revenue)?.find(
		(m) => m.currency === currency,
	)?.net_minor;
}
export async function Acquisition({ q }: { q: Question }) {
	const { id, dates, prior, params } = q;
	const [current, previous, credited] = await Promise.all([
		breakdown(q, dates, "channel"),
		breakdown(q, prior, "channel", q.where, false),
		channelCredit(q, dates),
	]);
	if (!current)
		return (
			<Message title="Acquisition" error>
				Channel data could not be read for these dates and filters.
			</Message>
		);
	const rows = current.rows.filter(
		(r) =>
			people(r) > 0 ||
			pages(r) ||
			r.metrics.events ||
			r.revenue?.some((m) => m.net_minor !== 0) ||
			r.conversions?.revenue?.some((m) => m.net_minor !== 0),
	);
	const currency = credited?.base_currency;
	const amounts = credited
		? [...credited.rows, ...credited.unexplained].flatMap((r) => r.currencies)
		: [];
	const digits = amounts.find(
		(m) => m.currency === currency,
	)?.minor_unit_digits;
	const money = (n: number | null | undefined) =>
		currency && digits != null && n != null
			? formatMoney(n, currency, digits, "symbol")
			: "–";
	const credits = (r: Row) => net(r, currency);
	const paid = digits != null && rows.some((r) => credits(r) != null);
	const purchases =
		credited &&
		[...credited.rows, ...credited.unexplained].some((r) => r.purchases > 0);

	const marked = rows.some((r) => r.conversions);
	const outcome: Outcome = marked
		? "conversions"
		: rows.some((r) => pages(r) != null)
			? "pageviews"
			: "events";
	const [signup, avg, priorCredit] = await Promise.all([
		marked ? signupGoal(id) : false,
		rows.length ? average(q, outcome) : null,
		purchases ? channelCredit(q, prior) : null,
	]);
	// First-touch payments may refer to a visit outside this traffic window.
	// Keep them separate from rankings and rates that need a current audience.
	const earlier =
		credited?.rows.filter(
			(entry) =>
				!rows.some((row) => row.value === entry.value) &&
				(entry.purchases > 0 ||
					entry.currencies.some((m) => m.net_revenue !== 0)),
		) ?? [];
	const other = amounts.some(
		(m) => m.currency !== currency && m.net_revenue !== 0,
	);
	const paymentNotes = credited ? (
		<div className={`mt-3 space-y-1 empty:hidden ${subtle}`}>
			{other ? <p>Other currencies appear in Revenue.</p> : null}
			{credited.unexplained.map((r) => {
				const amount = r.currencies.find((m) => m.currency === currency);
				return amount?.net_revenue ? (
					<p key={r.state}>
						{
							{
								before_install: "Before install",
								no_web_session: "No web session",
								unattributed: "Unattributed",
							}[r.state]
						}{" "}
						<span className="font-medium tabular-nums">
							{money(amount.net_revenue)}
						</span>
					</p>
				) : null;
			})}
			{credited.payment_warnings.length ? (
				<p>Check payment warnings in Revenue.</p>
			) : null}
		</div>
	) : q.money ? (
		<p className={note}>Revenue could not be verified.</p>
	) : null;
	const customers =
		purchases && credited ? (
			<Customers now={credited} previous={priorCredit} prior={period(prior)} />
		) : null;
	const earlierPayments = earlier.length ? (
		<section className={panel}>
			<h2 className={title}>Payments from earlier visits</h2>
			<p className={note}>
				Net revenue in {currency} for channels without traffic in this period.
			</p>
			{earlier.map((entry) => {
				const key = channel(entry.value);
				const amount = entry.currencies.find((m) => m.currency === currency);
				return (
					<div
						key={JSON.stringify(entry.value)}
						className={`${line} border-b py-3 text-sm tabular-nums`}
					>
						<span className="flex items-center gap-2 font-medium">
							{key ? (
								<>
									<Dot channel={key} />
									{CHANNEL_LABELS[key]}
								</>
							) : (
								"Unknown"
							)}
						</span>
						<span>{money(amount?.net_revenue)}</span>
					</div>
				);
			})}
		</section>
	) : null;
	if (!rows.length)
		return (
			<>
				<Message title="Acquisition">
					No traffic in this period. Try a different date range or audience.
				</Message>
				{earlierPayments}
				{paymentNotes}
				{customers}
			</>
		);
	const goalName = signup ? "Signups" : "Converted visitors";
	const outcomeLabel = marked
		? goalName
		: outcome === "pageviews"
			? "Page views"
			: "Events";
	const options = [
		...(paid ? ["Net revenue"] : []),
		...(marked ? [goalName] : []),
		"Visitors",
		...(rows.some((r) => pages(r) != null) ? ["Page views"] : ["Events"]),
	];
	const by = options.find((k) => k === q.query.get("rank")) ?? options[0];
	const metric = by === "Visitors" ? outcomeLabel : by;
	const score = (r: Row, k: string | undefined) =>
		k === "Net revenue"
			? credits(r)
			: k === goalName
				? goals(r)
				: k === "Page views"
					? pages(r)
					: k === "Events"
						? r.metrics.events
						: people(r);
	const sorted = rows
		.slice()
		.sort((a, b) => (score(b, by) ?? -Infinity) - (score(a, by) ?? -Infinity));
	const first = sorted[0];
	if (!first) return null;
	const focus = channel(q.query.get("channel"));
	const top = (focus ? sorted.find((r) => r.value === focus) : null) ?? first;
	const from = channel(top.value);
	const keys = rows.map((r) => channel(r.value)).filter((k) => k !== null);
	const details = from ? await channelDetails(q, from) : null;
	const series = await dailySeries(q, keys, outcome);
	const days = Array.from({ length: series[0]?.visitors.length ?? 0 }, (_, i) =>
		shiftDay(dates.from, i),
	);
	const main = (r: Row) => score(r, metric);
	const max = Math.max(...rows.map((r) => Math.abs(main(r) ?? 0)));
	const mainValue = (n: number | null | undefined) =>
		n == null ? "–" : metric === "Net revenue" ? money(n) : count(n);
	const most = rows.reduce((a, b) => (people(a) >= people(b) ? a : b));
	const best = score(first, by);
	const runner = first === most ? (sorted[1] ?? most) : most;
	const compared = score(runner, by);
	const gap = best != null && compared != null ? best - compared : 0;
	const measure = by === "Net revenue" ? money : count;
	const metricLabel = (n: number | null | undefined) =>
		n === 1 ? metric?.toLowerCase().replace(/s$/, "") : metric?.toLowerCase();
	const rateLabel = marked
		? goalName === "Signups"
			? "Signup rate"
			: "Goal rate"
		: "Bounce rate";
	const metricColor =
		metric === "Net revenue" ? "var(--chart-bar)" : "var(--chart-goal)";
	const showRate = marked || rows.some((r) => r.metrics.bounce_rate != null);
	const unitLabel = paid
		? "Net / visitor"
		: rows.some((r) => pages(r) != null)
			? "Views / visitor"
			: "Events / visitor";
	const grid = showRate
		? "grid grid-cols-[1.25fr_1fr_1fr_1fr] items-center gap-2 sm:grid-cols-[1fr_1.45fr_1.65fr_.9fr_1fr_1fr] lg:gap-4 text-right"
		: "grid grid-cols-[1.25fr_1fr_1fr_1fr] items-center gap-2 sm:grid-cols-[1fr_1.45fr_1.65fr_.9fr_1fr] lg:gap-4 text-right";
	const selectedFunnel = funnel(q);
	const conversion =
		details &&
		choices(details.cohort.params, {
			by: "channel",
			focus: from,
			funnel: selectedFunnel,
		});
	const rankQuery = choices(params, {
		rank: by ?? null,
		funnel: selectedFunnel,
	});
	const select = (key: Channel) => choices(rankQuery, { channel: key });
	const field = marked
		? rateLabel
		: outcome === "events"
			? "Events per visitor"
			: "Views per visitor";
	const format = (n: number | null) =>
		marked ? rate(n) : n == null ? "–" : n.toFixed(2);
	const perVisitor = (r: Row) => {
		const value = credits(r);
		if (paid)
			return value != null && currency && people(r)
				? formatPerVisitor(value / people(r), currency, digits)
				: "–";
		const n = efficiency(r, pages(r) == null ? "events" : "pageviews");
		return n == null ? "–" : n.toFixed(2);
	};
	const points = rows.flatMap((r) => {
		const key = channel(r.value),
			value = efficiency(r, outcome);
		if (!key || value == null) return [];
		const size = paid ? (credits(r) ?? 0) : marked ? (goals(r) ?? 0) : null;
		return [
			{
				key,
				visitors: people(r),
				value,
				size,
				control: (
					<ReportLink
						q={q}
						report="acquisition"
						query={select(key)}
						current={r === top}
						className="block size-full rounded-full hover:bg-primary/15 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
						label={`Select ${name(r)}, ${count(people(r))} visitors, ${format(value)} ${field.toLowerCase()}${paid ? `, ${money(credits(r))} net` : ""}`}
					>
						<span className="sr-only">{name(r)}</span>
					</ReportLink>
				),
			},
		];
	});
	const topPrior = previous?.rows.find((r) => r.value === top.value);
	const buyers = credited?.rows.find(
		(r) => r.value === top.value,
	)?.new_customers;
	const efficiencyScore = (r: Row) => {
		const value = credits(r);
		return paid
			? value != null && people(r)
				? value / people(r)
				: null
			: efficiency(r, outcome);
	};
	const strongest = rows
		.filter((r) => channel(r.value) && efficiencyScore(r) != null)
		.sort((a, b) => (efficiencyScore(b) ?? 0) - (efficiencyScore(a) ?? 0))[0];
	const unitValue = (r: Row) =>
		paid ? perVisitor(r) : format(efficiency(r, outcome));
	return (
		<>
			<Brief
				heading={
					by === "Net revenue" && earlier.length ? (
						<>
							{name(first)} · {best == null ? "–" : money(best)} net among
							channels with traffic
						</>
					) : gap > 0 && Number.isSafeInteger(gap) ? (
						<>
							{name(first)} brought{" "}
							<span className={tone(gap)}>{measure(gap)} more</span>{" "}
							{gap === 1
								? by?.toLowerCase().replace(/s$/, "")
								: by?.toLowerCase()}{" "}
							than {name(runner)}
						</>
					) : (
						<>
							{name(first)} · {best == null ? "–" : measure(best)}{" "}
							{best === 1
								? by?.toLowerCase().replace(/s$/, "")
								: by?.toLowerCase()}
						</>
					)
				}
			>
				{strongest &&
				strongest !== most &&
				efficiencyScore(most) != null &&
				unitValue(strongest) !== unitValue(most) ? (
					<>
						{name(strongest)} led on{" "}
						{paid ? "net revenue per visitor" : field.toLowerCase()} with{" "}
						<strong>{unitValue(strongest)}</strong> across{" "}
						{count(people(strongest))} visitors. {name(most)} averaged{" "}
						{unitValue(most)} across {count(people(most))} visitors.
					</>
				) : (
					<>
						{name(most)} had {count(people(most))} visitors.
						{strongest
							? ` ${name(strongest)} · ${paid ? "Net revenue per visitor" : field} ${unitValue(strongest)}.`
							: ""}
					</>
				)}
			</Brief>
			{points.length ? (
				<section className={panel}>
					<div className={line}>
						<div>
							<h2 className={title}>Channel opportunities</h2>
							<p className={note}>
								{paid
									? `Bubble area shows positive net revenue (${currency})`
									: marked
										? `Bubble area shows ${goalName.toLowerCase()}`
										: `${field} by channel`}
							</p>
						</div>
						{avg != null ? (
							<span className={`inline-flex items-center gap-2 ${note}`}>
								<span className="w-6 border-t border-dashed" />
								{q.filters.length ? "Audience" : "Site"} average {format(avg)}
							</span>
						) : null}
					</div>
					<div className="mt-5 grid items-center gap-5 md:grid-cols-[minmax(0,1fr)_14rem] lg:grid-cols-[minmax(0,1fr)_16rem]">
						<Opportunities
							points={points}
							average={avg}
							selected={from}
							rate={marked}
							label={field}
						/>
						<div
							aria-live="polite"
							className="space-y-4 rounded-xl bg-muted/55 p-4 text-sm tabular-nums"
						>
							<h3 className="flex items-center gap-2 font-semibold">
								{from ? <Dot channel={from} /> : null}
								{name(top)}
							</h3>
							<div>
								<p className="text-3xl font-semibold">
									{format(efficiency(top, outcome))}
								</p>
								<p className={note}>{field}</p>
							</div>
							<dl className="space-y-2">
								<div className={line}>
									<dt>Visitors</dt>
									<dd>{quantity(top.metrics.visitors)}</dd>
								</div>
								<div className={line}>
									<dt>{outcomeLabel}</dt>
									<dd>{quantity(score(top, outcomeLabel))}</dd>
								</div>
								{paid ? (
									<div className={line}>
										<dt>Net revenue</dt>
										<dd>{money(credits(top))}</dd>
									</div>
								) : null}
								{purchases ? (
									<div className={line}>
										<dt>New customers</dt>
										<dd>{quantity(buyers)}</dd>
									</div>
								) : null}
								{!marked && !paid && top.metrics.bounce_rate != null ? (
									<div className={line}>
										<dt>Bounce rate</dt>
										<dd>{rate(top.metrics.bounce_rate)}</dd>
									</div>
								) : null}
								<div className={`${line} border-t pt-3 font-medium`}>
									{paid ? (
										<>
											<dt>Net / visitor</dt>
											<dd>{perVisitor(top)}</dd>
										</>
									) : (
										<>
											<dt>Visitor change</dt>
											<dd>
												<Delta
													change={
														topPrior?.metrics.visitors != null &&
														top.metrics.visitors != null
															? people(top) - people(topPrior)
															: null
													}
												/>
											</dd>
										</>
									)}
								</div>
							</dl>
						</div>
					</div>
				</section>
			) : null}
			<section className={panel}>
				<div className={line}>
					<div>
						<h2 className={title}>Channel performance</h2>
						<p className={subtle}>
							{earlier.length ? "Channels with traffic. " : ""}
							Change in {by?.toLowerCase()} vs {period(prior)}
							{paid ? `. Amounts in ${currency}.` : ""}
						</p>
					</div>
					<fieldset
						aria-label="Rank channels by"
						className="flex flex-wrap gap-1"
					>
						{options.map((o) => (
							<ReportLink
								key={o}
								q={q}
								query={choices(rankQuery, { rank: o, channel: focus })}
								report="acquisition"
								className={segment}
								current={o === by}
							>
								{o}
							</ReportLink>
						))}
					</fieldset>
				</div>
				{!previous ? (
					<p className={note}>Prior channel counts could not be verified.</p>
				) : null}
				<div className={`${grid} mt-4 p-2 text-xs text-muted-foreground`}>
					<span className="text-left">Channel</span>
					<span>Visitors</span>
					<span>{metric}</span>
					<span>Change</span>
					{showRate ? (
						<span className="hidden sm:block">{rateLabel}</span>
					) : null}
					<span className="hidden sm:block">{unitLabel}</span>
				</div>
				{sorted.map((r) => {
					const n = main(r),
						key = channel(r.value);
					const before = previous?.rows.find((p) => p.value === r.value);
					const a = before ? score(before, by) : null,
						b = score(r, by);
					const change =
						a != null && b != null && Number.isSafeInteger(b - a)
							? b - a
							: null;
					const rateValue = rate(
						marked ? r.conversions?.rate : r.metrics.bounce_rate,
					);
					const body = (
						<>
							<span className="flex items-center gap-1 text-left font-medium wrap-anywhere">
								{key ? <Dot channel={key} /> : null}
								{name(r)}
								{key ? (
									<ChevronRight
										className="hidden size-3 sm:block"
										aria-hidden="true"
									/>
								) : null}
							</span>
							<span className="flex flex-col-reverse items-end gap-1 lg:grid lg:grid-cols-[minmax(0,1fr)_4rem] lg:items-center lg:gap-2">
								{r.metrics.visitors != null ? (
									<Meter value={people(r)} max={people(most)} />
								) : null}
								{quantity(r.metrics.visitors)}
							</span>
							<span className="flex flex-col-reverse items-end gap-1 wrap-anywhere lg:grid lg:grid-cols-[minmax(0,1fr)_5.5rem] lg:items-center lg:gap-2">
								{n != null ? (
									<Meter
										max={max}
										value={n}
										color={n < 0 ? "var(--destructive)" : metricColor}
									/>
								) : null}
								{mainValue(n)}
							</span>
							<span className="wrap-anywhere">
								<Delta
									change={change}
									format={(n) => (n > 0 ? "+" : "") + measure(n)}
								/>
							</span>
							{showRate ? (
								<span className="hidden sm:block">{rateValue}</span>
							) : null}
							<span className="hidden wrap-anywhere sm:block">
								{perVisitor(r)}
							</span>
						</>
					);
					// The first row can lead the report before a reader selects anything.
					const shortcut = r === top && key === focus ? conversion : null;
					return key ? (
						<Fragment key={key}>
							<ReportLink
								q={q}
								report="acquisition"
								query={select(key)}
								className={cn(
									grid,
									row,
									"min-h-12 max-sm:text-xs",
									shortcut && "rounded-b-none",
								)}
								current={r === top}
								label={`${name(r)} channel, ${quantity(r.metrics.visitors)} visitors, ${mainValue(n)} ${metricLabel(n)}${showRate ? `, ${rateLabel} ${rateValue}` : ""}, ${unitLabel} ${perVisitor(r)}, change in ${by} ${change == null ? "unavailable" : (change > 0 ? "+" : "") + measure(change)}`}
							>
								{body}
							</ReportLink>
							{shortcut ? (
								<div className="flex rounded-b-lg bg-accent/65 px-2 [&>a]:min-h-10">
									<ReportLink
										q={q}
										report="conversion"
										query={shortcut}
										label={`Open Conversion for the ${name(r)} channel`}
									>
										Open Conversion
									</ReportLink>
								</div>
							) : null}
						</Fragment>
					) : (
						<div key={JSON.stringify(r.value)} className={`${grid} ${row}`}>
							{body}
						</div>
					);
				})}
				{paymentNotes}
			</section>
			{earlierPayments}
			<Momentum
				key={outcome}
				days={days}
				series={series}
				selected={from}
				metric={outcomeLabel}
				caption={`${name(top)} · ${quantity(top.metrics.visitors)} visitors${series.length < keys.length ? " · Some daily series are unavailable" : ""}`}
				controls={keys.map((key) => (
					<ReportLink
						key={key}
						report="acquisition"
						q={q}
						query={select(key)}
						className={`${segment} gap-2`}
						current={key === from}
					>
						<Dot channel={key} />
						{CHANNEL_LABELS[key]}
					</ReportLink>
				))}
			/>
			{details && conversion ? (
				<div className="grid gap-4 xl:grid-cols-2">
					<Sources details={details} channelName={name(top)} />
					<section className={panel}>
						<h2 className={title}>Entry pages</h2>
						<p className={note}>{name(top)}</p>
						{!details.entries ? (
							<p role="alert">Entry pages could not be read.</p>
						) : !details.entries.rows.length ? (
							<p className={note}>No entry pages in this channel.</p>
						) : (
							<>
								<div className={`${columns} mt-4 ${subtle}`}>
									<span className="text-left">Page</span>
									<span>Visitors</span>
									<span>
										{marked
											? rateLabel
											: outcome === "events"
												? "Events"
												: "Views"}
									</span>
									<span>
										{paid ? `Net ${currency}` : marked ? goalName : "Depth"}
									</span>
								</div>
								{details.entries.rows.map((r) => (
									<div
										key={JSON.stringify(r.value)}
										className={`${columns} border-b py-3 text-sm`}
									>
										<span className="min-w-0 text-left">
											<VisitorText value={r.value ?? "Unknown"} />
										</span>
										<span>{quantity(r.metrics.visitors)}</span>
										<span>
											{marked
												? rate(r.conversions?.rate)
												: quantity(pages(r) ?? r.metrics.events)}
										</span>
										<span>
											{paid
												? money(credits(r))
												: marked
													? quantity(goals(r))
													: perVisitor(r)}
										</span>
									</div>
								))}
								{details.entries.has_more ? (
									<p className={subtle}>Top 10 entry pages by visitors.</p>
								) : null}
							</>
						)}
						<div className={`${line} mt-4`}>
							<ReportLink q={q} report="conversion" query={conversion}>
								Inspect in Conversion
							</ReportLink>
							{from === "search" ? (
								<ReportLink q={q} report="search" query={new URLSearchParams()}>
									Google Search · Pacific dates
								</ReportLink>
							) : null}
						</div>
					</section>
				</div>
			) : (
				<Message title="Entry pages">
					{from
						? "Remove a filter to inspect sources and entry pages."
						: "Choose a known channel to inspect sources and entry pages."}
				</Message>
			)}
			{customers}
			{current.country_lookup ? (
				<Country lookup={current.country_lookup} />
			) : null}
		</>
	);
}

const columns =
	"grid grid-cols-[1.4fr_.8fr_.8fr_1fr] items-center gap-2 text-right wrap-anywhere tabular-nums";
function Sources({
	details,
	channelName,
}: {
	details: NonNullable<Awaited<ReturnType<typeof channelDetails>>>;
	channelName: string;
}) {
	const { cohort, campaigns, now, prior } = details;
	const changes = now ? sourceChanges(now, prior) : [];
	const label = campaigns ? "campaign" : "source";
	return (
		<section className={panel}>
			<h2 className={title}>
				{channelName} {label}s
			</h2>
			<p className={note}>Visitors vs {period(cohort.prior)}</p>
			{!now ? (
				<p role="alert">Could not read {label}s.</p>
			) : !changes.length ? (
				<p className={note}>No {label}s recorded.</p>
			) : (
				<>
					<div className={`${columns} mt-4 ${subtle}`}>
						<span className="text-left">
							{campaigns ? "Campaign" : "Source"}
						</span>
						<span>Prior</span>
						<span>Now</span>
						<span>Change</span>
					</div>
					{changes.slice(0, 10).map((r) => (
						<div
							key={JSON.stringify(r.value)}
							className={`${columns} border-b py-3 text-sm`}
						>
							<span className="min-w-0 text-left">
								<VisitorText value={r.value ?? "Not recorded"} />
							</span>
							<span>{quantity(r.previous)}</span>
							<span>{quantity(r.current)}</span>
							<Delta change={r.change} />
						</div>
					))}
					{changes.length > 10 || now.has_more || prior?.has_more ? (
						<p className={`${subtle} mt-3`}>
							Up to 10 changes across the top 100 {label}s in each period. A
							dash means no matching count was available.
						</p>
					) : null}
					{!prior ? (
						<p className={note}>Prior {label}s could not be read.</p>
					) : null}
				</>
			)}
		</section>
	);
}

function Customers({
	now,
	previous,
	prior,
}: {
	now: RevenueBreakdown;
	previous: RevenueBreakdown | null;
	prior: string;
}) {
	const rows = [...now.rows].sort((a, b) => b.new_customers - a.new_customers);
	const total = rows.reduce((n, r) => n + r.new_customers, 0);
	const other = now.unexplained.reduce((n, r) => n + r.new_customers, 0);
	const earlier = previous
		? [...previous.rows, ...previous.unexplained].reduce(
				(n, r) => n + r.new_customers,
				0,
			)
		: null;
	const max = rows[0]?.new_customers ?? 0;
	const grid =
		"grid grid-cols-[1.15fr_1fr_.7fr_.8fr] sm:grid-cols-[1fr_1.7fr_.7fr_.7fr_1.2fr] items-center gap-2 text-right tabular-nums wrap-anywhere";
	return (
		<section className={panel}>
			<h2 className={title}>New customers</h2>
			<p className={note}>
				{count(total + other)} first{" "}
				{total + other === 1 ? "purchase" : "purchases"}
				{earlier != null ? ` vs ${count(earlier)}` : ""} · {prior}
			</p>
			<div className={`${grid} mt-4 ${subtle}`}>
				<span className="text-left">Channel</span>
				<span>Customers</span>
				<span>Prior</span>
				<span>Change</span>
				<span className="hidden sm:block">Net / visitor</span>
			</div>
			{rows.map((r) => {
				const before = previous?.rows.find(
					(p) => p.value === r.value,
				)?.new_customers;
				const amount = r.currencies.find(
					(m) => m.currency === now.base_currency,
				);
				const key = channel(r.value);
				return (
					<div
						key={JSON.stringify(r.value)}
						className={`${grid} border-b py-3 text-sm`}
					>
						<span className="flex items-center gap-2 text-left font-medium">
							{key ? (
								<>
									<Dot channel={key} />
									{CHANNEL_LABELS[key]}
								</>
							) : (
								"Unknown"
							)}
						</span>
						<span className="flex items-center justify-end gap-3">
							<Meter
								value={r.new_customers}
								max={max}
								color="var(--chart-bar)"
							/>
							{count(r.new_customers)}
						</span>
						<span>{quantity(before)}</span>
						<Delta change={before == null ? null : r.new_customers - before} />
						<span className="hidden sm:block">
							{amount?.revenue_per_visitor != null
								? formatPerVisitor(
										amount.revenue_per_visitor,
										amount.currency,
										amount.minor_unit_digits,
									)
								: "–"}
						</span>
					</div>
				);
			})}
			{other ? (
				<p className={`${note} mt-3`}>{count(other)} without channel credit</p>
			) : null}
			{!previous ? (
				<p className={note}>Prior customer counts could not be verified.</p>
			) : null}
		</section>
	);
}
