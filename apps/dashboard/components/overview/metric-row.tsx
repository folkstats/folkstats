import Link from "next/link";
import { ChangeIndicator } from "@/components/change-indicator";
import { MetricFigure } from "@/components/traffic-value";
import { formatMetric, type HeadlineCell } from "@/lib/overview-present";
import { hrefWith, withMetric } from "@/lib/query-state";
import type { SignalMetric } from "@/lib/traffic-value";

// Keep the existing goal-rate bookmarks. The count has its own metric.
function queryMetric(key: SignalMetric["key"]) {
	return key === "goals" ? "converted" : key === "rate" ? "goals" : key;
}

interface Props {
	pathname: string;
	params: URLSearchParams;
	selected: SignalMetric["key"];
	cells: HeadlineCell[];
}

function Comparison({ cell }: { cell: HeadlineCell }) {
	if (cell.state !== "value" || !cell.change) return null;
	const direction = cell.change.direction;
	const gain =
		cell.metric === "bounce_rate" ? direction === "down" : direction === "up";
	const color =
		direction === "same" || direction === "none"
			? "text-muted-foreground"
			: gain
				? "text-[var(--positive)]"
				: "text-destructive";
	return (
		<span data-testid={`change-${cell.metric}`} className={color}>
			<ChangeIndicator change={cell.change} />
		</span>
	);
}

export function PrimaryMetrics({
	pathname,
	params,
	selected,
	cells,
	metrics,
	compare,
}: Props & { metrics: SignalMetric[]; compare: boolean }) {
	const money = metrics.some((m) => m.money);
	return (
		<div className="grid grid-cols-2 gap-y-4 sm:flex">
			{metrics.map((metric) => {
				const cell = cells.find((c) => c.metric === metric.key);
				const change =
					cell?.state === "value" && cell.change ? (
						<span className="mt-1 flex flex-wrap items-baseline gap-x-1.5 text-xs text-muted-foreground sm:text-sm">
							<Comparison cell={cell} />
							{metric.prior != null ? (
								<span>vs {formatMetric(cell.metric, metric.prior)}</span>
							) : null}
						</span>
					) : undefined;
				return (
					<Link
						key={metric.key}
						aria-current={selected === metric.key ? "true" : undefined}
						prefetch={false}
						scroll={false}
						href={hrefWith(
							pathname,
							withMetric(params, queryMetric(metric.key)),
						)}
						className="flex min-w-0 flex-1 flex-col items-start px-3 text-left tabular-nums first:pl-0 last:pr-0 even:border-l hover:text-primary aria-current:[&>span:first-child]:text-primary max-sm:odd:pl-0 sm:pl-5 sm:not-first:border-l lg:pl-6"
					>
						<MetricFigure
							metric={metric}
							testId={`headline-${metric.key}`}
							compare={compare}
							hasRevenue={money}
							value={cell?.state === "value" ? (cell.value ?? "–") : undefined}
							change={change}
						/>
					</Link>
				);
			})}
		</div>
	);
}

/** Keep every traffic measure selectable, with no second copy of a headline. */
export function SupportingMetrics({
	pathname,
	params,
	selected,
	cells,
}: Props) {
	if (!cells.length) return null;
	return (
		<div className="flex flex-wrap gap-x-6 gap-y-2 border-t pt-4 text-sm tabular-nums">
			{cells.map((cell) => {
				if (cell.state === "empty" || cell.state === "error") return null;
				if (cell.state === "unavailable") {
					// A page or event filter rules out several session measures
					// at once. Imported coverage stays specific to each metric.
					const group = params.has("history")
						? [cell]
						: cells.filter(
								(other) =>
									other.state === "unavailable" && other.reason === cell.reason,
							);
					if (cell !== group[0]) return null;
					return (
						<div
							key={cell.metric}
							className="flex flex-wrap items-baseline gap-x-6 gap-y-1"
						>
							{group.map((item) => (
								<span
									key={item.metric}
									className="inline-flex items-baseline gap-2 text-muted-foreground"
								>
									{item.label}
									<span data-testid={`headline-${item.metric}`}>–</span>
								</span>
							))}
							<span
								className="text-xs text-muted-foreground"
								data-testid={`reason-${cell.metric}`}
							>
								{cell.reason}
							</span>
						</div>
					);
				}
				return (
					<Link
						key={cell.metric}
						prefetch={false}
						scroll={false}
						aria-current={cell.metric === selected ? "true" : undefined}
						className="inline-flex items-center gap-2 rounded-md hover:text-primary aria-current:text-primary"
						href={hrefWith(pathname, withMetric(params, cell.metric))}
					>
						<span className="text-muted-foreground">{cell.label}</span>
						<strong
							data-testid={`headline-${cell.metric}`}
							className="font-medium"
						>
							{cell.value ?? "–"}
						</strong>
						<span className="text-xs">
							<Comparison cell={cell} />
						</span>
					</Link>
				);
			})}
		</div>
	);
}
