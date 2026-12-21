"use client";

import { useId } from "react";
import {
	Bar,
	BarChart,
	CartesianGrid,
	ResponsiveContainer,
	Tooltip,
	XAxis,
	YAxis,
} from "recharts";
import { formatNumber, truncate } from "@/lib/format";
import { ChartFrame } from "./chart-frame";
import { HatchPattern, patternId } from "./chart-styles";
import { ChartTooltip } from "./chart-tooltip";
import { ClientOnly } from "./client-only";

export type FunnelStep = { label: string; count: number };

const HEIGHT = 240;

/**
 * Step bars for a funnel. Each bar is the people who reached the step. The
 * hatched part on top is the people who were there at the step before and are
 * not here. A step with more people than the one before it has no hatched
 * part. The table has the same three numbers.
 */
export function FunnelBars({
	title,
	steps,
	unit = "People",
	numbered = false,
	screenReaderTableOnly = false,
}: {
	title: string;
	steps: readonly FunnelStep[];
	unit?: "People" | "Sessions" | "Actors";
	numbered?: boolean;
	screenReaderTableOnly?: boolean;
}) {
	const hatch = patternId(useId(), "hatch");
	if (steps.length === 0)
		return <p className="text-sm text-muted-foreground">No data yet.</p>;
	const data = steps.map((step, i) => ({
		label: step.label,
		count: step.count,
		lost: i === 0 ? 0 : Math.max((steps[i - 1]?.count ?? 0) - step.count, 0),
	}));
	return (
		<ChartFrame
			screenReaderTableOnly={screenReaderTableOnly}
			title={title}
			table={{
				columns: ["Step", unit, "Left since the step before"],
				rows: data.map((d, i) => [
					d.label,
					d.count,
					numbered && i === 0 ? null : d.lost,
				]),
			}}
		>
			<div className="space-y-2">
				<ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
					<li className="flex items-center gap-2">
						<span
							aria-hidden="true"
							className="size-3 rounded-sm bg-foreground"
						/>
						{unit} reaching the step
					</li>
					<li className="flex items-center gap-2">
						<svg width="12" height="12" aria-hidden="true">
							<defs>
								<HatchPattern id={`${hatch}-key`} />
							</defs>
							<rect
								width="12"
								height="12"
								rx="2"
								fill={`url(#${hatch}-key)`}
								stroke="var(--chart-line-muted)"
							/>
						</svg>
						Left since the step before
					</li>
				</ul>
				<ClientOnly fallback={<div className="h-60" aria-hidden="true" />}>
					<ResponsiveContainer
						width="100%"
						height={HEIGHT}
						initialDimension={{ width: 640, height: HEIGHT }}
					>
						<BarChart
							accessibilityLayer={false}
							data={data}
							margin={{ top: 8, right: 8, bottom: 0, left: 0 }}
						>
							<defs>
								<HatchPattern id={hatch} />
							</defs>
							<CartesianGrid vertical={false} stroke="var(--chart-grid)" />
							<XAxis
								dataKey="label"
								tickLine={false}
								axisLine={{ stroke: "var(--chart-grid)" }}
								tick={{ fill: "var(--muted-foreground)", fontSize: 12 }}
								tickFormatter={(value: string, index: number) =>
									numbered ? String(index + 1) : truncate(String(value), 14)
								}
								interval={0}
							/>
							<YAxis
								width={44}
								tickLine={false}
								axisLine={false}
								allowDecimals={false}
								tick={{ fill: "var(--muted-foreground)", fontSize: 12 }}
								tickFormatter={(value: number) => formatNumber(value)}
							/>
							<Tooltip
								cursor={{ fill: "var(--accent)" }}
								content={
									<ChartTooltip
										names={{
											count: unit,
											lost: "Left since the step before",
										}}
									/>
								}
							/>
							<Bar
								dataKey="count"
								stackId="funnel"
								fill="var(--chart-line)"
								isAnimationActive={false}
							/>
							<Bar
								dataKey="lost"
								stackId="funnel"
								fill={`url(#${hatch})`}
								stroke="var(--chart-line-muted)"
								strokeWidth={1.5}
								strokeDasharray="3 3"
								isAnimationActive={false}
							/>
						</BarChart>
					</ResponsiveContainer>
				</ClientOnly>
			</div>
		</ChartFrame>
	);
}
