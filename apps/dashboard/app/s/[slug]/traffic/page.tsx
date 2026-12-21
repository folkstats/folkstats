import { notFound } from "next/navigation";
import { Suspense } from "react";
import { TrafficCard } from "@/components/overview/traffic-card";
import { FilterChips } from "@/components/shell/filter-chips";
import { KindSelector } from "@/components/shell/kind-selector";
import { ReportToolbar } from "@/components/shell/report-toolbar";
import {
	KINDS,
	paramsOf,
	parseView,
	selectedKinds,
	shellParams,
} from "@/lib/query-state";
import { siteHref } from "@/lib/site-href";
import { lookupSite } from "@/lib/sites";
import { loadTraffic } from "@/lib/traffic";

export const dynamic = "force-dynamic";

export default async function Traffic({
	params,
	searchParams,
}: {
	params: Promise<{ slug: string }>;
	searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
	const { slug } = await params;
	const lookup = await lookupSite(slug);
	if (lookup.status === "missing") notFound();
	if (lookup.status === "unavailable")
		return <p role="alert">This site could not be looked up.</p>;
	const query = shellParams(paramsOf(await searchParams));
	const view = parseView(query);
	// All traffic is a local default. Visiting this page must not change
	// the default audience when the owner opens another report.
	const kinds = selectedKinds(query, KINDS);
	const traffic = await loadTraffic(lookup.id, view, kinds);
	const { site, timeZone } = lookup;
	return (
		<div className="min-w-0 space-y-4">
			<ReportToolbar
				name={site.name}
				hostname={site.hostnames?.[0]}
				range={view.range}
				zone={timeZone}
				dates={
					traffic
						? `${traffic.data.from} to ${traffic.data.to}. Stored events use the site's time zone. Declared crawler counters use UTC.`
						: null
				}
				count={Number(kinds.length !== KINDS.length)}
			>
				<KindSelector
					pathname={siteHref(slug, "traffic")}
					params={query}
					kinds={kinds}
					defaults={lookup.defaultKinds}
				/>
				{view.filters.length ? (
					<Suspense fallback={null}>
						<FilterChips />
					</Suspense>
				) : null}
			</ReportToolbar>
			{view.filters.length ? (
				<p className="text-sm text-muted-foreground">
					Traffic covers the whole site. Filters are saved for other reports.
				</p>
			) : null}
			<TrafficCard
				report
				privacy={lookup.analyticsMode === "privacy"}
				slug={slug}
				params={query}
				kinds={kinds}
				traffic={traffic}
			/>
		</div>
	);
}
