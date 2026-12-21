"use client";

import { useId } from "react";
import {
	Area,
	Bar,
	CartesianGrid,
	ComposedChart,
	Line,
	ReferenceLine,
	ResponsiveContainer,
	Tooltip,
	XAxis,
	YAxis,
} from "recharts";
import { markedBuckets, useChangeInstants } from "@/components/marker-lines";
import { VisitorText } from "@/components/visitor-text";
import { formatMoney } from "@/lib/currency";
import { formatNumber, truncate } from "@/lib/format";
import { ChartFrame } from "./chart-frame";
import {
	HatchPattern,
	LineSample,
	MAX_SERIES,
	patternId,
	SERIES_STYLES,
} from "./chart-styles";
import { ChartTooltip } from "./chart-tooltip";
import { ClientOnly } from "./client-only";

export type Series = { key: string; label: string };
export type Row = { x: string } & Record<string, string | number | null>;

const HEIGHT = 240;

/**
 * A line or an area over time, with up to three series. The chart and the
 * table under it are built from the same rows. This is a client component
 * because Recharts draws in the browser.
 */
export function TimeSeriesChart({
	title,
	series,
	rows,
	variant,
	xLabel = "Day",
	buckets,
	coverage,
	tooltipPreview,
	screenReaderTableOnly,
	bars,
	money,
}: {
	title: string;
	series: readonly Series[];
	rows: readonly Row[];
	variant: "line" | "area";
	xLabel?: string;
	/** Shows the tooltip for this row without a pointer. For the kit page and tests. */
	buckets?: readonly { start: string; end: string }[];
	coverage?: { sources: string[][]; mark: string | null };
	tooltipPreview?: number;
	screenReaderTableOnly?: boolean;
	/** Optional second unit on the right, drawn as bars behind the lines. */
	bars?: { label: string; money?: { currency: string; digits: number } };
	/**
	 * The values are whole minor units of this currency. The chart draws them
	 * as they are and prints them, on the axis, in the tooltip and in the
	 * table, with the money formatter, so no amount goes through a float.
	 */
	money?: { currency: string; digits: number | undefined };
}) {
	const show = (value: number) =>
		money === undefined
			? formatNumber(value)
			: formatMoney(value, money.currency, money.digits);
	const barValue = (n: number) =>
		bars?.money
			? formatMoney(n, bars.money.currency, bars.money.digits)
			: formatNumber(n);
	const lines = markedBuckets(useChangeInstants(), rows, buckets ?? []);
	const hatch = patternId(useId(), "hatch");
	// A day label is `YYYY-MM-DD`. When every row is from one year the axis
	// drops it, so the label is short enough to stay inside the plot. The label
	// is still the one in the data, and the table and the tooltip keep it whole.
	const first = rows[0]?.x.slice(0, 5);
	const shortDays =
		first !== undefined &&
		rows.every(
			(row) => /^\d{4}-\d{2}-\d{2}$/.test(row.x) && row.x.startsWith(first),
		);
	const shown = series.slice(0, MAX_SERIES);
	const names = Object.fromEntries(shown.map((s) => [s.key, s.label]));
	if (bars) names.bars = bars.label;
	// A value that is missing, not a number or not finite was never read. It
	// is null for the chart, which draws a gap, and a dash in the table.
	const data: ({ x: string } & Record<string, string | number | null>)[] =
		rows.map((row) => ({
			x: row.x,
			...(bars && {
				bars:
					typeof row.bars === "number" && Number.isFinite(row.bars)
						? row.bars
						: null,
			}),
			...Object.fromEntries(
				shown.map((s) => {
					const value = row[s.key];
					return [
						s.key,
						typeof value === "number" && Number.isFinite(value) ? value : null,
					];
				}),
			),
		}));
	if (rows.length === 0)
		return <p className="text-sm text-muted-foreground">No data yet.</p>;
	return (
		<ChartFrame
			title={title}
			screenReaderTableOnly={screenReaderTableOnly}
			format={show}
			table={{
				columns: [
					xLabel,
					...shown.map((s) => s.label),
					...(bars ? [bars.label] : []),
					...(coverage ? ["Source"] : []),
					...(coverage && shown.some((s) => s.key === "before")
						? ["Previous day and source"]
						: []),
				],
				rows: data.map((row, i) => [
					row.x,
					...shown.map((s) => row[s.key] as number | null),
					...(bars
						? [typeof row.bars === "number" ? barValue(row.bars) : null]
						: []),
					...(coverage?.sources[i] ?? []),
				]),
			}}
		>
			<div className="space-y-2">
				{shown.length > 1 || bars ? (
					<ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
						{shown.map((s, i) => (
							<li key={s.key} className="flex min-w-0 items-center gap-2">
								<LineSample index={i} />
								<VisitorText value={s.label} />
							</li>
						))}
						{bars ? (
							<li className="flex items-center gap-2">
								<span
									className="h-3 w-2 rounded-sm bg-[var(--chart-bar)]"
									aria-hidden="true"
								/>
								{bars.label}
							</li>
						) : null}
					</ul>
				) : null}
				<ClientOnly fallback={<div className="h-60" aria-hidden="true" />}>
					{/* A resize can precede Recharts' next measurement. Bound the SVG
					    to the current plot width even while the old pixel size is set.
					    The immediate wrapper inside ResponsiveContainer is zero wide. */}
					<ResponsiveContainer
						className="@container"
						width="100%"
						height={HEIGHT}
						initialDimension={{ width: 640, height: HEIGHT }}
					>
						<ComposedChart
							className="max-w-[100cqi]"
							accessibilityLayer={screenReaderTableOnly ?? false}
							aria-label={
								screenReaderTableOnly
									? `${title}. Use the left and right arrow keys to explore values.`
									: undefined
							}
							data={data}
							margin={{ top: 8, right: 20, bottom: 0, left: 0 }}
						>
							<defs>
								<HatchPattern id={hatch} />
							</defs>
							<CartesianGrid vertical={false} stroke="var(--chart-grid)" />
							<XAxis
								dataKey="x"
								tickLine={false}
								axisLine={{ stroke: "var(--chart-grid)" }}
								tick={{ fill: "var(--muted-foreground)", fontSize: 12 }}
								tickFormatter={(value: string) =>
									truncate(
										shortDays ? String(value).slice(5) : String(value),
										14,
									)
								}
								minTickGap={24}
								interval="preserveStartEnd"
							/>
							<YAxis
								width={money === undefined ? 44 : 96}
								tickLine={false}
								axisLine={false}
								allowDecimals={false}
								tick={{ fill: "var(--muted-foreground)", fontSize: 12 }}
								tickFormatter={(value: number) => show(value)}
							/>
							{bars ? (
								<YAxis
									yAxisId="bars"
									orientation="right"
									width={bars.money ? 88 : 42}
									tickLine={false}
									axisLine={false}
									allowDecimals={false}
									tick={{ fill: "var(--muted-foreground)", fontSize: 11 }}
									tickFormatter={barValue}
								/>
							) : null}
							{bars ? (
								<Bar
									yAxisId="bars"
									dataKey="bars"
									fill="var(--chart-bar)"
									fillOpacity={0.37}
									maxBarSize={38}
									radius={[4, 4, 0, 0]}
									isAnimationActive={false}
								/>
							) : null}
							{lines.map((x) => (
								<ReferenceLine
									key={x}
									className="change-line"
									x={x}
									stroke="var(--foreground)"
									strokeWidth={1.5}
									strokeDasharray="2 3"
									label={
										lines.length <= 10
											? {
													value: "●",
													position: "insideTopLeft",
													fill: "var(--foreground)",
													fontSize: 12,
												}
											: undefined
									}
								/>
							))}
							{coverage?.mark ? (
								<ReferenceLine
									x={coverage.mark}
									stroke="var(--chart-line-muted)"
									strokeDasharray="4 4"
								/>
							) : null}
							<Tooltip
								filterNull={!coverage}
								cursor={{
									stroke: "var(--chart-line-muted)",
									strokeDasharray: "2 3",
								}}
								content={
									<ChartTooltip
										names={names}
										format={(value, key) =>
											bars && key === "bars" ? barValue(value) : show(value)
										}
										{...(coverage && {
											coverage: new Map(
												data.map((row, i) => [
													row.x,
													coverage.sources[i] ?? [],
												]),
											),
										})}
									/>
								}
								{...(tooltipPreview === undefined
									? {}
									: { active: true, defaultIndex: tooltipPreview })}
							/>
							{shown.map((s, i) => {
								const style = SERIES_STYLES[i] ?? SERIES_STYLES[0];
								const common = {
									dataKey: s.key,
									stroke: style.stroke,
									strokeWidth: style.width,
									strokeDasharray: style.dash,
									strokeLinecap: style.dash === "1.5 4" ? "round" : "butt",
									isAnimationActive: false,
								} as const;
								if (variant === "line")
									return (
										<Line
											key={s.key}
											type="monotone"
											dot={
												(coverage && data.length <= 31) ||
												data.some(
													(row, j) =>
														row[s.key] != null &&
														data[j - 1]?.[s.key] == null &&
														data[j + 1]?.[s.key] == null,
												)
													? { r: 2 }
													: false
											}
											{...common}
										/>
									);
								const fill =
									style.fill === "tint"
										? "var(--chart-fill)"
										: style.fill === "hatch"
											? `url(#${hatch})`
											: "none";
								return (
									<Area
										key={s.key}
										type="monotone"
										dot={false}
										fill={fill}
										{...common}
									/>
								);
							})}
						</ComposedChart>
					</ResponsiveContainer>
				</ClientOnly>
			</div>
		</ChartFrame>
	);
}
