import { TriangleAlert } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { DataCard } from "@/components/data-card";
import { FilterChips } from "@/components/shell/filter-chips";
import { FilterLimit } from "@/components/shell/filter-recovery";
import { KindSelector } from "@/components/shell/kind-selector";
import { ReportToolbar } from "@/components/shell/report-toolbar";
import { Badge } from "@/components/ui/badge";
import { VisitorText } from "@/components/visitor-text";
import { type BreakdownAnswer, COUNTRY_CREDIT } from "@/lib/api/server";
import { eventsView, loadEvents } from "@/lib/events";
import { formatNumber } from "@/lib/format";
import {
	hrefWith,
	MAX_ROWS,
	PAGE_SIZE,
	paramsOf,
	shellParams,
	withOffset,
} from "@/lib/query-state";
import { siteHref } from "@/lib/site-href";
import { lookupSite } from "@/lib/sites";

export const dynamic = "force-dynamic";

type EventRow = BreakdownAnswer["rows"][number];

function Properties({
	details,
}: {
	details: NonNullable<EventRow["details"]>;
}) {
	if (!details.properties.length) return null;
	return (
		<details className="mt-1 text-sm">
			<summary className="w-fit cursor-pointer rounded-sm text-muted-foreground hover:text-foreground">
				Properties
			</summary>
			<dl className="mt-2 grid gap-3 rounded-xl bg-muted/50 p-3 sm:grid-cols-2 lg:grid-cols-3">
				{details.properties.map((property) => (
					<div key={property.key} className="min-w-0">
						<dt className="flex items-center justify-between gap-2 font-medium">
							<VisitorText value={property.key} />
							<span>{formatNumber(property.count)}</span>
						</dt>
						<dd>
							<ul className="mt-1 space-y-1 text-muted-foreground">
								{property.values.map((item) => (
									<li
										key={item.value}
										className="flex items-center justify-between gap-2"
									>
										<VisitorText value={item.value} />
										<span>{formatNumber(item.count)}</span>
									</li>
								))}
							</ul>
						</dd>
					</div>
				))}
			</dl>
		</details>
	);
}

const columns =
	"grid grid-cols-[minmax(0,1fr)_minmax(3rem,15%)_minmax(3rem,15%)] items-center gap-2";
const number = (n: number | null | undefined) =>
	n == null ? "—" : formatNumber(n);

function EventsList({
	data,
	extended,
}: {
	data: BreakdownAnswer;
	extended: boolean;
}) {
	return (
		<div className="text-sm tabular-nums">
			<div className={`${columns} pb-2 text-xs text-muted-foreground`}>
				<span>Name</span>
				<span className="text-right">Events</span>
				<span className="text-right">{extended ? "Actors" : "Visitors"}</span>
			</div>
			<ul>
				{data.rows.map((row) => (
					<li
						key={row.value}
						data-event-row=""
						className="border-t py-3 last:pb-0"
					>
						<div className={columns}>
							<div className="grid min-w-0 items-center gap-1.5 sm:flex sm:gap-3">
								<VisitorText value={row.value ?? ""} className="font-medium" />
								{row.declared ? (
									<Badge variant="secondary">Declared</Badge>
								) : (
									<Badge variant="outline">
										<TriangleAlert aria-hidden="true" />
										Undeclared
									</Badge>
								)}
							</div>
							<span data-testid="event-count" className="text-right">
								{number(row.metrics.events)}
							</span>
							<span data-testid="event-actors" className="text-right">
								{number(extended ? row.details?.actors : row.metrics.visitors)}
							</span>
						</div>
						{extended && row.details ? (
							<Properties details={row.details} />
						) : null}
					</li>
				))}
			</ul>
		</div>
	);
}

export default async function EventsPage({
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
			/>
		);
	const path = siteHref(slug, "events");
	const query = paramsOf((await searchParams) ?? {});
	const view = eventsView(query, lookup.defaultKinds);
	const extended = lookup.analyticsMode === "extended";
	if (view.limited) return <FilterLimit site={lookup.site} />;
	const result = await loadEvents(lookup.id, extended, view);
	const report = result === "restricted" ? null : result;
	const data = report?.data;
	const loss = report?.loss;
	const range = data?.range;
	const earlier = withOffset(
		shellParams(query),
		"events",
		view.offset - PAGE_SIZE,
	);
	const later = withOffset(
		shellParams(query),
		"events",
		view.offset + PAGE_SIZE,
	);
	return (
		<div className="space-y-6">
			<ReportToolbar
				hostname={lookup.site.hostnames?.[0]}
				name={lookup.site.name}
				zone={range?.time_zone ?? lookup.timeZone}
				range={view.range}
				dates={
					range
						? `${range.from_date} to ${range.to_date} in ${range.time_zone} time.`
						: null
				}
				count={view.count}
			>
				<KindSelector
					defaults={lookup.defaultKinds}
					pathname={path}
					params={query}
					kinds={view.kinds}
				/>
				<Suspense fallback={null}>
					<FilterChips />
				</Suspense>
			</ReportToolbar>
			{report && (!loss?.complete || loss.count > 0) ? (
				<p role="status" className="text-sm">
					{loss?.count
						? `${formatNumber(loss.count)} ${loss.count === 1 ? "event" : "events"} dropped at the name limit across the site for these UTC dates.`
						: null}
					{!loss?.complete ? " Name limit counts may be incomplete." : null}
				</p>
			) : null}
			<DataCard
				title="Events"
				help={
					extended
						? "Custom events received in this period. Declared names appear in the current tracking plan. Actors count accounts and unlinked visitor IDs. Events with neither add no actor. Properties show the ten most frequent keys and up to five values each."
						: "Privacy shows declared public events and distinct visitor IDs. A visitor can count again on a different day. Property details are hidden."
				}
				state={
					!data
						? {
								kind: "error",
								message:
									result === "restricted"
										? "Privacy allows only public labels and exact filters. Check the current tracking plan."
										: "Events could not be loaded. Try again.",
							}
						: !data.rows.length
							? {
									kind: "empty",
									message: view.offset
										? "No events on this page."
										: "No custom events match this view.",
								}
							: { kind: "ready" }
				}
			>
				{data ? <EventsList data={data} extended={extended} /> : null}
			</DataCard>
			{data?.country_lookup ? (
				<p className="text-xs text-muted-foreground">
					{data.country_lookup.status === "unconfigured"
						? "Country lookup is off."
						: data.country_lookup.status === "stale"
							? "The country file is out of date."
							: "Countries are estimates."}{" "}
					<a
						href={COUNTRY_CREDIT}
						rel="noreferrer"
						className="underline underline-offset-4"
					>
						IP Geolocation by DB-IP
					</a>
				</p>
			) : null}
			{view.offset > 0 || data?.has_more ? (
				<nav
					aria-label="Event pages"
					className="flex items-center justify-between text-sm"
				>
					{view.offset > 0 ? (
						<Link href={hrefWith(path, earlier)}>Previous</Link>
					) : (
						<span />
					)}
					{data?.has_more ? (
						<Link href={hrefWith(path, later)}>More</Link>
					) : null}
					{view.offset + PAGE_SIZE === MAX_ROWS &&
					data?.rows.length === PAGE_SIZE ? (
						<span>Showing the first {formatNumber(MAX_ROWS)} names.</span>
					) : null}
				</nav>
			) : null}
		</div>
	);
}
