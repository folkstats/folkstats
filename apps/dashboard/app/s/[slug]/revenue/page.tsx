import { notFound } from "next/navigation";
import { Suspense } from "react";
import { DataCard } from "@/components/data-card";
import { Changes } from "@/components/markers";
import { HeldMoney } from "@/components/revenue/held-money";
import { PurchaseTimeCard } from "@/components/revenue/purchase-time-card";
import { RecentMoneyCard } from "@/components/revenue/recent-money-card";
import { RevenueChartCard } from "@/components/revenue/revenue-chart-card";
import {
	RevenueSwitches,
	TestMoneyBand,
} from "@/components/revenue/revenue-switches";
import { RevenueTableCard } from "@/components/revenue/revenue-table-card";
import { RevenueTotals } from "@/components/revenue/revenue-totals";
import { UnexplainedCard } from "@/components/revenue/unexplained-card";
import { Country } from "@/components/shell/country";
import { FilterChips } from "@/components/shell/filter-chips";
import {
	FilterLimit,
	FilterRecovery,
} from "@/components/shell/filter-recovery";
import { ReportToolbar } from "@/components/shell/report-toolbar";
import { SiteHeading } from "@/components/shell/site-heading";
import { ownerSession } from "@/lib/api/owner";
import { paymentIssueLabel } from "@/lib/api/server";
import { trafficTotals } from "@/lib/overview";
import {
	exceedsFilterLimit,
	kindFilter,
	paramsOf,
	parseFilters,
} from "@/lib/query-state";
import { loadRevenue, revenueBody } from "@/lib/revenue";
import { noMoneyWords } from "@/lib/revenue-present";
import {
	DEFAULT_MODE,
	DEFAULT_TOUCH,
	parseRevenueView,
	revenueScope,
} from "@/lib/revenue-view";
import { siteHref } from "@/lib/site-href";
import { lookupSite } from "@/lib/sites";

export const dynamic = "force-dynamic";

/**
 * A site's Revenue page (#70), where a person sees which source earned the
 * money. It reads the revenue query routes (#65, #285) and the count of the
 * site's revenue rows in each state, through the generated client. The range
 * and the filters are the shell's. The touch, live or test money, the label of
 * the table and its place are this page's, and all of them live in the
 * address. Money is shown per currency and never added across currencies. The
 * three kinds of money no visit explains are always on the page, and under
 * them the list of recent money (#310), paged by the API's cursor. Test money
 * carries a band above every number. The slug is looked up as the Overview
 * looks it up, and a slug that no site has is a real 404.
 */
