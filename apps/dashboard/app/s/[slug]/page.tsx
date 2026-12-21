import { notFound } from "next/navigation";
import { DataCard } from "@/components/data-card";
import { Changes } from "@/components/markers";
import { Audience } from "@/components/overview/audience";
import { BreakdownCard } from "@/components/overview/breakdown-card";
import { CompareToggle } from "@/components/overview/compare-toggle";
import { DailySalesCard } from "@/components/overview/daily-sales";
import { detailSlots } from "@/components/overview/details";
import { FounderBrief } from "@/components/overview/founder-brief";
import {
	CoverageLine,
	HistorySelector,
} from "@/components/overview/history-selector";
import { TrafficCard } from "@/components/overview/traffic-card";
import {
	FilterLimit,
	FilterRecovery,
} from "@/components/shell/filter-recovery";
import { KindSelector } from "@/components/shell/kind-selector";
import { ReportToolbar } from "@/components/shell/report-toolbar";
import { ownerSession } from "@/lib/api/owner";
import { loadDailySales } from "@/lib/daily-sales";
import {
	loadOverview,
	needsSetup,
	overviewCountries,
	signupGoal,
} from "@/lib/overview";
import { rangeWords } from "@/lib/overview-present";
import {
	exceedsFilterLimit,
	kindFilter,
	PAGE_TABS,
	paramsOf,
	parseView,
	SOURCE_TABS,
	selectedKinds,
} from "@/lib/query-state";
import { overviewRevenue } from "@/lib/revenue";
import { parseRevenueView, revenueScope } from "@/lib/revenue-view";
import { siteHref } from "@/lib/site-href";
import { lookupSite } from "@/lib/sites";
import { loadTraffic } from "@/lib/traffic";

export const dynamic = "force-dynamic";

/**
 * A site's address, its Overview (#33). The slug and the whole view come from
 * the address, so both are text from a stranger. The slug is checked against
 * the server's rule, looked up through the client, and
 * a slug that is malformed or that no site has is a real 404. The view, which
 * is the range, the metric of the chart, the tab of each card and the
 * filters, is read from the query string by `parseView`, and whatever does not
 * fit is dropped. The page asks the query API through the generated client,
 * and a question that fails gives its own card an error while the rest of the
 * page renders. When the site cannot be looked up the page says so and does
 * not call the site empty.
 */
