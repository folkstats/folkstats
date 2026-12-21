import { notFound } from "next/navigation";
import { Suspense } from "react";
import { DataCard } from "@/components/data-card";
import { Help } from "@/components/help";
import { Country } from "@/components/shell/country";
import { FilterChips } from "@/components/shell/filter-chips";
import { FilterLimit } from "@/components/shell/filter-recovery";
import { KindSelector } from "@/components/shell/kind-selector";
import { ReportToolbar } from "@/components/shell/report-toolbar";
import { SiteHeading } from "@/components/shell/site-heading";
import { VisitorsCard } from "@/components/visitors/visitors-card";
import { awaitingFirstEvent } from "@/lib/freshness";
import {
	exceedsFilterLimit,
	FILTER_DIMENSION_LABELS,
	paramsOf,
	selectedKinds,
} from "@/lib/query-state";
import { siteHref } from "@/lib/site-href";
import { lookupSite } from "@/lib/sites";
import { loadVisitors } from "@/lib/visitors";
import { parseVisitorsView } from "@/lib/visitors-view";

export const dynamic = "force-dynamic";

/**
 * A site's Visitors page (#78), the table of the actors list (#68). It asks
 * one route, `POST /v1/sites/{id}/query/actors`, through the generated client,
 * and uses the response for first-event setup. The range and the filters
 * are the shell's, the sort and the cursor are this page's, and all of them
 * live in the address, so a reload or a shared link gives the same rows. The
 * slug is looked up as the Overview looks it up, and a slug that no site has
 * is a real 404.
 */
export default async function VisitorsPage({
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
	const hostname = site.hostnames?.[0];
	if (lookup.analyticsMode !== "extended")
		return (
			<div className="space-y-4">
				<SiteHeading hostname={hostname} name={site.name} slug={slug} />
				<p className="text-sm">
					Individual visitors are unavailable in Privacy mode.
				</p>
			</div>
		);
	const pathname = siteHref(slug, "visitors");
	const query = paramsOf((await searchParams) ?? {});
	const view = parseVisitorsView(query);
	const kinds = selectedKinds(query, lookup.defaultKinds);
	const useKind = Boolean(lookup.defaultKinds || query.has("kinds"));
	if (exceedsFilterLimit(query, useKind)) return <FilterLimit site={site} />;
	if (useKind) view.kinds = kinds;

	const loaded = await loadVisitors(lookup.id, view);
	const needsEvent = loaded.ok && awaitingFirstEvent(loaded.data.freshness);
	const range = loaded.ok ? loaded.data.range : null;
	const dates =
		range &&
		(range.from_date === range.to_date
			? range.from_date
			: `${range.from_date} to ${range.to_date}`);
	const kindChanged =
		kinds.join() !==
		selectedKinds(new URLSearchParams(), lookup.defaultKinds).join();
	const leftOut = [
		...new Set(view.leftOut.map((f) => FILTER_DIMENSION_LABELS[f.dimension])),
	];
	return (
		<div className="space-y-6">
			{loaded.ok && loaded.data.country_lookup ? (
				<Country lookup={loaded.data.country_lookup} />
			) : null}
			{needsEvent ? (
				<SiteHeading hostname={hostname} name={site.name} slug={slug} />
			) : (
				<ReportToolbar
					hostname={hostname}
					name={site.name}
					zone={range?.time_zone ?? lookup.timeZone}
					range={view.range}
					dates={range ? `${dates} in ${range.time_zone} time.` : null}
					count={view.filters.length + Number(kindChanged)}
				>
					<KindSelector
						defaults={lookup.defaultKinds}
						pathname={pathname}
						params={query}
						kinds={kinds}
					/>
					<Suspense fallback={null}>
						<FilterChips />
					</Suspense>
				</ReportToolbar>
			)}
			{needsEvent ? (
				<DataCard
					title="Set up"
					state={{
						kind: "empty",
						message: "Add the tracker script to the site and open a page.",
					}}
					className="max-w-md"
				/>
			) : (
				<>
					{leftOut.length > 0 ? (
						<p data-testid="filters-left-out" role="status" className="text-sm">
							{leftOut.length === 1
								? `The filter on ${leftOut[0]} is not used here.`
								: `The filters on ${leftOut.slice(0, -1).join(", ")} and ${leftOut[leftOut.length - 1]} are not used here.`}{" "}
							<Help label="visitor filters">
								This list is filtered by where a visit came from and where it
								landed.
							</Help>
						</p>
					) : null}
					<VisitorsCard
						slug={slug}
						pathname={pathname}
						params={query}
						view={view}
						loaded={loaded}
					/>
				</>
			)}
		</div>
	);
}
