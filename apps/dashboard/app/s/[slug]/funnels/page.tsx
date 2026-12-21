import { ChevronRight, Plus } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { DataCard } from "@/components/data-card";
import { FunnelEditor } from "@/components/funnel-editor";
import { FunnelProgress } from "@/components/funnel-progress";
import { Help } from "@/components/help";
import { Country } from "@/components/shell/country";
import { FilterChips } from "@/components/shell/filter-chips";
import { KindSelector } from "@/components/shell/kind-selector";
import { ReportToolbar } from "@/components/shell/report-toolbar";
import { SiteHeading } from "@/components/shell/site-heading";
import { buttonVariants } from "@/components/ui/button";
import { INLINE_MAX, VisitorText } from "@/components/visitor-text";
import { ownerSession } from "@/lib/api/owner";
import type { Funnel, FunnelResult } from "@/lib/api/server";
import { awaitingFirstEvent } from "@/lib/freshness";
import { purposes } from "@/lib/funnel-draft";
import {
	editorDefinition,
	type FunnelView,
	funnelView,
	listFunnels,
	readFunnel,
} from "@/lib/funnels";
import { hrefWith, paramsOf, selectedKinds } from "@/lib/query-state";
import { siteHref } from "@/lib/site-href";
import { lookupSite } from "@/lib/sites";

export const dynamic = "force-dynamic";
const smallLink = "text-sm underline underline-offset-4";
const tab =
	"rounded-md px-2.5 py-1.5 text-sm text-muted-foreground hover:text-foreground aria-[current=true]:bg-accent aria-[current=true]:text-foreground";

function Ownership({ funnel }: { funnel: Funnel }) {
	return (
		<span className="text-xs text-muted-foreground">
			{funnel.purpose && <>{purposes[funnel.purpose]} · </>}
			{funnel.managed_by === "config"
				? "Managed by metrics.config.json · Read-only"
				: "Managed in the dashboard"}
		</span>
	);
}
function Notice({ message }: { message: string }) {
	return <DataCard title="Funnels" state={{ kind: "error", message }} />;
}
function Listing({
	data,
	path,
	view,
	primarySlug,
	canCreate,
}: {
	data: Awaited<ReturnType<typeof listFunnels>>;
	path: string;
	view: FunnelView;
	primarySlug?: string;
	canCreate: boolean;
}) {
	if (typeof data === "string") return <Notice message={data} />;
	const create = view.listParams(view.after);
	create.set("new", "1");
	return (
		<>
			<div className="flex items-center justify-between gap-2">
				<h2 className="text-xl font-semibold tracking-tight">Funnels</h2>
				{canCreate && (
					<Link
						className={buttonVariants({ size: "sm" })}
						href={hrefWith(path, create)}
						prefetch={false}
					>
						<Plus aria-hidden="true" />
						New funnel
					</Link>
				)}
			</div>
			{data.funnels.length === 0 ? (
				<div className="space-y-2 rounded-xl border border-dashed bg-card p-5 text-sm">
					<p className="text-muted-foreground">
						{view.after ? "No more funnels on this page." : "No funnels yet."}
					</p>
					{!view.after ? (
						<details>
							<summary className="w-fit cursor-pointer font-medium">
								Set up from a file
							</summary>
							<p className="mt-2 max-w-prose text-muted-foreground">
								Add a funnel to the funnels list in metrics.config.json. Give it
								a slug, a name and two to eight steps. Use a page path or
								declared event for each step. Review the plan before running
								folkstats apply.
							</p>
						</details>
					) : null}
				</div>
			) : (
				<ul className="divide-y rounded-xl border bg-card">
					{data.funnels.map((funnel, i) => (
						<li
							key={funnel.slug}
							className="relative flex min-w-0 items-center gap-4 p-4"
						>
							<Link
								prefetch={false}
								aria-labelledby={`name-${i}`}
								href={hrefWith(path, view.detailParams(funnel.slug))}
								className="absolute inset-0 rounded-xl hover:bg-muted/40"
							/>
							<div className="pointer-events-none relative min-w-0 flex-1 space-y-1">
								<h3 id={`name-${i}`} className="text-base font-medium">
									<VisitorText
										value={funnel.name}
										className={
											funnel.name.length > INLINE_MAX
												? "pointer-events-auto"
												: undefined
										}
									/>
								</h3>
								<p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
									{primarySlug === funnel.slug && (
										<span className="rounded bg-accent px-1.5 py-0.5 font-medium text-accent-foreground">
											Primary
										</span>
									)}
									<VisitorText value={funnel.slug} />
									<span>{funnel.steps.length} steps</span>
									<Ownership funnel={funnel} />
								</p>
							</div>
							<ChevronRight
								className="pointer-events-none size-4 text-muted-foreground"
								aria-hidden="true"
							/>
						</li>
					))}
				</ul>
			)}
			<nav aria-label="Funnel pages" className="flex gap-4">
				{view.after ? (
					<Link className={smallLink} href={hrefWith(path, view.listParams())}>
						First page
					</Link>
				) : null}
				{data.next_after ? (
					<Link
						className={smallLink}
						href={hrefWith(path, view.listParams(data.next_after))}
					>
						More funnels
					</Link>
				) : null}
			</nav>
		</>
	);
}

