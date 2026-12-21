import type { ReactNode } from "react";
import { Contribution } from "@/components/founder/changes";
import { purposeLabel, StepName } from "@/components/founder/funnel-summary";
import {
	choices,
	line,
	Message,
	Meter,
	note,
	panel,
	ReportLink,
	subtle,
	title,
} from "@/components/founder/shared";
import { VisitorText } from "@/components/visitor-text";
import type { BreakdownAnswer, TotalsAnswer } from "@/lib/api/server";
import { formatNumber as count } from "@/lib/format";
import {
	aligned,
	breakdown,
	chooseFunnel,
	type Question,
	question,
	type Site,
} from "@/lib/founder";
import { funnelView, listFunnels, readFunnel } from "@/lib/funnels";
import { type Loaded, overviewCountries } from "@/lib/overview";
import type { View } from "@/lib/query-state";
import {
	channelRevenue,
	type LoadedRevenue,
	type RevenueSeries,
} from "@/lib/revenue";
import { formatConversion } from "@/lib/revenue-present";
import { parseRevenueView } from "@/lib/revenue-view";
import { matches } from "@/lib/traffic-value";
import { Attribution, Channels, Countries, detailQuery } from "./outcomes";
import type { DetailSlots } from "./report-details";

async function savedFunnel(q: Question) {
	const list = await listFunnels(q.id, null);
	if (typeof list === "string")
		return (
			<Message title="Saved funnels unavailable" error>
				{list}
			</Message>
		);
	const slug = chooseFunnel(list, q.site.primaryFunnel, q.query.get("funnel"));
	if (!slug) {
		if (!list.funnels.length) return;
		return (
			<section className={panel}>
				<h2 className={title}>Choose a primary funnel</h2>
				<p className="my-3 text-sm text-muted-foreground">
					Pick the path you want to follow here, in Conversion and in Changes.
				</p>
				<ReportLink q={q} report="funnels">
					Manage funnels
				</ReportLink>
			</section>
		);
	}
	const params = choices(q.params, { funnel: slug });
	const loaded = await readFunnel(q.id, funnelView(params, q.privacy, q.kinds));
	const failure =
		typeof loaded === "string"
			? loaded
			: "The result did not match the selected site and dates.";
	if (typeof loaded === "string" || !aligned(q, q.dates, loaded.result)) {
		return (
			<Message title="Funnel unavailable" error>
				{failure}{" "}
				<ReportLink q={q} report="funnels">
					Manage funnels
				</ReportLink>
			</Message>
		);
	}
	const { definition, result } = loaded;
	const label = /\bfunnel$/i.test(definition.name)
		? definition.name
		: `${definition.name} funnel`;
	const first = result.steps[0]?.actors ?? 0;
	const largest = result.steps.reduce(
		(top, step, i) =>
			(step.drop_off ?? 0) > top.loss
				? { loss: step.drop_off ?? 0, after: i }
				: top,
		{ loss: 0, after: 0 },
	);
	return (
		<section className={`${panel} flex flex-col gap-5`}>
			<header className={line}>
				<div className="min-w-0">
					<h2 className={title}>
						<VisitorText value={label} wrap />
					</h2>
					<p className={note}>
						{purposeLabel(definition, q)} ·{" "}
						{result.counting_unit === "session" ? "Sessions" : "Actors"} ·{" "}
						{definition.window_days}-day window
					</p>
				</div>
				<ReportLink q={q} report="conversion" query={params}>
					Inspect conversion
				</ReportLink>
			</header>
			<ol className="flex flex-1 flex-col justify-evenly gap-4">
				{result.steps.map((s, i) => {
					const step = definition.steps[i];
					if (!step) return null;
					const percent = i === 0 && first ? 1 : s.conversion;
					return (
						<li
							key={JSON.stringify([definition.slug, i])}
							className="space-y-2 text-sm"
						>
							<div className="grid grid-cols-[auto_1fr_auto_4.5rem] items-center gap-2 tabular-nums">
								<span className="grid size-6 place-items-center rounded-md bg-accent text-xs font-medium text-accent-foreground">
									{i + 1}
								</span>
								<div className="min-w-0">
									<StepName step={step} />
									{step.filters?.length ? (
										<span className={subtle}> · Filtered</span>
									) : null}
								</div>
								<strong>{count(s.actors)}</strong>
								<span className="text-right text-muted-foreground">
									<span className="sr-only">
										{i ? "Share of previous step" : "Share of entrants"}{" "}
									</span>
									{percent == null
										? "–"
										: percent === 1
											? "100%"
											: formatConversion(percent)}
								</span>
							</div>
							<Meter
								value={s.actors}
								max={first}
								color={
									i === 0
										? "var(--chart-line)"
										: i === result.steps.length - 1
											? "var(--chart-bar)"
											: "var(--chart-goal)"
								}
							/>
						</li>
					);
				})}
			</ol>
			<footer className={`${line} border-t pt-4 text-sm tabular-nums`}>
				<strong>
					{result.overall_conversion == null
						? "No entrants in this period"
						: `${formatConversion(result.overall_conversion)} completed`}
				</strong>
				{largest.loss > 0 ? (
					<span className={note}>
						Largest drop · {count(largest.loss)} left after step {largest.after}
					</span>
				) : null}
			</footer>
		</section>
	);
}

