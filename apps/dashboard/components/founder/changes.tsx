import Link from "next/link";
import { comparisonWarnings } from "@/components/comparison";
import { Help } from "@/components/help";
import { Country } from "@/components/shell/country";
import { VisitorText } from "@/components/visitor-text";
import { serverApi } from "@/lib/api/owner";
import {
	type Change,
	listChanges,
	type MarkerComparison,
	type TotalsAnswer,
} from "@/lib/api/server";
import { formatNumber as count } from "@/lib/format";
import {
	changeCount,
	impact,
	type Question,
	shiftDay,
	signed,
} from "@/lib/founder";
import { loadPeriod } from "@/lib/founder-period";
import { read, signupGoal } from "@/lib/overview";
import { hrefWith } from "@/lib/query-state";
import { NET_REVENUE_HELP } from "@/lib/revenue-present";
import { siteHref } from "@/lib/site-href";
import { type DailyMetric, DailyResults } from "./daily-results";
import { Business, changeParams, FunnelChanges, Movement } from "./movement";
import {
	Brief,
	choices,
	line,
	Message,
	note,
	panel,
	period,
	ReportLink,
	segment,
	subtle,
	title,
	tone,
} from "./shared";

async function markers(q: Question) {
	try {
		const api = await serverApi();
		return api
			? await listChanges(api, q.id, {
					from_date: q.dates.from,
					to_date: q.dates.to,
					time_zone: q.site.timeZone,
				})
			: null;
	} catch {
		return null;
	}
}
async function comparison(q: Question, item: Change) {
	const revenue = q.money
		? { mode: "live" as const, touch: "first" as const }
		: undefined;
	const result = await read((api) =>
		api.POST("/v1/sites/{id}/query/marker-comparison", {
			params: { path: { id: q.id } },
			redirect: "error",
			body: {
				marker_id: item.id,
				revision: item.revision,
				filters: q.where,
				...(revenue && { revenue }),
			},
		}),
	);
	if (!result.ok) return null;
	const a = result.data;
	if (
		a.site_id !== q.id ||
		a.marker_id !== item.id ||
		a.revision !== item.revision ||
		a.day !== item.day ||
		a.time_zone !== q.site.timeZone ||
		a.history !== "native" ||
		a.revenue?.mode !== revenue?.mode ||
		a.revenue?.touch !== revenue?.touch
	)
		return null;
	return a;
}
export function Contribution({
	q,
	label,
	a,
	b,
}: {
	q: Question;
	label: string;
	a: Pick<TotalsAnswer, "metrics" | "conversions">;
	b: Pick<TotalsAnswer, "metrics" | "conversions">;
}) {
	const goals = Boolean(a.conversions && b.conversions);
	const start = goals ? a.conversions?.visitors : a.metrics.pageviews;
	const end = goals ? b.conversions?.visitors : b.metrics.pageviews;
	const now = b.metrics.visitors;
	if (start == null || end == null || now == null) return null;
	const parts = impact(a.metrics.visitors ?? 0, now, start, end);
	const heading = `What shaped ${label}?`;
	if (!parts)
		return (
			<Message title={heading}>
				Each period needs at least one visitor to compare rates.
			</Message>
		);
	const peak = Math.max(1, start, parts.expected, end);
	const y = (n: number) => 84 - (80 * n) / peak;
	const columns = [
		{ label: "Prior", from: 0, to: start, delta: false },
		{ label: "Traffic", from: start, to: parts.expected, delta: true },
		{
			label: goals
				? label === "signups"
					? "Signup rate"
					: "Goal rate"
				: "Views / visitor",
			from: parts.expected,
			to: end,
			delta: true,
		},
		{ label: "Current", from: 0, to: end, delta: false },
	];
	return (
		<section className={panel} data-testid="contribution">
			<div className={line}>
				<h2 className={title}>{heading}</h2>
				<ReportLink q={q} report={goals ? "conversion" : "acquisition"}>
					{goals ? "Inspect conversion" : "Inspect entry pages"}
				</ReportLink>
			</div>
			<div className="my-4 grid grid-cols-4 border-b">
				{columns.map(({ label, from, to, delta }) => {
					const n = to - from;
					const fill = !delta
						? "var(--chart-line)"
						: n > 0
							? "var(--chart-bar)"
							: n < 0
								? "var(--destructive)"
								: "var(--border)";
					return (
						<div key={label} className="flex min-w-0 flex-col text-center">
							<div className={subtle}>{label}</div>
							<strong
								className={`mt-auto wrap-anywhere text-base tabular-nums sm:text-2xl ${delta ? tone(n) : ""}`}
							>
								{delta ? signed(n) : count(n)}
							</strong>
							<svg aria-hidden="true" width="100%" height="84" className="mt-1">
								{delta ? (
									<>
										<line
											x1="0"
											x2="14%"
											y1={y(from)}
											y2={y(from)}
											stroke="var(--muted-foreground)"
											strokeDasharray="3 3"
										/>
										<line
											x1="86%"
											x2="100%"
											y1={y(to)}
											y2={y(to)}
											stroke="var(--muted-foreground)"
											strokeDasharray="3 3"
										/>
									</>
								) : null}
								<rect
									x="14%"
									y={Math.min(y(from), y(to))}
									width="72%"
									height={Math.abs(y(to) - y(from))}
									rx="3"
									fill={fill}
								/>
								{!delta ? (
									<line
										x1={label === "Prior" ? "86%" : "0"}
										x2={label === "Prior" ? "100%" : "14%"}
										y1={y(to)}
										y2={y(to)}
										stroke="var(--muted-foreground)"
										strokeDasharray="3 3"
									/>
								) : null}
							</svg>
						</div>
					);
				})}
			</div>
			<p className={note}>
				At the earlier{" "}
				{goals ? "conversion rate" : "number of views per visitor"},{" "}
				{count(now)} visitors would mean about {count(parts.expected)} {label}.
				The actual count was {count(end)}.
			</p>
		</section>
	);
}
function EmptyHistory({ q }: { q: Question }) {
	return (
		<div className="flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground">
			No site changes recorded for this period.
			<Link
				href={`${hrefWith(siteHref(q.slug), q.params)}#site-changes`}
				prefetch={false}
				className="inline-flex min-h-8 items-center font-medium text-primary underline-offset-4 hover:underline"
			>
				Add change in Overview
			</Link>
		</div>
	);
}