function Results({
	definition,
	result,
	path,
	view,
}: {
	definition: Funnel;
	result: FunnelResult;
	path: string;
	view: FunnelView;
}) {
	const needsEvent = awaitingFirstEvent(result.freshness);
	const unit = result.counting_unit === "session" ? "Sessions" : "Actors";
	const country = result.dimension === "country";
	const group = view.choices.find(
		([dimension]) => dimension === result.dimension,
	)?.[1];
	return (
		<>
			<div className="space-y-2">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div className="flex min-w-0 max-w-full items-center gap-1">
						<h2 className="min-w-0 text-xl font-semibold tracking-tight">
							<VisitorText value={definition.name} />
						</h2>
						<Help label="Funnel progress">
							{unit === "Sessions"
								? "Each session starts a separate funnel."
								: "An actor is a linked account or an unlinked visitor ID."}{" "}
							All steps must fit within the entry window and selected dates.
							Filters and groups use the first step. Traffic kinds apply
							throughout. Conversion and drop compare each step with the one
							before it.
						</Help>
					</div>
					<Ownership funnel={definition} />
				</div>
				<p className="text-sm text-muted-foreground">
					{definition.window_days}-day window
					{group ? ` · Grouped by ${group}` : null}
				</p>
				{country || result.country_lookup ? (
					<Country lookup={result.country_lookup} />
				) : null}
			</div>
			{(needsEvent || !result.steps[0]?.actors) && (
				<ol
					aria-label="Saved steps"
					className="list-inside list-decimal space-y-2 text-sm"
				>
					{definition.steps.map((step, i) => (
						<li
							// biome-ignore lint/suspicious/noArrayIndexKey: The same step can be used more than once.
							key={i}
						>
							<VisitorText value={"event" in step ? step.event : step.path} />
						</li>
					))}
				</ol>
			)}
			{needsEvent ? (
				<DataCard
					title="Waiting for data"
					state={{
						kind: "empty",
						message: "Send the first event to see progress here.",
					}}
				/>
			) : !result.steps[0]?.actors ? (
				<DataCard
					title="Progress"
					state={{ kind: "empty", message: "No entries in this range." }}
				/>
			) : !result.dimension ? (
				<FunnelProgress definition={definition} unit={unit} counts={result} />
			) : result.rows.length === 0 ? (
				<p className="text-sm">No more groups on this page.</p>
			) : (
				<div className="grid gap-4 lg:grid-cols-2">
					{result.rows.map((row) => (
						<FunnelProgress
							key={JSON.stringify(row.value)}
							definition={definition}
							counts={row}
							unit={unit}
							group={
								row.value === null
									? country
										? "No country recorded"
										: "No value recorded"
									: JSON.stringify(row.value)
							}
						/>
					))}
				</div>
			)}
			{result.dimension && (result.offset > 0 || result.has_more) ? (
				<nav aria-label="Group pages" className="flex gap-4">
					{result.offset > 0 ? (
						<Link
							className={smallLink}
							href={hrefWith(
								path,
								view.detailParams(
									definition.slug,
									result.dimension,
									result.offset - result.limit,
								),
							)}
						>
							Previous groups
						</Link>
					) : null}
					{result.has_more ? (
						<Link
							className={smallLink}
							href={hrefWith(
								path,
								view.detailParams(
									definition.slug,
									result.dimension,
									result.offset + result.limit,
								),
							)}
						>
							Next groups
						</Link>
					) : null}
				</nav>
			) : null}
		</>
	);
}

