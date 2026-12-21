import { FunnelBars } from "@/components/charts/funnel-bars";
import { VisitorText } from "@/components/visitor-text";
import type { Funnel, FunnelResult } from "@/lib/api/server";
import { formatNumber } from "@/lib/format";
import { formatConversion } from "@/lib/revenue-present";
import { cn } from "@/lib/utils";

const label = (step: Funnel["steps"][number]) =>
	"event" in step ? step.event : step.path;
const rate = (value: number | null) =>
	value === null ? "–" : formatConversion(value);

export function FunnelProgress({
	definition,
	counts,
	unit,
	group,
}: {
	definition: Funnel;
	counts: Pick<FunnelResult, "steps" | "overall_conversion">;
	unit: "Sessions" | "Actors";
	group?: string;
}) {
	const series = definition.steps.map((step, i) => ({
		label: label(step),
		count: counts.steps[i]?.actors ?? 0,
	}));
	return (
		<section
			data-testid="funnel-progress"
			className="min-w-0 space-y-5 rounded-xl border bg-card p-4 sm:p-5"
		>
			<header className="flex items-start justify-between gap-4">
				<div className="min-w-0 space-y-1">
					<h3 className="text-sm font-semibold">
						{group === undefined ? (
							"Overall conversion"
						) : (
							<VisitorText value={group} />
						)}
					</h3>
					<p className="text-3xl font-semibold tracking-tight tabular-nums">
						{rate(counts.overall_conversion)}
					</p>
				</div>
				<div className="max-w-1/2 shrink-0 text-right text-sm tabular-nums [overflow-wrap:anywhere]">
					<p className="text-xs text-muted-foreground">{unit}</p>
					<p className="mt-1 font-medium">
						{formatNumber(series.at(-1)?.count ?? 0)} of{" "}
						{formatNumber(series[0]?.count ?? 0)} finished
					</p>
				</div>
			</header>
			<div
				className={cn(
					"grid min-w-0 items-center gap-6",
					group === undefined && "lg:grid-cols-2",
				)}
			>
				<div className="min-w-0">
					<FunnelBars
						screenReaderTableOnly
						numbered
						title="Progress by step"
						unit={unit}
						steps={series}
					/>
				</div>
				<div className="min-w-0 space-y-1">
					<div className="grid grid-cols-[minmax(0,1fr)_3.25rem_4.25rem_3rem] items-end gap-2 pb-2 text-right text-xs text-muted-foreground sm:grid-cols-[minmax(0,1fr)_4.25rem_5.25rem_4rem]">
						<span className="text-left">Step</span>
						<span>Reached</span>
						<span>Conversion</span>
						<span>Drop</span>
					</div>
					<ol className="divide-y border-t">
						{definition.steps.map((step, index) => {
							const point = counts.steps[index];
							if (!point) return null;
							return (
								<li
									// biome-ignore lint/suspicious/noArrayIndexKey: The step's position defines its meaning, including repeated events.
									key={index}
									data-testid="funnel-step"
									className="space-y-1 py-3 text-sm"
								>
									<div className="grid grid-cols-[minmax(0,1fr)_3.25rem_4.25rem_3rem] items-baseline gap-2 text-right tabular-nums sm:grid-cols-[minmax(0,1fr)_4.25rem_5.25rem_4rem]">
										<div className="min-w-0 text-left">
											<div className="mb-1 text-xs text-muted-foreground">
												{index + 1} · {"event" in step ? "Event" : "Page"}
											</div>
											<VisitorText
												value={label(step)}
												className="font-medium"
											/>
										</div>
										<span
											data-testid="reached"
											className="[overflow-wrap:anywhere]"
										>
											{formatNumber(point.actors)}
										</span>
										<span data-testid="conversion" className="font-medium">
											{rate(point.conversion)}
										</span>
										<span
											data-testid="drop"
											className="text-muted-foreground [overflow-wrap:anywhere]"
										>
											{point.drop_off === null
												? "–"
												: formatNumber(point.drop_off)}
										</span>
									</div>
									{step.filters?.map(({ key, value }) => (
										<div
											key={key}
											className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground"
										>
											<VisitorText value={key} /> is{" "}
											<VisitorText value={JSON.stringify(value)} />
										</div>
									))}
								</li>
							);
						})}
					</ol>
				</div>
			</div>
		</section>
	);
}
