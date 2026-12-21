import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { BarList } from "@/components/charts/bar-list";
import { FunnelBars } from "@/components/charts/funnel-bars";
import { TimeSeriesChart } from "@/components/charts/time-series";
import { DataCard } from "@/components/data-card";
import { ReferrerLink } from "@/components/referrer-link";
import { RevenueTableCard } from "@/components/revenue/revenue-table-card";
import { PageControls } from "@/components/shell/page-controls";
import { Badge } from "@/components/ui/badge";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import { VisitorText } from "@/components/visitor-text";
import { devPagesEnabled } from "@/lib/dev-pages";
import { parseRevenueView } from "@/lib/revenue-view";
import { kitBreakdown, row } from "../revenue-data";
import { dateOf, type Found, loadHostile, PROPERTY_KEY } from "./data";

export const dynamic = "force-dynamic";

type Search = Promise<Record<string, string | string[] | undefined>>;

const first = (values: string[], part: string) =>
	values.find((value) => value.includes(part)) ?? values[0] ?? "(none)";

/**
 * The page title holds one hostile value, set through the metadata the way a
 * real title is, so a test can see that Next.js writes it as text.
 */
export async function generateMetadata({
	searchParams,
}: {
	searchParams: Search;
}): Promise<Metadata> {
	if (!devPagesEnabled(process.env)) return { title: "Not found" };
	const query = await searchParams;
	const from = dateOf(query.from);
	const to = dateOf(query.to);
	const found = from && to ? await loadHostile(from, to) : null;
	const name = found ? first(found.event_name, "script>") : "(none)";
	return { title: `${name} | Hostile text` };
}

/**
 * Every hostile string of the demo data, read through the query API and shown
 * through each component that shows text from visitors: a table, a link, chips,
 * a truncated value, three charts with their axes, legends and tooltips, a bar
 * list and the filter chips. The browser flow of #44 loads it under the
 * policy and counts the violations. It answers only when METRICS_DEV_PAGES is
 * 1, like the kit. The address takes `from` and `to` as dates.
 */
export default async function HostilePage({
	searchParams,
}: {
	searchParams: Search;
}) {
	if (!devPagesEnabled(process.env)) notFound();
	const query = await searchParams;
	const from = dateOf(query.from);
	const to = dateOf(query.to);
	const found = from && to ? await loadHostile(from, to) : null;
	return (
		<div className="space-y-10">
			<h1 className="text-lg font-semibold tracking-tight">Hostile text</h1>
			<PageControls />
			{found === null ? (
				<DataCard
					title="Hostile strings"
					state={{
						kind: "error",
						message:
							"Give from and to as dates, such as ?from=2026-09-02&to=2026-11-30, and run the demo seed first.",
					}}
					className="max-w-xl"
				/>
			) : (
				<Sections found={found} />
			)}
		</div>
	);
}

/**
 * Values with nothing visible in them. Ingest keeps some of these in a
 * property and a field can hold others, so the page has them as fixed data
 * and does not depend on the demo seed.
 */
const BLANKS = [
	"",
	" ",
	"\u200b",
	" ".repeat(500),
	" \u200b\u202e\u2060\u00a0\ufeff\t",
];

