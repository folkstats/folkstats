import { notFound } from "next/navigation";
import { BarList } from "@/components/charts/bar-list";
import { FunnelBars } from "@/components/charts/funnel-bars";
import { TimeSeriesChart } from "@/components/charts/time-series";
import { DataCard } from "@/components/data-card";
import { RecentMoneyCard } from "@/components/revenue/recent-money-card";
import { RevenueChartCard } from "@/components/revenue/revenue-chart-card";
import {
	RevenueSwitches,
	TestMoneyBand,
} from "@/components/revenue/revenue-switches";
import { RevenueTableCard } from "@/components/revenue/revenue-table-card";
import { RevenueTotals } from "@/components/revenue/revenue-totals";
import { UnexplainedCard } from "@/components/revenue/unexplained-card";
import { PageControls } from "@/components/shell/page-controls";
import { devPagesEnabled } from "@/lib/dev-pages";
import { noMoneyWords } from "@/lib/revenue-present";
import {
	FAILED,
	KIT_MONEY_ROWS,
	KIT_PARAMS,
	KIT_PATH,
	KIT_ROWS,
	KIT_SERIES,
	KIT_TOTALS,
	KIT_VIEW,
	kitBreakdown,
	kitMoneyRows,
	TOO_LARGE,
} from "./revenue-data";

export const dynamic = "force-dynamic";

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const PEOPLE = [120, 160, 150, 210, 190, 90, 110];
const BEFORE = [100, 130, 170, 160, 150, 80, 95];
const VIEWS = [310, 420, 380, 530, 470, 210, 260];

const rows = DAYS.map((x, i) => ({
	x,
	people: PEOPLE[i] ?? 0,
	before: BEFORE[i] ?? 0,
	views: VIEWS[i] ?? 0,
}));

const HOSTILE = '<img src=x onerror="alert(1)"> and javascript:alert(2)';

/**
 * Every part of the kit with fixed data, to look at and to photograph. It
 * answers only when METRICS_DEV_PAGES is 1 and answers 404 otherwise, in the
 * image too. The last rows hold hostile text on purpose.
 */
export default function KitPage() {
	if (!devPagesEnabled(process.env)) notFound();
	return (
		<div className="space-y-10">
			<h1 className="text-lg font-semibold tracking-tight">Kit</h1>
			<PageControls />

			<section className="space-y-3">
				<h2 className="text-sm font-medium text-muted-foreground">Cards</h2>
				<div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
					<DataCard title="Ready" state={{ kind: "ready" }}>
						<p className="text-4xl font-semibold tabular-nums">1,284</p>
					</DataCard>
					<DataCard title="Loading" state={{ kind: "loading" }} />
					<DataCard title="Empty" state={{ kind: "empty" }} />
					<DataCard title="Error" state={{ kind: "error" }} />
					<DataCard title="Healthy zero" state={{ kind: "ready" }}>
						<p className="text-4xl font-semibold tabular-nums">0</p>
					</DataCard>
				</div>
			</section>

			<section className="grid gap-4 lg:grid-cols-2">
				<DataCard title="Line, three series" state={{ kind: "ready" }}>
					<TimeSeriesChart
						title="People per day, with the week before and views"
						variant="line"
						series={[
							{ key: "people", label: "People" },
							{ key: "before", label: "The week before" },
							{ key: "views", label: "Page views" },
						]}
						rows={rows}
						tooltipPreview={3}
					/>
				</DataCard>
				<DataCard title="Area, two series" state={{ kind: "ready" }}>
					<TimeSeriesChart
						title="People per day and the week before"
						variant="area"
						series={[
							{ key: "people", label: "People" },
							{ key: "before", label: "The week before" },
						]}
						rows={rows}
					/>
				</DataCard>
				<DataCard title="Bar list" state={{ kind: "ready" }}>
					<BarList
						title="Pages"
						rowLabel="Page"
						valueLabel="Views"
						rows={[
							{ label: "/", value: 1480 },
							{ label: "/pricing", value: 640 },
							{
								label: "/blog/how-we-measure-things-without-cookies",
								value: 410,
							},
							{ label: HOSTILE, value: 95 },
							{ label: "/docs", value: 0 },
						]}
					/>
				</DataCard>
				<DataCard title="Funnel" state={{ kind: "ready" }}>
					<FunnelBars
						title="Signup funnel"
						steps={[
							{ label: "Visited", count: 1200 },
							{ label: "Pricing", count: 640 },
							{ label: "Signed up", count: 180 },
							{ label: "Paid", count: 42 },
						]}
					/>
				</DataCard>
			</section>

			<section className="space-y-4" data-testid="kit-revenue">
				<h2 className="text-sm font-medium text-muted-foreground">
					Revenue, with money in two currencies
				</h2>
				<RevenueSwitches
					pathname={KIT_PATH}
					params={KIT_PARAMS}
					view={KIT_VIEW}
				/>
				<TestMoneyBand />
				<RevenueTotals totals={KIT_TOTALS} />
				<RevenueChartCard series={KIT_SERIES} />
				<RevenueTableCard
					pathname={KIT_PATH}
					params={KIT_PARAMS}
					view={KIT_VIEW}
					breakdown={kitBreakdown(KIT_ROWS, [3, 2, 1], true)}
				/>
				<UnexplainedCard breakdown={kitBreakdown(KIT_ROWS)} />
				<RecentMoneyCard
					slug="kit"
					pathname={KIT_PATH}
					params={KIT_PARAMS}
					view={KIT_VIEW}
					rows={kitMoneyRows(KIT_MONEY_ROWS, "kit.cursor")}
				/>
				<h2 className="text-sm font-medium text-muted-foreground">
					Revenue with nothing attributed and the unexplained rows at zero
				</h2>
				<RevenueTableCard
					pathname={KIT_PATH}
					params={KIT_PARAMS}
					view={KIT_VIEW}
					breakdown={kitBreakdown([], [0, 0, 0])}
				/>
				<UnexplainedCard breakdown={kitBreakdown([], [0, 0, 0])} />
				<RecentMoneyCard
					slug="kit"
					pathname={KIT_PATH}
					params={KIT_PARAMS}
					view={KIT_VIEW}
					rows={kitMoneyRows([])}
				/>
				<h2 className="text-sm font-medium text-muted-foreground">
					Revenue when a sum is too large, and when the API fails
				</h2>
				<RevenueTotals totals={TOO_LARGE} />
				<div className="grid gap-4 lg:grid-cols-2">
					<RevenueChartCard series={TOO_LARGE} />
					<RevenueTableCard
						pathname={KIT_PATH}
						params={KIT_PARAMS}
						view={KIT_VIEW}
						breakdown={FAILED}
					/>
				</div>
				<RecentMoneyCard
					slug="kit"
					pathname={KIT_PATH}
					params={KIT_PARAMS}
					view={KIT_VIEW}
					rows={FAILED}
				/>
				<DataCard
					name="revenue-none"
					title="No money yet"
					state={{
						kind: "empty",
						message: noMoneyWords("live"),
					}}
					className="max-w-xl"
				/>
			</section>
		</div>
	);
}
