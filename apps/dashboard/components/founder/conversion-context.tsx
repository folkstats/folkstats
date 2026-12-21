import { VisitorText } from "@/components/visitor-text";
import type { TotalsAnswer } from "@/lib/api/server";
import { formatNumber as count } from "@/lib/format";
import { aligned, breakdown, type Question, type Row } from "@/lib/founder";
import { loadPeriod } from "@/lib/founder-period";
import { read } from "@/lib/overview";
import { type DailyMetric, DailyResults } from "./daily-results";
import {
	line,
	Message,
	Meter,
	note,
	panel,
	ReportLink,
	subtle,
	title,
} from "./shared";

const formatMetric = (n: number | null | undefined) =>
	n == null ? "–" : n.toLocaleString("en-US", { maximumFractionDigits: 2 });

export function EntryTable({
	headingId,
	columns,
	rows,
	color,
}: {
	headingId: string;
	columns: [string, string, string];
	rows: {
		key: string | null;
		name: string;
		detail: string;
		current: number | null | undefined;
	}[];
	color?: string;
}) {
	const max = Math.max(0, ...rows.map((r) => r.current ?? 0));
	return (
		<table
			aria-labelledby={headingId}
			className="mt-3 w-full table-fixed text-right text-sm tabular-nums wrap-anywhere"
		>
			<thead className={subtle}>
				<tr className="align-bottom">
					<th scope="col" className="w-2/5 text-left">
						{columns[0]}
					</th>
					<th scope="col">{columns[1]}</th>
					<th scope="col">{columns[2]}</th>
				</tr>
			</thead>
			<tbody>
				{rows.map(({ key, name, detail, current }) => (
					<tr
						key={JSON.stringify(key)}
						className="relative [&>*]:pt-3 [&>*]:pb-3.5"
					>
						<th scope="row" className="pr-2 text-left font-normal">
							<VisitorText value={name} wrap />
							{current != null ? (
								<span className="absolute inset-x-0 bottom-0">
									<Meter max={max} value={current} color={color} />
								</span>
							) : null}
						</th>
						<td className="text-muted-foreground">{detail}</td>
						<td className="font-semibold">{formatMetric(current)}</td>
					</tr>
				))}
			</tbody>
		</table>
	);
}

export async function PageContext({ q }: { q: Question }) {
	if (q.filters.some((f) => f.dimension === "event_name")) return null;
	const [devices, exits] = await Promise.all([
		breakdown(q, q.dates, "device", q.where, false),
		breakdown(q, q.dates, "exit_page", q.where, false, 5),
	]);
	const [priorDevices, priorExits] = await Promise.all([
		breakdown(q, q.prior, "device", q.where, false),
		breakdown(q, q.prior, "exit_page", q.where, false, 5),
	]);
	const depth = ({ metrics: m }: Row) =>
		m.visitors && m.pageviews != null ? m.pageviews / m.visitors : null;
	return (
		<div className="grid gap-4 lg:grid-cols-2">
			{[
				{
					data: devices,
					prior: priorDevices,
					id: "entry-devices",
					label: "Page views per visitor",
					measure: depth,
					column: "Device",
					color: "var(--chart-rate)",
				},
				{
					data: exits,
					prior: priorExits,
					id: "entry-exits",
					label: "Visitors by exit page",
					measure: (r: Row) => r.metrics.visitors,
					column: "Exit page",
					color: "var(--chart-line)",
				},
			].map(({ id, data, prior, label, measure, column, color }) => {
				const rows = (data?.rows ?? []).flatMap((r) => {
					const prev = prior?.rows.find((p) => p.value === r.value);
					const before = prev ? measure(prev) : null;
					const current = measure(r);
					return current == null && before == null
						? []
						: [
								{
									key: r.value,
									name: r.value ?? "No value",
									detail: formatMetric(before),
									current,
								},
							];
				});

				return (
					<section className={panel} key={label}>
						<h2 id={id} className={title}>
							{label}
						</h2>
						{!rows.length ? (
							<p className="mt-4 text-sm">
								{data?.rows.length === 0
									? "No matching visits."
									: "This breakdown is unavailable."}
							</p>
						) : (
							<EntryTable
								headingId={id}
								columns={[column, "Prior", "Current"]}
								rows={rows}
								color={color}
							/>
						)}
					</section>
				);
			})}
		</div>
	);
}