export default async function RevenuePage({
	params,
	searchParams,
}: {
	params: Promise<{ slug: string }>;
	searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
	const { slug } = await params;
	const lookup = await lookupSite(slug);
	if (lookup.status === "missing") notFound();
	if (lookup.status === "unavailable")
		return (
			<DataCard
				title="Site"
				state={{ kind: "error", message: "This site could not be looked up." }}
				className="max-w-sm"
			/>
		);
	if (lookup.analyticsMode !== "extended")
		return (
			<div className="space-y-4">
				<SiteHeading
					name={lookup.site.name}
					hostname={lookup.site.hostnames?.[0]}
					slug={slug}
				/>
				<p className="text-sm">
					Attributed revenue is unavailable in Privacy mode. See Overview for
					daily sales.
				</p>
			</div>
		);
	const { site } = lookup;
	const query = paramsOf((await searchParams) ?? {});
	if (
		exceedsFilterLimit(
			query,
			Boolean(lookup.defaultKinds || query.has("kinds")),
		)
	)
		return <FilterLimit site={site} />;
	const view = parseRevenueView(query);
	const pathname = siteHref(slug, "revenue");
	const scope = revenueScope(query, lookup.defaultKinds);
	if (scope.unsupported.length) {
		// Only request the traffic window for change comparisons. The
		// attribution snapshot cannot express the requested population.
		const filters = [...parseFilters(query), ...kindFilter(scope.kinds)];
		const response =
			filters.length <= 10
				? await trafficTotals(lookup.id, {
						range: revenueBody(view).range,
						filters,
						metrics: ["visitors"],
						compare: false,
					})
				: null;
		const window = response?.ok ? response.data : null;
		return (
			<div className="space-y-4">
				<ReportToolbar
					name={site.name}
					hostname={site.hostnames?.[0]}
					zone={lookup.timeZone}
					range={view.range}
					dates={null}
					count={filters.length - 1}
				>
					<RevenueSwitches pathname={pathname} params={query} view={view} />
					<Suspense fallback={null}>
						<FilterChips />
					</Suspense>
				</ReportToolbar>
				<FilterRecovery pathname={pathname} {...scope} />
				{window?.country_lookup ? (
					<Country lookup={window.country_lookup} />
				) : null}
				{window ? (
					<Changes
						id={lookup.id}
						csrf={(await ownerSession())?.csrf_token ?? null}
						range={window.range}
						question={{ filters }}
					/>
				) : null}
			</div>
		);
	}
	const revenue = await loadRevenue(lookup.id, view);
	const waiting = Boolean(revenue.held?.length);
	const warnings = [revenue.totals, revenue.series, revenue.breakdown]
		.flatMap((result) => (result.ok ? [result.data.payment_warnings] : []))
		.find((items) => items?.length);
	const range = revenue.totals.ok ? revenue.totals.data.range : null;
	const active =
		view.filters.length +
		Number(view.mode !== DEFAULT_MODE) +
		Number(view.touch !== DEFAULT_TOUCH);
	const touch = view.touch === "first" ? "First touch" : "Last touch";
	return (
		<div className="space-y-6">
			<div className="space-y-2">
				<ReportToolbar
					name={site.name}
					hostname={site.hostnames?.[0]}
					zone={range?.time_zone ?? lookup.timeZone}
					range={view.range}
					dates={
						range
							? range.from_date === range.to_date
								? range.from_date
								: `${range.from_date} to ${range.to_date}`
							: null
					}
					count={active}
				>
					<RevenueSwitches pathname={pathname} params={query} view={view} />
					<Suspense fallback={null}>
						<FilterChips />
					</Suspense>
				</ReportToolbar>
				{view.mode === "test" ? (
					<TestMoneyBand touch={touch} />
				) : (
					<p className="text-sm text-muted-foreground">Live money · {touch}</p>
				)}
				<HeldMoney held={revenue.held} asOf={revenue.freshness?.as_of} />
			</div>
			{revenue.hasMoney === false && revenue.held !== null ? (
				<DataCard
					name={waiting ? "revenue-waiting" : "revenue-none"}
					title={waiting ? "Waiting for payment details" : "No money yet"}
					state={{
						kind: "empty",
						message: waiting
							? "Check for one matching payment in the same currency. A positive refund needs a positive total with tax."
							: noMoneyWords(view.mode),
					}}
					className="max-w-xl"
				/>
			) : (
				<>
					{warnings ? (
						<section
							role="status"
							data-testid="payment-warning"
							className="space-y-1 rounded-lg border border-destructive/50 p-4 text-sm"
						>
							<h2 className="font-medium">Check the payments in this report</h2>
							<ul className="list-inside list-disc">
								{warnings.map(({ issue, rows }) => (
									<li key={issue}>
										{paymentIssueLabel(issue)} ({rows})
									</li>
								))}
							</ul>
							<p>
								Counts cover every page. A row can have multiple issues and
								still counts toward totals. Check Recent money for details.
							</p>
						</section>
					) : null}
					<RevenueTotals totals={revenue.totals} />
					<Changes
						id={lookup.id}
						csrf={(await ownerSession())?.csrf_token ?? null}
						range={range}
						question={{
							filters: revenueBody(view).filters,
							revenue: { mode: view.mode, touch: view.touch },
						}}
					>
						<RevenueChartCard series={revenue.series} />
					</Changes>
					<RevenueTableCard
						pathname={pathname}
						params={query}
						view={view}
						breakdown={revenue.breakdown}
					/>
					<UnexplainedCard
						breakdown={revenue.breakdown}
						filtered={view.filters.length > 0}
					/>
					{revenue.purchaseTime ? (
						<PurchaseTimeCard report={revenue.purchaseTime} />
					) : null}
					<RecentMoneyCard
						slug={slug}
						pathname={pathname}
						params={query}
						view={view}
						rows={revenue.rows}
					/>
				</>
			)}
		</div>
	);
}