export default async function Funnels({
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
		return <Notice message="This site could not be looked up." />;
	const query = paramsOf((await searchParams) ?? {});
	const view = funnelView(
		query,
		lookup.analyticsMode === "privacy",
		lookup.defaultKinds,
	);
	const path = siteHref(slug, "funnels");
	const [detail, session] = await Promise.all([
		view.slug !== null ? readFunnel(lookup.id, view) : null,
		ownerSession(),
	]);
	const editor = {
		id: lookup.id,
		siteSlug: slug,
		primarySlug: lookup.primaryFunnel,
		query: view.listParams(view.after).toString(),
		privacy: view.privacy,
	};
	const { site } = lookup;
	if (detail === null)
		return (
			<div className="min-w-0 space-y-5">
				<SiteHeading
					name={site.name}
					hostname={site.hostnames?.[0]}
					slug={slug}
				/>
				{query.get("new") === "1" ? (
					session?.csrf_token ? (
						<FunnelEditor
							key={lookup.id}
							{...editor}
							csrf={session.csrf_token}
						/>
					) : (
						<Notice message="Sign in to create a funnel." />
					)
				) : (
					<>
						{lookup.primaryFunnel && session?.csrf_token ? (
							<FunnelEditor
								key={lookup.id + lookup.primaryFunnel}
								{...editor}
								listOnly
								csrf={session.csrf_token}
							/>
						) : null}
						<Listing
							data={await listFunnels(lookup.id, view.after)}
							path={path}
							view={view}
							primarySlug={lookup.primaryFunnel}
							canCreate={!!session?.csrf_token}
						/>{" "}
					</>
				)}
			</div>
		);
	const definition = typeof detail === "string" ? null : detail.definition;
	const saved =
		definition ??
		(session?.csrf_token ? await editorDefinition(lookup.id, view.slug) : null);
	const content =
		typeof detail === "string" ? (
			<>
				{saved && (
					<div>
						<h2 className="font-semibold">
							<VisitorText value={saved.name} wrap />
						</h2>
						<Ownership funnel={saved} />
					</div>
				)}
				<Notice message={detail} />
			</>
		) : (
			<Results {...detail} path={path} view={view} />
		);
	const range = typeof detail === "string" ? null : detail.result.range;
	const changedKinds =
		view.kinds.join() !==
		selectedKinds(new URLSearchParams(), lookup.defaultKinds).join();
	const active =
		view.filters.length +
		Number(changedKinds) +
		Number(!!definition && !!view.dimension);
	return (
		<div className="min-w-0 space-y-5">
			<ReportToolbar
				name={site.name}
				hostname={site.hostnames?.[0]}
				zone={range?.time_zone ?? lookup.timeZone}
				range={view.dates}
				dates={
					range
						? range.from_date === range.to_date
							? range.from_date
							: `${range.from_date} to ${range.to_date}`
						: null
				}
				count={active}
			>
				{definition ? (
					<nav
						aria-label="Breakdown"
						className="flex flex-wrap items-center gap-1"
					>
						<span className="mr-2 text-sm font-medium text-muted-foreground">
							Break down by
						</span>
						<Link
							prefetch={false}
							className={tab}
							href={hrefWith(path, view.detailParams(definition.slug))}
							aria-current={!view.dimension ? "true" : undefined}
						>
							None
						</Link>
						{view.choices.map(([dimension, label]) => (
							<Link
								key={dimension}
								prefetch={false}
								className={tab}
								aria-current={dimension === view.dimension ? "true" : undefined}
								href={hrefWith(
									path,
									view.detailParams(definition.slug, dimension),
								)}
							>
								{label}
							</Link>
						))}
					</nav>
				) : null}
				<KindSelector
					kinds={view.kinds}
					pathname={path}
					params={query}
					defaults={lookup.defaultKinds}
				/>
				<Suspense fallback={null}>
					<FilterChips />
				</Suspense>
			</ReportToolbar>
			<Link
				className={`inline-block ${smallLink}`}
				href={hrefWith(path, view.listParams(view.after))}
			>
				All funnels
			</Link>
			{saved && session?.csrf_token ? (
				<FunnelEditor
					key={lookup.id + saved.slug}
					{...editor}
					csrf={session.csrf_token}
					definition={saved}
				>
					{content}
				</FunnelEditor>
			) : (
				content
			)}
		</div>
	);
}