export async function Buyers({ q }: { q: Question }) {
	if (
		!q.money ||
		q.filters.length ||
		q.kinds.length !== 1 ||
		q.kinds[0] !== "person"
	)
		return null;
	const paths = await read((api) =>
		api.POST("/v1/sites/{id}/query/buyer-paths", {
			params: { path: { id: q.id } },
			body: { range: q.dates, limit: 5 },
			redirect: "error",
		}),
	);
	if (!paths.ok || !aligned(q, q.dates, paths.data))
		return (
			<Message title="First purchase paths">
				Buyer paths could not be verified for this period.
			</Message>
		);
	const { buyers, without_pages, rows, has_more } = paths.data;
	if (!buyers) return null;
	return (
		<section className={panel}>
			<div className={line}>
				<h2 className={title}>First purchase paths</h2>
				<ReportLink q={q} report="revenue">
					View revenue
				</ReportLink>
			</div>
			<p className={note}>
				Across the site · Last five linked pages before each account’s first
				live payment.
			</p>
			<div className="my-3 divide-y">
				{rows.map((r) => (
					<div
						key={JSON.stringify(r.pages)}
						className="flex items-center justify-between gap-3 py-3 text-sm"
					>
						<div className="min-w-0">
							<div className="flex flex-wrap items-center gap-1">
								{r.pages.map((path, i) => (
									<span className="min-w-0" key={JSON.stringify([i, path])}>
										{i ? " → " : ""}
										<VisitorText
											value={path}
											wrap
											className="rounded-md bg-muted px-1.5 py-0.5"
										/>
									</span>
								))}
							</div>
							{r.truncated ? (
								<div className={`${subtle} mt-2`}>
									Earlier pages for {count(r.truncated)} of these buyers
								</div>
							) : null}
						</div>
						<strong className="tabular-nums">{count(r.buyers)}</strong>
					</div>
				))}
			</div>
			<p className={subtle}>
				{has_more ? "Top five paths · " : ""}
				{count(buyers)} first buyers · {count(without_pages)} without a linked
				page. Missing links can shorten a path.
			</p>
		</section>
	);
}
export async function Context({ q }: { q: Question }) {
	const traffic = { ...q, money: false };
	const [a, b] = await Promise.all([
		loadPeriod(traffic, q.prior),
		loadPeriod(traffic, q.dates),
	]);
	if (!a || !b || a.points.length !== b.points.length)
		return (
			<>
				<Message title="Daily trend unavailable">
					The dates or totals could not be verified.
				</Message>
				<Buyers q={q} />
			</>
		);
	const points = [...a.points, ...b.points];
	const metric = (
		name: string,
		get: (
			p: Pick<TotalsAnswer, "metrics" | "conversions">,
		) => number | null | undefined,
		percent = false,
	): DailyMetric => ({
		name,
		earlier: get(a.data) ?? null,
		later: get(b.data) ?? null,
		values: points.map((p) => get(p) ?? null),
		percent,
	});
	const goals = a.data.conversions && b.data.conversions;
	const metrics = [metric("Visitors", (p) => p.metrics.visitors)];
	if (goals)
		metrics.unshift(
			metric("Goal rate", (p) => p.conversions?.rate, true),
			metric("Converted visitors", (p) => p.conversions?.visitors),
		);
	else if (a.data.metrics.pageviews != null && b.data.metrics.pageviews != null)
		metrics.push(
			metric("Page views", (p) => p.metrics.pageviews),
			{
				...metric("Views per visitor", (p) =>
					p.metrics.visitors && p.metrics.pageviews != null
						? p.metrics.pageviews / p.metrics.visitors
						: null,
				),
				decimal: true,
			},
		);
	return (
		<>
			<section className={panel}>
				<h2 className={title}>
					{goals ? "Daily goal performance" : "Daily traffic"}
				</h2>
				<p className={note}>
					{goals
						? "Visitors who reached any marked goal in the selected audience. They can qualify without following a saved path."
						: "All matching visitors, including those outside saved funnels."}
				</p>
				<DailyResults
					key={q.prior.from + q.dates.to}
					metrics={metrics}
					days={points.map((p) => p.label)}
					boundary="Period start"
				/>
			</section>
			<Buyers q={q} />
		</>
	);
}
