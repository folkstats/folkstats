import { DataCard } from "@/components/data-card";
import { Help } from "@/components/help";
import { Country, CountryCredit } from "@/components/shell/country";
import { TrafficValue } from "@/components/traffic-value";
import type { BreakdownAnswer } from "@/lib/api/server";
import { formatNumber } from "@/lib/format";
import { FAILURE_WORDS, type Loaded, type Overview } from "@/lib/overview";
import { headlineCells } from "@/lib/overview-present";
import type { View } from "@/lib/query-state";
import type { LoadedRevenue, RevenueSeries } from "@/lib/revenue";
import { matches, trafficValue } from "@/lib/traffic-value";
import { AudienceMap } from "./audience-map";
import { ChartCard } from "./chart-card";
import { PrimaryMetrics, SupportingMetrics } from "./metric-row";

function difference(
	current: number,
	previous: number | null | undefined,
	word: string,
) {
	if (previous == null)
		return `${formatNumber(current)} ${word}${current === 1 ? "" : "s"}`;
	const n = current - previous;
	if (n === 0) return `No change in ${word}s`;
	return `${formatNumber(Math.abs(n))} ${n > 0 ? "more" : "fewer"} ${word}${Math.abs(n) === 1 ? "" : "s"}`;
}

export function FounderBrief({
	overview,
	view,
	pathname,
	params,
	signup,
	priorRevenue,
	countries,
	money,
}: {
	overview: Overview;
	view: View;
	pathname: string;
	params: URLSearchParams;
	signup: boolean;
	priorRevenue: RevenueSeries | null;
	countries: Loaded<BreakdownAnswer> | null;
	money: LoadedRevenue<RevenueSeries> | null;
}) {
	const { compare, filters, metric } = view;
	const { headline, chart } = overview;
	const totals = headline.ok ? headline.data : null;
	const cells = headlineCells(overview, filters, compare);
	const fallback = (
		<>
			{!headline.ok ? (
				<DataCard
					title="Overview"
					state={{ kind: "error", message: FAILURE_WORDS[headline.failure] }}
					className="lg:col-span-2"
				/>
			) : null}
			{totals && !overview.empty ? (
				<div className="rounded-2xl border bg-card px-5 pb-4 lg:col-span-2 [&>div]:border-0">
					<SupportingMetrics
						cells={cells}
						selected={metric}
						params={params}
						pathname={pathname}
					/>
				</div>
			) : null}
			<ChartCard
				compare={compare}
				params={params}
				metric={metric}
				filters={filters}
				overview={overview}
			/>
		</>
	);
	// Imported coverage is independent of native geography and payments.
	if (
		!totals ||
		view.history ||
		overview.empty ||
		totals.metrics.visitors == null
	)
		return (
			<>
				{fallback}
				{totals?.country_lookup ? (
					<Country lookup={totals.country_lookup} />
				) : null}
			</>
		);
	const previous = compare ? totals.comparison : null;
	const now = totals.metrics;
	const visitors = totals.metrics.visitors;
	const goals = totals.conversions;
	const map =
		countries?.ok &&
		countries.data.dimension === "country" &&
		matches(totals, countries.data)
			? countries.data
			: null;
	const places =
		map?.rows.flatMap(({ value, metrics }) =>
			value &&
			/^[A-Z]{2}$/.test(value) &&
			metrics.visitors != null &&
			metrics.visitors > 0
				? [{ country: value, visitors: metrics.visitors }]
				: [],
		) ?? [];
	const traffic =
		chart !== "skipped" && chart.ok && matches(totals, chart.data)
			? chart.data
			: null;
	const revenue = money?.ok && matches(totals, money.data) ? money.data : null;
	const model = traffic
		? trafficValue({
				totals,
				traffic,
				revenue,
				compare,
				signup,
				priorRevenue,
			})
		: null;

	const lookup = totals.country_lookup ?? map?.country_lookup;
	const showCoverage = !places.length && (visitors > 0 || !map);
	const requested = params.get("metric");
	const key =
		requested === "goals"
			? "rate"
			: requested === "converted"
				? "goals"
				: requested === "net"
					? "net"
					: metric;
	const selected = model?.metrics.find((m) => m.key === key)?.key ?? "visitors";
	const primary = model?.metrics.slice(0, model.primaryCount) ?? [];
	const supporting = cells.filter(
		(c) => !primary.some((m) => m.key === c.metric),
	);
	const shared = { pathname, params, selected };
	const peak = model?.rows.reduce<(typeof model.rows)[number] | undefined>(
		(top, row) =>
			(row.current.visitors ?? 0) > (top?.current.visitors ?? 0) ? row : top,
		undefined,
	);
	const peakDate =
		peak && traffic?.interval === "day" && traffic.points.length > 1
			? new Intl.DateTimeFormat("en-US", {
					timeZone: "UTC",
					month: "short",
					day: "numeric",
				}).format(Date.parse(peak.label))
			: null;
	const secondChange = goals
		? goals.visitors - (previous?.conversions?.visitors ?? goals.visitors)
		: (now.pageviews ?? 0) -
			(previous?.metrics.pageviews ?? now.pageviews ?? 0);
	const second = goals
		? difference(
				goals.visitors,
				previous?.conversions?.visitors,
				signup ? "signup" : "converted visitor",
			)
		: now.pageviews != null
			? difference(now.pageviews, previous?.metrics.pageviews, "page view")
			: null;

	return (
		<section
			aria-label="Founder brief"
			className="min-w-0 space-y-4 lg:col-span-2"
		>
			<div className="grid items-center gap-x-6 gap-y-3 rounded-2xl bg-gradient-to-r from-accent/65 to-muted/60 p-5 sm:px-7 lg:grid-cols-[1.05fr_1fr]">
				<div className="space-y-3 py-2">
					<h2 className="text-balance text-[1.625rem] leading-tight tracking-[-0.05em] wrap-anywhere sm:text-4xl">
						{difference(visitors, previous?.metrics.visitors, "visitor")}
						{second ? (
							<span
								className={
									secondChange < 0
										? "block text-destructive"
										: secondChange > 0
											? "block text-[var(--positive)]"
											: "block text-accent-foreground"
								}
							>
								{second}
							</span>
						) : null}
					</h2>
					{peak && peakDate ? (
						<p className="text-sm">
							{peakDate} was busiest with{" "}
							<strong>{formatNumber(peak.current.visitors ?? 0)}</strong>{" "}
							{peak.current.visitors === 1 ? "visitor" : "visitors"}.
						</p>
					) : null}
				</div>
				{places.length ? (
					<AudienceMap rows={places} more={map?.has_more ?? false} />
				) : showCoverage ? (
					<CountryCoverage data={map} lookup={lookup} visitors={visitors} />
				) : null}
			</div>

			{model ? (
				<TrafficValue
					model={model}
					unavailable={!!money && !money.ok}
					overview={{
						selected,
						primary: (
							<PrimaryMetrics
								{...shared}
								cells={cells}
								metrics={primary}
								compare={compare}
							/>
						),
						supporting: <SupportingMetrics {...shared} cells={supporting} />,
					}}
				/>
			) : (
				fallback
			)}
			{lookup && !showCoverage ? <Country lookup={lookup} /> : null}
		</section>
	);
}

