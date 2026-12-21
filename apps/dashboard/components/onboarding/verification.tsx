import { CircleCheck, CircleDashed, TriangleAlert } from "lucide-react";
import { DataCard } from "@/components/data-card";
import { serverApi } from "@/lib/api/owner";
import type { ApiClient, TotalsAnswer } from "@/lib/api/server";
import { formatInZone, formatNumber } from "@/lib/format";
import { funnelView, listFunnels, readFunnel } from "@/lib/funnels";
import { type Kind, kindFilter } from "@/lib/query-state";

type Site = {
	id: string;
	slug: string;
	timeZone: string;
	hostnames: string[];
	privacy: boolean;
};

const kinds: Kind[] = ["person", "agent", "bot"];

function today(
	{ range, freshness }: Pick<TotalsAnswer, "range" | "freshness">,
	zone: string,
) {
	const day = formatInZone(freshness.as_of, zone)?.slice(0, 10);
	return (
		day &&
		range.time_zone === zone &&
		range.from_date === day &&
		range.to_date === day
	);
}

function count(value: number | null | undefined): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

async function totals(api: ApiClient, { id, timeZone }: Site) {
	const { data } = await api.POST("/v1/sites/{id}/query/totals", {
		params: { path: { id } },
		body: {
			metrics: ["pageviews", "events"],
			range: { preset: "today" },
			filters: kindFilter(kinds),
			compare: false,
		},
	});
	if (!data || data.site_id !== id || !today(data, timeZone)) return null;
	// Native events have exactly two types. The events metric includes page views.
	const { pageviews, events } = data.metrics;
	if (!count(pageviews) || !count(events) || events < pageviews) return null;
	return { pageviews, custom: events - pageviews };
}

async function browserActivity(api: ApiClient, id: string) {
	const { data } = await api.GET("/v1/sites/{id}/hostnames", {
		params: { path: { id } },
	});
	return data?.site_id === id ? data.hostnames : null;
}

const hostLabels = {
	stored: { icon: CircleCheck, text: "Browser event stored" },
	never: { icon: CircleDashed, text: "Waiting for a browser event" },
	unknown: { icon: TriangleAlert, text: "Unavailable" },
};

function hostStatus(
	activity: Awaited<ReturnType<typeof browserActivity>>,
	hostname: string,
) {
	const row = activity?.find((item) => item.hostname === hostname);
	if (row?.state === "never" && row.last_event_at === null)
		return { hostname, state: "never" } as const;
	if (
		row?.last_event_at &&
		Number.isFinite(Date.parse(row.last_event_at)) &&
		(row.state === "fresh" || row.state === "stale")
	)
		return { hostname, state: "stored" } as const;
	return { hostname, state: "unknown" } as const;
}

// Bound each check to one saved funnel. readFunnel checks the definition
// revision before and after the query, as well as the site and counting unit.
async function completions({ id, privacy, timeZone }: Site) {
	const index = await listFunnels(id, null);
	if (typeof index === "string") return null;
	const first = index.funnels[0];
	if (!first) return "empty";
	const query = new URLSearchParams({ range: "today", funnel: first.slug });
	const report = await readFunnel(id, funnelView(query, privacy, kinds));
	if (typeof report === "string" || !today(report.result, timeZone))
		return null;
	const final = report.result.steps.at(-1)?.actors;
	if (!count(final)) return null;
	return { slug: first.slug, final };
}

function Metric({
	name,
	label,
	value,
}: {
	name: string;
	label: string;
	value: number | string | undefined;
}) {
	return (
		<div
			data-evidence={name}
			className="flex items-center justify-between gap-2 sm:block"
		>
			<dt className="text-sm text-muted-foreground">{label}</dt>
			<dd
				className={
					typeof value === "number"
						? "text-xl font-semibold tabular-nums"
						: "text-sm"
				}
			>
				{typeof value === "number"
					? formatNumber(value)
					: (value ?? "Unavailable")}
			</dd>
		</div>
	);
}

export async function Verification(site: Site) {
	const api = await serverApi().catch(() => null);
	const [activity, counts, funnel] = api
		? await Promise.all([
				browserActivity(api, site.id).catch(() => null),
				totals(api, site).catch(() => null),
				completions(site).catch(() => null),
			])
		: ([null, null, null] as const);
	const hosts = site.hostnames.map((hostname) =>
		hostStatus(activity, hostname),
	);

	return (
		<DataCard
			name="verification"
			title="Tracking activity"
			className="w-full max-w-3xl gap-3"
			state={{ kind: "ready" }}
			help={
				<>
					A stored browser event can come from any page on that host. Today’s
					totals for {site.slug} include server events and exclude imported data
					and diagnostic tests. Only the first funnel by slug is checked.
				</>
			}
		>
			<div aria-live="polite" className="space-y-4">
				{hosts.map(({ hostname, state }) => {
					const { icon: Icon, text } = hostLabels[state];
					return (
						<div
							key={hostname}
							data-evidence="host"
							className="flex items-start gap-2 text-sm"
						>
							<Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
							<div className="flex min-w-0 flex-1 flex-wrap justify-between gap-x-3 gap-y-1">
								<span className="font-medium [overflow-wrap:anywhere]">
									{hostname}
								</span>
								<span className="text-muted-foreground">{text}</span>
							</div>
						</div>
					);
				})}
				{hosts.some((host) => host.state === "never") && (
					<p className="text-sm text-muted-foreground">
						Open a public page with tracking allowed, then check again.
					</p>
				)}
				<div className="space-y-2">
					<p className="text-xs text-muted-foreground">
						Today in {site.timeZone} · People, agents and bots
					</p>
					<dl className="grid gap-2 sm:grid-cols-3">
						<Metric
							name="pageviews"
							label="Page views"
							value={counts?.pageviews}
						/>
						<Metric
							name="events"
							label="Custom events"
							value={counts?.custom}
						/>
						<Metric
							name="funnel"
							label="Funnel completions"
							value={funnel === "empty" ? "No funnel yet" : funnel?.final}
						/>
					</dl>
					{funnel && funnel !== "empty" && (
						<p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
							Funnel · {funnel.slug}
						</p>
					)}
				</div>
			</div>
		</DataCard>
	);
}