// Resolve presets once from the headline's calendar. The founder reports
// otherwise default to seven completed days and Overview includes today.
export async function detailSlots(
	site: Site,
	query: URLSearchParams,
	view: View,
	totals: TotalsAnswer,
	signup: boolean,
	countries: Loaded<BreakdownAnswer> | null,
	money: LoadedRevenue<RevenueSeries> | null,
	rankings: ReactNode,
): Promise<DetailSlots> {
	const { from_date: from, to_date: to } = totals.range;
	const q = question(site, choices(query, { range: null, from, to }));
	const baseline = view.compare ? totals.comparison : null;
	const prior =
		baseline &&
		baseline.range.time_zone === totals.range.time_zone &&
		baseline.range.from_date === q.prior.from &&
		baseline.range.to_date === q.prior.to
			? baseline
			: null;
	const geo =
		countries?.ok &&
		countries.data.dimension === "country" &&
		matches(totals, countries.data)
			? countries.data
			: null;
	const payments =
		q.money &&
		money?.ok &&
		matches(totals, money.data) &&
		money.data.livemode &&
		money.data.touch === "first" &&
		money.data.points.some((p) =>
			p.currencies.some(
				(m) =>
					m.net_revenue ||
					m.gross_revenue ||
					m.refunds ||
					m.disputes ||
					m.disputes_won ||
					m.refunds_reversed,
			),
		);
	const [funnel, channels, revenue] = await Promise.all([
		savedFunnel(q),
		rankings ? null : breakdown(q, q.dates, "channel", q.where, false),
		payments ? channelRevenue(q.id, parseRevenueView(q.params)) : null,
	]);
	const locations = geo?.rows.some(
		(r) => r.value && /^[A-Z]{2}$/.test(r.value),
	);
	const previous =
		prior && locations
			? await overviewCountries(q.id, {
					...view,
					range: { kind: "dates", ...q.prior },
				})
			: null;
	const earlier =
		previous?.ok &&
		previous.data.dimension === "country" &&
		aligned(q, q.prior, previous.data)
			? previous.data
			: null;
	const credited =
		revenue?.ok &&
		revenue.data.dimension === "channel" &&
		revenue.data.livemode &&
		revenue.data.touch === "first" &&
		aligned(q, q.dates, revenue.data)
			? revenue.data
			: null;
	const goals = totals.conversions && prior?.conversions;
	const change =
		prior &&
		(goals ||
			(prior.metrics.pageviews != null && totals.metrics.pageviews != null)) ? (
			<Contribution
				q={q}
				a={prior}
				b={totals}
				label={
					goals ? (signup ? "signups" : "converted visitors") : "page views"
				}
			/>
		) : null;
	const countryPanel = (
		<Countries
			q={q}
			query={query}
			data={geo}
			earlier={earlier}
			visitors={totals.metrics.visitors ?? 0}
		/>
	);
	// Without a saved path, pair the channel table with another table
	// or stack the two shorter summaries beside it.
	let context = (
		<>
			{change}
			{countryPanel}
		</>
	);
	if (!funnel && channels && change) {
		context = locations ? (
			<>
				{countryPanel}
				{change}
			</>
		) : (
			<div className="grid min-w-0 grid-cols-1 gap-4">
				{change}
				{countryPanel}
			</div>
		);
	}
	return {
		funnel,
		rankings: rankings ? (
			<div className="grid gap-4 lg:grid-cols-2">
				<div className="lg:col-span-2">
					<ReportLink
						q={q}
						report=""
						query={detailQuery(query)}
						className="text-sm font-medium text-primary hover:underline"
					>
						Back to channel performance
					</ReportLink>
				</div>
				{rankings}
			</div>
		) : null,
		channels: rankings ? null : (
			<Channels q={q} query={query} data={channels} signup={signup} />
		),
		context,
		attribution: payments ? <Attribution q={q} data={credited} /> : null,
	};
}