function Sections({ found }: { found: Found }) {
	const paths = found.page_path.slice(0, 8);
	const names = [
		first(found.event_name, "script>"),
		first(found.event_name, "javascript:"),
	];
	const rows = paths.map((x, i) => ({
		x,
		[names[0] as string]: 40 + i * 7,
		[names[1] as string]: 25 + i * 11,
	}));
	const series = names.map((label) => ({ key: label, label }));
	const steps = found.event_name
		.slice(0, 4)
		.map((label, i) => ({ label, count: 900 - i * 210 }));
	return (
		<>
			<section className="space-y-3" data-testid="referrers">
				<h2 className="text-sm font-medium text-muted-foreground">Referrers</h2>
				<Table>
					<TableHeader>
						<TableRow>
							<TableHead>Referrer</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{found.referrer_host.map((value, i) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: values are distinct, the index is the place
							<TableRow key={i}>
								<TableCell className="max-w-96">
									<ReferrerLink value={value} />
								</TableCell>
							</TableRow>
						))}
					</TableBody>
				</Table>
			</section>

			<section className="space-y-3" data-testid="blanks">
				<h2 className="text-sm font-medium text-muted-foreground">
					Values with nothing visible
				</h2>
				<ul className="flex flex-wrap gap-3">
					{BLANKS.map((value, i) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: fixed list
						<li key={i}>
							<VisitorText value={value} />
						</li>
					))}
				</ul>
			</section>

			<section className="space-y-3" data-testid="campaigns">
				<h2 className="text-sm font-medium text-muted-foreground">
					Campaign chips
				</h2>
				<ul className="flex flex-wrap gap-1.5">
					{found.utm_campaign.map((value, i) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: values are distinct, the index is the place
						<li key={i}>
							<Badge variant="secondary" className="max-w-56 py-1">
								<VisitorText value={value} />
							</Badge>
						</li>
					))}
				</ul>
			</section>

			<section className="space-y-3" data-testid="values">
				<h2 className="text-sm font-medium text-muted-foreground">
					Paths, event names and the {PROPERTY_KEY} property
				</h2>
				<Table>
					<TableHeader>
						<TableRow>
							<TableHead>Path</TableHead>
							<TableHead>Event name</TableHead>
							<TableHead>Property value</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{Array.from(
							{
								length: Math.max(
									found.page_path.length,
									found.event_name.length,
									found.event_property.length,
								),
							},
							(_, i) => (
								// biome-ignore lint/suspicious/noArrayIndexKey: a row is its place
								<TableRow key={i}>
									{[
										found.page_path,
										found.event_name,
										found.event_property,
									].map((list, c) => (
										// biome-ignore lint/suspicious/noArrayIndexKey: a cell is its place
										<TableCell key={c} className="max-w-64">
											{list[i] === undefined ? null : (
												<VisitorText value={list[i] as string} />
											)}
										</TableCell>
									))}
								</TableRow>
							),
						)}
					</TableBody>
				</Table>
			</section>

			<section className="space-y-3" data-testid="revenue-rows">
				<h2 className="text-sm font-medium text-muted-foreground">
					Campaigns, referrers and paths as rows of money
				</h2>
				{(
					[
						["campaign", found.utm_campaign],
						["source", found.referrer_host],
						["landing", found.page_path],
					] as const
				).map(([by, values]) => (
					<RevenueTableCard
						key={by}
						pathname="/kit/hostile"
						params={new URLSearchParams()}
						view={parseRevenueView(new URLSearchParams({ by }))}
						breakdown={kitBreakdown(
							values.map((value, i) => row(value, 4_900 * (i + 1), i + 1)),
						)}
					/>
				))}
			</section>

			<section className="grid gap-4 lg:grid-cols-2">
				<DataCard
					title="Axis and legend, with the tooltip shown"
					state={{ kind: "ready" }}
				>
					<div data-testid="chart-shown">
						<TimeSeriesChart
							title="Hostile paths per event name"
							variant="line"
							series={series}
							rows={rows}
							tooltipPreview={0}
						/>
					</div>
				</DataCard>
				<DataCard title="Axis and tooltip on hover" state={{ kind: "ready" }}>
					<div data-testid="chart-hover">
						<TimeSeriesChart
							title="Hostile paths per event name, on hover"
							variant="area"
							series={series}
							rows={rows}
						/>
					</div>
				</DataCard>
				<DataCard title="Funnel steps" state={{ kind: "ready" }}>
					<div data-testid="chart-funnel">
						<FunnelBars title="Hostile event names as steps" steps={steps} />
					</div>
				</DataCard>
				<DataCard title="Bar list of referrers" state={{ kind: "ready" }}>
					<div data-testid="bar-list">
						<BarList
							title="Referrers"
							rowLabel="Referrer"
							valueLabel="Sessions"
							rows={found.referrer_host.map((label, i) => ({
								label,
								value: found.referrer_host.length - i,
							}))}
						/>
					</div>
				</DataCard>
			</section>
		</>
	);
}
