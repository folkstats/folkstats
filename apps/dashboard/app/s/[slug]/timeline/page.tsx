import { notFound } from "next/navigation";
import { DataCard } from "@/components/data-card";
import { Help } from "@/components/help";
import { TestMoneyBand } from "@/components/revenue/revenue-switches";
import { SiteHeading } from "@/components/shell/site-heading";
import { ActorRights } from "@/components/timeline/actor-rights";
import { TimelineCard, TraitsCard } from "@/components/timeline/timeline-card";
import { TrafficOverride } from "@/components/traffic-override";
import { Badge } from "@/components/ui/badge";
import { VisitorText } from "@/components/visitor-text";
import { ownerSession } from "@/lib/api/owner";
import { awaitingFirstEvent } from "@/lib/freshness";
import { paramsOf } from "@/lib/query-state";
import { siteHref } from "@/lib/site-href";
import { lookupSite } from "@/lib/sites";
import { loadJourney, oneDay } from "@/lib/timeline";
import { parseTimelineView, type TimelineActor } from "@/lib/timeline-view";
import { decisionFor } from "@/lib/traffic";

export const dynamic = "force-dynamic";

/**
 * One actor's timeline (#80), the journey of a user or a visitor (#74). It
 * asks one route, `POST /v1/sites/{id}/query/journey`, through the generated
 * client. The actor and the
 * page are in the address as values of the query, and so is `mode=test`,
 * which shows the actor's test money under the Revenue page's band (#210).
 * An address that names no actor asks nothing and says so. The times are in the site's zone, which the
 * lookup of the site gives, because the journey has no range to name one.
 */
export default async function TimelinePage({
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
					hostname={lookup.site.hostnames?.[0]}
					name={lookup.site.name}
					slug={slug}
				/>
				<p className="text-sm">This timeline is unavailable in Privacy mode.</p>
			</div>
		);
	const { site, timeZone } = lookup;
	const query = paramsOf((await searchParams) ?? {});
	const view = parseTimelineView(query);
	if (view.actor === null) {
		return (
			<div className="space-y-6">
				<SiteHeading
					hostname={site.hostnames?.[0]}
					name={site.name}
					slug={site.slug}
				/>
				<p data-testid="timeline-invalid" className="text-sm">
					This address does not name a user or a visitor. Open one from the
					Visitors page.
				</p>
			</div>
		);
	}
	const loaded = await loadJourney(
		lookup.id,
		view.actor,
		view.after,
		view.mode,
	);
	const csrf = loaded.ok ? ((await ownerSession())?.csrf_token ?? null) : null;
	const decision = csrf ? await decisionFor(lookup.id, view.actor) : undefined;
	const needsEvent = loaded.ok && awaitingFirstEvent(loaded.data.freshness);
	const shared = loaded.ok && loaded.data.shared;
	const day = loaded.ok ? oneDay(loaded.data, view.after, timeZone) : null;
	const traits = loaded.ok ? loaded.data.traits : [];
	return (
		<div className="space-y-6">
			<SiteHeading
				hostname={site.hostnames?.[0]}
				name={site.name}
				slug={site.slug}
			/>
			<ActorRights
				key={JSON.stringify([lookup.id, view.actor])}
				id={lookup.id}
				csrf={csrf}
				actor={view.actor}
				persistent={!!lookup.persistent}
				heading={
					<div className="space-y-2">
						<ActorHeading actor={view.actor} shared={shared} />
						{loaded.ok ? (
							<TrafficOverride
								stopBots={lookup.stopBots === true}
								testMode={view.mode === "test"}
								siteId={lookup.id}
								actor={view.actor}
								csrf={csrf}
								decision={decision}
							/>
						) : null}
						{shared ? (
							<p
								data-testid="shared-note"
								className="text-sm text-muted-foreground"
							>
								Two users signed in under this visitor id. This history may
								include both.
							</p>
						) : null}
						<p
							data-testid={day !== null ? "one-day-note" : undefined}
							className="text-xs text-muted-foreground"
						>
							{day !== null ? (
								<>
									{day} · {timeZone}{" "}
									<Help label="visitor history">
										Signed-in sessions appear on the user's timeline.{" "}
										{lookup.persistent
											? "A visitor cookie can join visits on different days. Shared devices can also join visits from different people."
											: "The visitor ID changes at midnight UTC, so the same person gets a different ID the next day."}
									</Help>
								</>
							) : (
								`Times are in ${timeZone} time.`
							)}
						</p>
					</div>
				}
			>
				{view.mode === "test" ? (
					<div className="space-y-2">
						<TestMoneyBand />
						<p
							data-testid="test-money-sessions-note"
							className="text-sm text-muted-foreground"
						>
							The sessions and events on this timeline are real ones. Only the
							money is test money.
						</p>
					</div>
				) : null}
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
						{traits.length > 0 ? <TraitsCard traits={traits} /> : null}
						<TimelineCard
							pathname={siteHref(slug, "timeline")}
							params={query}
							actor={view.actor}
							after={view.after}
							loaded={loaded}
							timeZone={timeZone}
						/>
					</>
				)}
			</ActorRights>
		</div>
	);
}

/** Who the timeline is of. A user id is text a stranger may have written. */
function ActorHeading({
	actor,
	shared,
}: {
	actor: TimelineActor;
	shared: boolean;
}) {
	return (
		<h2
			data-testid="timeline-actor"
			className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 text-base font-medium"
		>
			{actor.type === "user" ? (
				<>
					<span className="text-muted-foreground">User</span>
					<span className="max-w-full min-w-0">
						<VisitorText value={actor.actor} />
					</span>
				</>
			) : (
				<>
					<span className="text-muted-foreground">Visitor</span>
					<span className="min-w-0 font-mono text-sm break-all">
						{actor.actor}
					</span>
					{shared ? (
						<Badge variant="outline" className="self-center">
							Shared
						</Badge>
					) : null}
				</>
			)}
		</h2>
	);
}
