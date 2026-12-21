import { notFound } from "next/navigation";
import { Audience } from "@/components/overview/audience";
import {
	FilterLimit,
	FilterRecovery,
} from "@/components/shell/filter-recovery";
import { KindSelector } from "@/components/shell/kind-selector";
import { ReportToolbar } from "@/components/shell/report-toolbar";
import { type Question, question } from "@/lib/founder";
import { exceedsFilterLimit, paramsOf } from "@/lib/query-state";
import { siteHref } from "@/lib/site-href";
import { lookupSite } from "@/lib/sites";
import { Message, period } from "./shared";
export type PageProps = {
	params: Promise<{ slug: string }>;
	searchParams: Promise<Record<string, string | string[] | undefined>>;
};
export async function FounderPage({
	params,
	searchParams,
	name,
	Report,
}: PageProps & {
	name: "Acquisition" | "Conversion" | "Changes";
	Report: (props: { q: Question }) => Promise<React.ReactNode>;
}) {
	const { slug } = await params;
	const site = await lookupSite(slug);
	if (site.status === "missing") notFound();
	if (site.status === "unavailable")
		return (
			<Message title={name} error>
				This site could not be looked up.
			</Message>
		);
	const query = paramsOf(await searchParams);
	if (exceedsFilterLimit(query, true)) return <FilterLimit site={site.site} />;
	const q = question(site, query),
		pathname = siteHref(slug, name.toLowerCase());
	const changed = q.kinds.join() !== (site.defaultKinds ?? ["person"]).join();
	const marker = name === "Changes" && !!query.get("marker");
	return (
		<div className="min-w-0 space-y-4">
			<ReportToolbar
				showAudience
				hostname={site.site.hostnames?.[0]}
				name={site.site.name}
				range={
					q.range.kind === "dates" && !query.has("from")
						? { ...q.range, menuLabel: "Last 7 complete days" }
						: q.range
				}
				zone={site.timeZone}
				dates={
					marker
						? "The range selects changes. Each change compares seven complete days on either side."
						: `${period(q.dates)} compared with ${period(q.prior)}.${q.dates.to >= q.today ? " The selected period is incomplete." : ""}`
				}
				count={q.filters.length + Number(changed)}
			>
				<KindSelector
					pathname={pathname}
					params={q.controls}
					kinds={q.kinds}
					defaults={site.defaultKinds}
				/>
				<Audience
					key={q.controls.toString()}
					pathname={pathname}
					query={q.controls.toString()}
				/>
			</ReportToolbar>
			{name !== "Conversion" && !q.privacy && q.scope.unsupported.length > 0 ? (
				<FilterRecovery pathname={pathname} {...q.scope} />
			) : null}
			<Report q={q} />
		</div>
	);
}