function releaseWindows(day: string) {
	return {
		earlier: { from: shiftDay(day, -7), to: shiftDay(day, -1) },
		later: { from: shiftDay(day, 1), to: shiftDay(day, 7) },
	};
}

function ReleaseDates({ day }: { day: string }) {
	const { earlier, later } = releaseWindows(day);
	return (
		<div className="space-y-1">
			<div className="flex flex-wrap gap-x-4 tabular-nums">
				<span>Before {period(earlier)}</span>
				<span>After {period(later)}</span>
			</div>
			<p>
				The change day is excluded. Differences alone cannot establish cause.
			</p>
		</div>
	);
}

export async function Results({
	q,
	comparison: c,
	emptyHistory = false,
}: {
	q: Question;
	comparison: MarkerComparison | null;
	emptyHistory?: boolean;
}) {
	const { earlier, later } = c
		? releaseWindows(c.day)
		: { earlier: q.prior, later: q.dates };
	const context = c ? (
		<ReleaseDates day={c.day} />
	) : (
		<>
			{later.to >= q.today ? (
				<p>The later period includes an unfinished day.</p>
			) : null}
			{emptyHistory ? <EmptyHistory q={q} /> : null}
		</>
	);
	const [a, b] = await Promise.all([
		loadPeriod(q, earlier, c?.before),
		loadPeriod(q, later, c?.after),
	]);
	if (!a || !b || a.points.length !== b.points.length)
		return (
			<Message title="Daily results unavailable" error>
				The daily values could not be verified against both periods. Try
				refreshing or choosing different dates.
				{context}
			</Message>
		);
	const old = a.data.metrics.visitors,
		now = b.data.metrics.visitors;
	if (old == null || now == null)
		return (
			<Message title="Visitor counts unavailable">
				Try a different audience.
				{context}
			</Message>
		);
	const comparisonQuery = { ...q, dates: later, prior: earlier };
	const business = Business({ q: comparisonQuery, a, b });
	if (!old && !now)
		return (
			<>
				<Message title="No visitors">
					Neither period has matching visitors. Check your dates and traffic
					selection.
					{context}
				</Message>
				{business}
			</>
		);
	const points = [...a.points, ...b.points];
	const metric = (
		name: string,
		readValue: (
			p: Pick<TotalsAnswer, "metrics" | "conversions">,
		) => number | null | undefined,
		percent = false,
	): DailyMetric => ({
		name,
		earlier: readValue(a.data) ?? null,
		later: readValue(b.data) ?? null,
		values: points.map((p) => readValue(p) ?? null),
		percent,
	});
	const metrics = [metric("Visitors", (p) => p.metrics.visitors)];
	const marked = a.data.conversions && b.data.conversions;
	const signup = marked && (await signupGoal(q.id));
	const label = signup ? "Signups" : "Converted visitors";
	if (marked)
		metrics.push(
			metric(label, (p) => p.conversions?.visitors),
			metric(
				signup ? "Signup rate" : "Goal rate",
				(p) => p.conversions?.rate,
				true,
			),
		);
	if (a.data.metrics.pageviews != null && b.data.metrics.pageviews != null)
		metrics.push(metric("Page views", (p) => p.metrics.pageviews));
	const net =
		a.net &&
		b.net &&
		a.net.currency === b.net.currency &&
		a.net.digits === b.net.digits;
	if (
		net &&
		a.net &&
		b.net &&
		(a.net.values.some(Boolean) || b.net.values.some(Boolean))
	) {
		metrics.push({
			name: `Net revenue (${a.net.currency})`,
			money: { currency: a.net.currency, digits: a.net.digits },
			earlier: a.net.total,
			later: b.net.total,
			values: [...a.net.values, ...b.net.values],
		});
	}
	const outcome = metrics[1]?.money ? null : metrics[1];
	const { audience, movement } = await Movement({
		q: comparisonQuery,
		old,
		now,
		goals: !!marked,
		views: b.data.metrics.pageviews != null && !marked,
		label: outcome?.name ?? "Visitors",
	});
	const target = choices(q.params, {
		range: null,
		...later,
		funnel: q.query.get("funnel"),
	});
	const funnel = await FunnelChanges({ q: comparisonQuery });
	return (
		<>
			<Brief
				question={emptyHistory ? "Compared with the previous period" : null}
				heading={
					<>
						{changeCount("visitors", now, old)}
						{outcome?.later != null && outcome.earlier != null ? (
							<>
								,{" "}
								{changeCount(
									outcome.name.toLowerCase(),
									outcome.later,
									outcome.earlier,
								)}
							</>
						) : null}
					</>
				}
			>
				{context}
			</Brief>
			<section className={panel}>
				<div className={line}>
					<div className="flex items-center gap-1">
						<h2 className={title}>Daily results</h2>
						{metrics.some((m) => m.money) ? (
							<Help label="net revenue">{NET_REVENUE_HELP}</Help>
						) : null}
					</div>
					<ReportLink q={q} report="acquisition" query={target}>
						Inspect acquisition
					</ReportLink>
				</div>
				<DailyResults
					key={earlier.from + later.to}
					metrics={metrics}
					days={points.map((p) => p.label)}
					boundary={c ? `${c.day} excluded` : "Period start"}
					showDates={!!c}
				/>
				{a.unavailable || b.unavailable || (a.net && b.net && !net) ? (
					<p className={note}>No comparable net revenue for these dates.</p>
				) : null}
				{a.net?.others || b.net?.others ? (
					<p className={note}>Other currencies are separate in Revenue.</p>
				) : null}
				{a.net?.warnings || b.net?.warnings ? (
					<p className={note}>Check payment warnings in Revenue.</p>
				) : null}
			</section>
			<div className="grid gap-4 lg:grid-cols-2">
				<Contribution
					q={{ ...q, params: target }}
					label={marked ? label.toLowerCase() : "page views"}
					a={a.data}
					b={b.data}
				/>
				{audience}
			</div>
			{movement}
			{business || funnel ? (
				<div
					className={
						business && funnel ? "grid gap-4 xl:grid-cols-2" : undefined
					}
				>
					{funnel}
					{business}
				</div>
			) : null}
			{b.data.country_lookup ? (
				<Country lookup={b.data.country_lookup} />
			) : null}
		</>
	);
}