export default async function SitePage({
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
	const { site } = lookup;
	const query = paramsOf((await searchParams) ?? {});
	// Retire the view and panel selectors without changing the report's
	// dates, filters, metric or explicit table links.
	query.delete("view");
	query.delete("detail");
	const privacy = lookup.analyticsMode === "privacy";
	if (privacy && query.get("sources") === "campaign") query.delete("sources");
	const view = parseView(query);
	const kinds = selectedKinds(query, lookup.defaultKinds);
	// The standard native mode uses the site's defaults. Historical
	// reads use the two sources' own rules unless a kind is explicit.
	const useKind =
		query.has("kinds") || (!view.history && Boolean(lookup.defaultKinds));
	const scope = revenueScope(query, lookup.defaultKinds);
	if (exceedsFilterLimit(query, useKind)) return <FilterLimit site={site} />;
	if (useKind) view.kinds = kinds;

	// Only explicit table links, pins and historical reports need the raw rankings.
	const rankings =
		!!view.history ||
		query.get("sources") === view.sourceTab.value ||
		query.get("pages") === view.pageTab.value ||
		!!view.sourcesOffset ||
		!!view.pagesOffset;
	const [overview, sales] = await Promise.all([
		loadOverview(lookup.id, view, rankings),
		privacy ? loadDailySales(lookup.id, view) : null,
	]);
	const traffic =
		!view.history &&
		view.kinds &&
		(overview.freshness?.state !== "never" || kinds.includes("crawler"))
			? await loadTraffic(lookup.id, view, kinds)
			: undefined;
	const changes = {
		id: lookup.id,
		range: overview.headline.ok ? overview.headline.data.range : null,
		csrf: (await ownerSession())?.csrf_token ?? null,
		question: {
			filters: [...view.filters, ...kindFilter(view.kinds)],
			...(view.history ? { history: view.history } : {}),
		},
	};
	const pathname = siteHref(slug);
	const setup = needsSetup(view, overview);
	const headline = overview.headline.ok ? overview.headline.data : null;
	// Keep native enrichments out of imported reports. Use the exact
	// local dates returned by totals, even if a preset rolls over at midnight.
	const native =
		!view.history &&
		!setup &&
		!overview.empty &&
		headline &&
		headline.metrics.visitors != null
			? headline
			: null;
	const dates = native
		? {
				kind: "dates" as const,
				from: native.range.from_date,
				to: native.range.to_date,
			}
		: view.range;

	const [countries, money] = native
		? await Promise.all([
				overviewCountries(lookup.id, { ...view, range: dates }),
				!privacy && !scope.unsupported.length
					? overviewRevenue(lookup.id, {
							...parseRevenueView(query),
							range: dates,
							mode: "live",
							touch: "first",
						})
					: null,
			])
		: [null, null];
	const previous = view.compare ? native?.comparison : null;
	const [priorMoney, signup] = await Promise.all([
		previous && money?.ok
			? overviewRevenue(lookup.id, {
					...parseRevenueView(query),
					range: {
						kind: "dates",
						from: previous.range.from_date,
						to: previous.range.to_date,
					},
					mode: "live",
					touch: "first",
				})
			: null,
		native?.conversions ? signupGoal(lookup.id) : false,
	]);
	const tables = rankings ? (
		<>
			<BreakdownCard
				privacy={privacy}
				card="sources"
				title="Sources"
				tabs={
					privacy
						? SOURCE_TABS.filter((tab) => tab.value !== "campaign")
						: SOURCE_TABS
				}
				active={view.sourceTab}
				offset={view.sourcesOffset}
				pathname={pathname}
				params={query}
				answer={overview.sources}
				empty={overview.empty}
			/>
			<BreakdownCard
				privacy={privacy}
				card="pages"
				title="Pages"
				tabs={PAGE_TABS}
				active={view.pageTab}
				offset={view.pagesOffset}
				pathname={pathname}
				params={query}
				answer={overview.pages}
				empty={overview.empty}
			/>
		</>
	) : null;
	const details = native
		? await detailSlots(
				lookup,
				query,
				view,
				native,
				signup,
				countries,
				money,
				tables,
			)
		: undefined;
	// On historical reports any explicit traffic choice overrides source
	// defaults. In a native report count only a change from the site's default.
	const kindChanged = view.history
		? useKind
		: kinds.join() !==
			selectedKinds(new URLSearchParams(), lookup.defaultKinds).join();
	const defaultCompare = !view.history;
	const active =
		view.filters.length +
		Number(!!view.history) +
		Number(kindChanged) +
		Number(!setup && view.compare !== defaultCompare);
	return (
		<div className="space-y-6">
			<ReportToolbar
				showAudience
				hostname={site.hostnames?.[0]}
				name={site.name}
				zone={
					overview.headline.ok
						? overview.headline.data.range.time_zone
						: lookup.timeZone
				}
				range={!setup || privacy ? view.range : null}
				dates={rangeWords(overview, view.compare)}
				count={active}
			>
				<HistorySelector
					pathname={pathname}
					params={query}
					history={view.history}
				/>
				{!view.history || useKind ? (
					<KindSelector
						defaults={lookup.defaultKinds}
						pathname={pathname}
						params={query}
						kinds={kinds}
					/>
				) : null}
				{!setup ? (
					<CompareToggle
						pathname={pathname}
						query={query.toString()}
						compare={view.compare}
					/>
				) : null}
				{!view.history ? (
					<Audience
						key={query.toString()}
						pathname={pathname}
						query={query.toString()}
					/>
				) : null}
			</ReportToolbar>
			{!view.history && !privacy && scope.unsupported.length > 0 ? (
				<FilterRecovery pathname={pathname} {...scope} />
			) : null}

			{view.history ? (
				<CoverageLine overview={overview} filtered={useKind} />
			) : null}
			{setup ? (
				<>
					<Changes {...changes} />
					<DataCard
						title="Set up"
						state={{
							kind: "empty",
							message: "Add the tracker script to the site and open a page.",
						}}
						className="max-w-md"
					/>
				</>
			) : (
				<div className="grid gap-4 lg:grid-cols-2">
					<Changes {...changes} details={details}>
						<FounderBrief
							overview={overview}
							view={view}
							pathname={pathname}
							params={query}
							signup={signup}
							priorRevenue={priorMoney?.ok ? priorMoney.data : null}
							countries={countries}
							money={money}
						/>
					</Changes>
					{!native && tables}
				</div>
			)}
			{privacy ? <DailySalesCard report={sales} /> : null}
			{traffic !== undefined ? (
				<TrafficCard
					privacy={privacy}
					slug={slug}
					params={query}
					kinds={kinds}
					traffic={traffic}
				/>
			) : null}
		</div>
	);
}