function CountryCoverage({
	data,
	lookup,
	visitors,
}: {
	data: BreakdownAnswer | null;
	lookup: BreakdownAnswer["country_lookup"];
	visitors: number;
}) {
	const gaps = data?.rows.filter(
		({ value, metrics }) =>
			(value === null || value === "unknown") && (metrics.visitors ?? 0) > 0,
	);
	const onlyGap =
		!data?.has_more &&
		data?.rows.length === 1 &&
		gaps?.[0]?.metrics.visitors === visitors
			? gaps[0]
			: null;
	return (
		<section
			aria-label="Country coverage"
			className="min-w-0 space-y-1 text-sm"
		>
			{onlyGap ? (
				<p>
					No country {onlyGap.value === "unknown" ? "match" : "lookup"} for{" "}
					{formatNumber(visitors)} {visitors === 1 ? "visitor" : "visitors"}.
				</p>
			) : data ? (
				<p>No countries recorded for this period.</p>
			) : (
				<p role="status">Country data unavailable. Refresh to try again.</p>
			)}
			{!onlyGap && gaps?.length ? (
				<dl className="flex flex-wrap gap-x-4 gap-y-1">
					{gaps.map(({ value, metrics }) => (
						<div key={value} className="flex gap-1">
							<dt className="text-muted-foreground">
								{value === "unknown" ? "Lookup without a match" : "No lookup"}
							</dt>
							<dd className="font-medium tabular-nums">
								{formatNumber(metrics.visitors ?? 0)}
							</dd>
						</div>
					))}
				</dl>
			) : null}
			{lookup?.status === "unconfigured" ? (
				<div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
					<span className="inline-flex items-center gap-1">
						Country lookup is off
						<Help label="country lookup">
							Location data requires lookup when a visit starts. Older sessions
							keep their recorded country.
						</Help>
					</span>
					<CountryCredit />
				</div>
			) : lookup ? (
				<Country lookup={lookup} />
			) : null}
		</section>
	);
}