export async function Changes({ q }: { q: Question }) {
	const list = await markers(q);
	const id = q.query.get("marker");
	if (!id && list && !list.markers.length && !list.next_cursor)
		return <Results q={q} comparison={null} emptyHistory />;
	const selected = id ? list?.markers.find((m) => m.id === id) : null;
	const c = selected ? await comparison(q, selected) : null;
	return (
		<>
			<section className={`${panel} space-y-2`}>
				<h2 className={title}>Release history</h2>
				<div className="flex max-h-36 flex-wrap items-center gap-2 overflow-auto">
					<ReportLink
						q={q}
						report="changes"
						query={choices(changeParams(q), { marker: null })}
						className={segment}
						current={!id}
					>
						Previous period
					</ReportLink>
					{list?.markers.map((m) => (
						<ReportLink
							key={m.id}
							q={q}
							report="changes"
							query={choices(changeParams(q), { marker: m.id })}
							className={`${segment} max-w-full gap-2`}
							current={m === selected}
						>
							<span className="shrink-0">{m.day}</span>
							<VisitorText value={m.label} wrap />{" "}
							<span className="text-xs opacity-80">{m.category}</span>
						</ReportLink>
					))}
				</div>
				{!list ? (
					<p role="alert">Recorded changes could not be loaded.</p>
				) : list.next_cursor ? (
					<p className={note}>
						Showing 100 changes. Narrow the date range to find others.
					</p>
				) : !list.markers.length ? (
					<EmptyHistory q={q} />
				) : null}
				{c?.warnings.map((w) => (
					<p className={note} key={w}>
						{w === "overlap"
							? `Other changes in these dates · ${c.overlaps}.`
							: comparisonWarnings[w]}
					</p>
				))}
			</section>
			{id && !c ? (
				<Message title="Change unavailable" error>
					Choose a recorded change in the selected range or return to the
					previous period comparison.
				</Message>
			) : c?.warnings.includes("incomplete") ? (
				<Message title="Comparison pending">
					Available on {c.available_on} in {c.time_zone}.
					<ReleaseDates day={c.day} />
				</Message>
			) : (
				<Results q={q} comparison={c} />
			)}
		</>
	);
}
