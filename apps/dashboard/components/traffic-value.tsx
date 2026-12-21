"use client";

import { type ReactNode, useEffect, useRef, useState } from "react";
import { formatMoney } from "@/lib/currency";
import { formatDuration, formatNumber } from "@/lib/format";
import { NET_REVENUE_HELP } from "@/lib/revenue-present";
import type { SignalMetric, TrafficValueModel } from "@/lib/traffic-value";
import { Help } from "./help";
import { useChangeInstants } from "./marker-lines";
import { VisitorText } from "./visitor-text";

type Row = TrafficValueModel["rows"][number];
const percent = new Intl.NumberFormat("en-US", {
	style: "percent",
	maximumFractionDigits: 2,
});
const compact = new Intl.NumberFormat("en-US", {
	notation: "compact",
	maximumFractionDigits: 1,
});

function isRate(metric: SignalMetric) {
	return metric.key === "rate" || metric.key === "bounce_rate";
}
function color(metric: SignalMetric, hasRevenue: boolean) {
	switch (metric.key) {
		case "visitors":
			return "var(--chart-line)";
		case "net":
			return "var(--chart-bar)";
		case "pageviews":
			return hasRevenue ? "var(--chart-rate)" : "var(--chart-bar)";
		case "goals":
		case "sessions":
			return "var(--chart-goal)";
		default:
			return "var(--chart-rate)";
	}
}
function format(metric: SignalMetric, n: number | undefined | null) {
	if (n == null) return "–";
	if (metric.money)
		return formatMoney(n, metric.money.currency, metric.money.digits, "symbol");
	if (metric.key === "avg_session_duration") return formatDuration(n);
	if (isRate(metric)) return n > 0 && n < 0.0001 ? "<0.01%" : percent.format(n);
	return formatNumber(n);
}
function Delta({ metric }: { metric: SignalMetric }) {
	const { prior, value } = metric;
	if (prior == null || value == null) return null;
	const diff = value - prior;
	const gain = metric.key === "bounce_rate" ? diff < 0 : diff > 0;
	const rate = isRate(metric);
	const change = rate
		? Math.abs(diff) * 100
		: prior > 0
			? Math.abs(diff / prior) * 100
			: null;
	const magnitude =
		change == null
			? format(metric, Math.abs(diff))
			: change > 0 && change < 0.1
				? "<0.1"
				: formatNumber(Math.round(change * 10) / 10);
	return (
		<span className="mt-1 flex flex-wrap items-baseline gap-x-1.5 text-xs text-muted-foreground sm:text-sm">
			<span
				className={
					diff === 0
						? "font-medium"
						: gain
							? "font-medium text-[var(--positive)]"
							: "font-medium text-destructive"
				}
			>
				{diff > 0 ? "+" : diff < 0 ? "−" : ""}
				{magnitude}
				{rate ? " pp" : change == null ? "" : "%"}
			</span>
			<span>vs {format(metric, prior)}</span>
		</span>
	);
}

// Give each unit its own labelled scale. A refund extends the value scale
// below zero without changing the visitor baseline.
function scale(metric: SignalMetric, rows: Row[], prior: boolean) {
	const values = rows.flatMap((row) => [
		row.current[metric.key] ?? 0,
		prior ? (row.previous[metric.key] ?? 0) : 0,
	]);
	const low = Math.min(0, ...values),
		high = Math.max(0, ...values);
	const rough = (high - low) / 4 || (isRate(metric) ? 0.25 : 1);
	const base = 10 ** Math.floor(Math.log10(rough));
	const step = Math.max(
		isRate(metric) ? 0 : 1,
		base * ([1, 2, 2.5, 5, 10].find((n) => n * base >= rough) ?? 10),
	);
	const min = Math.floor(low / step) * step;
	const count = Math.max(4, Math.ceil(high / step) - Math.floor(low / step));
	const span = count * step;
	const y = (n: number) => 1 - (n - min) / span;
	const currency =
		metric.money && /^[A-Z]{3}$/.test(metric.money.currency)
			? new Intl.NumberFormat("en-US", {
					style: "currency",
					currency: metric.money.currency,
					notation: "compact",
					minimumFractionDigits: 0,
					maximumFractionDigits: metric.money.digits,
				})
			: null;
	const ticks = Array.from({ length: count + 1 }, (_, i) => {
		const n = min + step * i;
		const label =
			metric.money && currency
				? currency.format(n / 10 ** metric.money.digits)
				: metric.key === "avg_session_duration"
					? formatDuration(n)
					: isRate(metric)
						? percent.format(n)
						: compact.format(n);
		return { y: y(n), label };
	});
	return { y, ticks };
}

function Plot({
	model,
	line,
	bars,
	prior,
}: {
	model: TrafficValueModel;
	line: SignalMetric;
	bars: SignalMetric | undefined;
	prior: boolean;
}) {
	const { rows, ticks, time } = model;
	const markers = useChangeInstants();
	const box = useRef<HTMLDivElement>(null);
	const [width, setWidth] = useState(720);
	const [index, setIndex] = useState<number | null>(null);
	useEffect(() => {
		const el = box.current;
		if (!el) return;
		const observer = new ResizeObserver(([entry]) => {
			if (entry && entry.contentRect.width > 0)
				setWidth(entry.contentRect.width);
		});
		observer.observe(el);
		return () => observer.disconnect();
	}, []);
	const selected = index === null ? undefined : rows[index];
	const narrow = width < 450;
	const height = narrow ? 152 : 188;
	const left = scale(line, rows, prior),
		right = bars ? scale(bars, rows, false) : null;
	const money = model.metrics.some((m) => m.money);
	const lineColor = color(line, money);
	const position = (row: Row) =>
		time ? row.right : (row.left + row.right) / 2;
	const path = (which: "current" | "previous") => {
		let d = "",
			last: Row | undefined;
		for (const row of rows) {
			const value = row[which][line.key];
			if (value == null) {
				last = undefined;
				continue;
			}
			const x = position(row) * width,
				y = left.y(value) * height;
			if (!last) d += `M${time ? row.left * width : x} ${y}`;
			d += `L${x} ${y}`;
			last = row;
		}
		return d;
	};
	const latest = rows.at(-1);
	const focus = selected ?? latest;
	const value = focus?.current[line.key];
	const cursor = selected ? position(selected) : model.progress;
	const active = selected || time;
	const change = model.changes.at(-1);
	function inspectAt(event: React.MouseEvent<HTMLDivElement>) {
		const bounds = event.currentTarget.getBoundingClientRect();
		const x = (event.clientX - bounds.left) / bounds.width;
		const found = rows.findIndex((r) => x >= r.left && x <= r.right);
		setIndex(found < 0 ? null : found);
	}
	function description(row: Row) {
		const words = [
			row.label,
			`${line.label} ${format(line, row.current[line.key])}`,
		];
		if (bars)
			words.push(`${bars.label} ${format(bars, row.current[bars.key])}`);
		if (prior)
			words.push(
				"Prior " +
					line.label.toLowerCase() +
					" " +
					format(line, row.previous[line.key]),
			);
		return words.join(" · ");
	}
	return (
		<>
			{change ? (
				<div className="mt-3 flex items-center justify-center gap-1.5 text-xs text-muted-foreground">
					<VisitorText value={change.label} /> · {change.time}
				</div>
			) : null}
			<div className="relative mb-8 pt-16 sm:pt-10">
				{/* Reserve the full card width for wrapped readings. Opening one
				    must neither move the plot nor cover the comparison button. */}
				{selected ? (
					<div
						aria-hidden="true"
						data-slot="chart-tooltip"
						className="pointer-events-none absolute inset-x-0 top-1 mx-auto w-fit max-w-full rounded-lg border bg-popover px-3 py-0.5 text-center text-xs text-popover-foreground shadow-sm sm:py-1.5"
					>
						{description(selected)}
					</div>
				) : null}
				<div
					ref={box}
					className="relative mx-9 focus-visible:outline-2 focus-visible:outline-ring sm:mx-12"
					role="slider"
					aria-label="Inspect chart"
					aria-valuemin={0}
					aria-valuemax={Math.max(0, rows.length - 1)}
					aria-valuenow={selected ? (index ?? 0) : Math.max(0, rows.length - 1)}
					aria-valuetext={focus ? description(focus) : "No data yet"}
					tabIndex={0}
					onPointerMove={(event) => {
						if (event.pointerType !== "touch") inspectAt(event);
					}}
					onClick={(event) => {
						// A tap can focus without moving. Use the completed click
						// after focus, ignoring activations without pointer coordinates.
						if (event.detail > 0) inspectAt(event);
					}}
					onPointerLeave={() => setIndex(null)}
					onFocus={() => setIndex(rows.length ? rows.length - 1 : null)}
					onBlur={() => setIndex(null)}
					onKeyDown={(event) => {
						if (!rows.length) return;
						const i = index ?? rows.length - 1;
						switch (event.key) {
							case "ArrowLeft":
							case "ArrowDown":
								setIndex(Math.max(0, i - 1));
								break;
							case "ArrowRight":
							case "ArrowUp":
								setIndex(Math.min(rows.length - 1, i + 1));
								break;
							case "Home":
								setIndex(0);
								break;
							case "End":
								setIndex(rows.length - 1);
								break;
							case "Escape":
								setIndex(null);
								break;
							default:
								return;
						}
						event.preventDefault();
					}}
				>
					<svg
						aria-hidden="true"
						data-testid={time ? "day-plot" : "overview-plot"}
						className="block w-full overflow-visible fill-muted-foreground text-[10px] tabular-nums sm:text-xs"
						height={height}
					>
						{left.ticks.map((t) => (
							<g key={t.y}>
								<line
									x1={0}
									x2="100%"
									y1={height * t.y}
									y2={height * t.y}
									stroke="var(--chart-grid)"
								/>
								<text x={-8} y={height * t.y + 4} textAnchor="end">
									{t.label}
								</text>
							</g>
						))}
						{right?.ticks.map((t) => (
							<text key={t.y} x={width + 8} y={height * t.y + 4}>
								{t.label}
							</text>
						))}
						{ticks.map(({ x, label }, i) =>
							narrow && i % 2 && i !== ticks.length - 1 ? null : (
								<text key={x} x={width * x} y={height + 25} textAnchor="middle">
									{label}
								</text>
							),
						)}
						{bars && right
							? rows.map((row) => {
									const n = row.current[bars.key];
									if (!n) return null;
									const zero = right.y(0) * height,
										top = right.y(n) * height;
									const span = (row.right - row.left) * width;
									return (
										<rect
											key={row.start}
											x={row.left * width + span * 0.2}
											width={span * 0.6}
											y={Math.min(top, zero)}
											height={Math.abs(top - zero)}
											rx={Math.min(3, span * 0.15)}
											fill={color(bars, money)}
											opacity={row === selected ? 0.98 : 0.6}
										/>
									);
								})
							: null}
						{right && right.y(0) < 1 ? (
							<line
								x1="0"
								x2={width * model.progress}
								y1={right.y(0) * height}
								y2={right.y(0) * height}
								stroke="var(--chart-line-muted)"
							/>
						) : null}
						{change ? (
							<line
								x1={change.x * width}
								x2={change.x * width}
								y1="0"
								y2={height}
								stroke="var(--chart-line-muted)"
								strokeDasharray="3 4"
							/>
						) : null}
						{markers.length ? (
							<g className="change-line">
								{rows.map((row) =>
									markers.some((t) => t >= row.start && t < row.end) ? (
										<line
											key={row.start}
											x1={position(row) * width}
											x2={position(row) * width}
											y1="0"
											y2={height}
											stroke="var(--chart-line-muted)"
											strokeDasharray="3 4"
										/>
									) : null,
								)}
							</g>
						) : null}
						{prior ? (
							<path
								d={path("previous")}
								stroke="var(--chart-line-muted)"
								strokeWidth={1.75}
								strokeDasharray="6 4"
								fill="none"
							/>
						) : null}
						<path
							d={path("current")}
							fill="none"
							stroke={lineColor}
							strokeWidth={2.75}
							strokeLinejoin="round"
						/>
						{active ? (
							<line
								data-slot="chart-cursor"
								x1={cursor * width}
								x2={cursor * width}
								y1={-6}
								y2={height}
								stroke="var(--chart-line-muted)"
								strokeDasharray="3 4"
							/>
						) : null}
						{time && !selected ? (
							<text
								x={Math.max(14, Math.min(width - 14, cursor * width))}
								y={-13}
								textAnchor="middle"
								className="fill-foreground font-medium"
							>
								{time}
							</text>
						) : null}
						{/* A single rate surrounded by missing denominators has no line segment. */}
						{rows.map((row, i) => {
							const point = row.current[line.key];
							return point != null &&
								row !== focus &&
								rows[i - 1]?.current[line.key] == null &&
								rows[i + 1]?.current[line.key] == null ? (
								<circle
									key={row.start}
									cx={position(row) * width}
									cy={left.y(point) * height}
									r="3"
									fill={lineColor}
								/>
							) : null;
						})}
						{focus && value != null ? (
							<circle
								cx={position(focus) * width}
								cy={left.y(value) * height}
								r="4"
								fill={lineColor}
							/>
						) : null}
					</svg>
				</div>
			</div>
			{/* A table can exceed the one-pixel clipping box to fit its cells. */}
			<div className="sr-only">
				<table>
					<caption>Traffic and value</caption>
					<thead>
						<tr>
							<th>{time ? "Hour" : "Period"}</th>
							<th>{line.label}</th>
							{bars ? <th>{bars.label}</th> : null}
							{prior ? <th>Prior {line.label.toLowerCase()}</th> : null}
						</tr>
					</thead>
					<tbody>
						{rows.map((row) => (
							<tr key={row.start}>
								<th>{row.label}</th>
								<td>{format(line, row.current[line.key])}</td>
								{bars ? <td>{format(bars, row.current[bars.key])}</td> : null}
								{prior ? <td>{format(line, row.previous[line.key])}</td> : null}
							</tr>
						))}
					</tbody>
				</table>
			</div>
		</>
	);
}

export function MetricFigure({
	metric,
	hasRevenue,
	compare,
	testId,
	value,
	change,
}: {
	metric: SignalMetric;
	hasRevenue: boolean;
	compare: boolean;
	testId: string | undefined;
	value?: string | undefined;
	change?: ReactNode;
}) {
	return (
		<>
			<span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground sm:text-sm">
				<svg height="10" width="10" className="shrink-0" aria-hidden="true">
					<circle r="4.5" cx="5" cy="5" fill={color(metric, hasRevenue)} />
				</svg>
				{metric.label}
			</span>
			<span
				data-testid={testId}
				className="mt-1 block text-[clamp(1.25rem,2.4vw,2rem)] leading-tight font-semibold tracking-tight wrap-anywhere"
			>
				{value ?? format(metric, metric.value)}
			</span>
			{change ?? (compare ? <Delta metric={metric} /> : null)}
		</>
	);
}

export function TrafficValue({
	overview,
	model,
	unavailable,
}: {
	model: TrafficValueModel;
	unavailable: boolean;
	overview?: {
		selected: SignalMetric["key"];
		primary: ReactNode;
		supporting: ReactNode;
	};
}) {
	const { metrics, compare, time } = model;
	const [key, setKey] = useState<SignalMetric["key"]>("visitors");
	const [showPrior, setShowPrior] = useState(false);
	const line =
		metrics.find((m) => m.key === (overview?.selected ?? key)) ?? metrics[0];
	if (!line) return null;
	const bars = line.key === model.bars?.key ? metrics[0] : model.bars;
	const hasRevenue = metrics.some((m) => m.money);
	const netHelp = <Help label="net revenue">{NET_REVENUE_HELP}</Help>;
	const canCompare = compare && line.prior != null;
	const prior = canCompare && showPrior;
	return (
		<div
			data-card={overview ? "chart" : undefined}
			data-state="ready"
			className="min-w-0 rounded-2xl border bg-card p-4 shadow-sm sm:p-6"
		>
			{overview ? (
				overview.primary
			) : (
				<div className="grid grid-cols-2 gap-y-4 sm:flex">
					{metrics.map((metric, i) => (
						<button
							type="button"
							key={metric.key}
							aria-pressed={metric === line}
							onClick={() => setKey(metric.key)}
							className="flex min-w-0 flex-1 cursor-pointer flex-col items-start px-3 text-left tabular-nums first:pl-0 last:pr-0 even:border-l hover:text-primary max-sm:odd:pl-0 sm:pl-5 sm:not-first:border-l lg:pl-6"
						>
							<MetricFigure
								metric={metric}
								hasRevenue={hasRevenue}
								compare={compare}
								testId={i === 0 ? "summary-visitors" : undefined}
							/>
						</button>
					))}
				</div>
			)}
			<div className="mt-5 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground sm:text-sm">
				<span className="inline-flex items-center gap-2">
					<svg width="20" height="4" aria-hidden="true">
						<line
							x1="0"
							x2="20"
							y1="2"
							y2="2"
							strokeWidth="3"
							stroke={color(line, hasRevenue)}
						/>
					</svg>
					{line.label}
					{line.money ? ` (${line.money.currency})` : ""}
					{line.money ? netHelp : null}
				</span>
				{bars ? (
					<span className="inline-flex items-center gap-2">
						<svg width="8" height="12" aria-hidden="true">
							<rect
								width="8"
								height="12"
								rx="2"
								fill={color(bars, hasRevenue)}
							/>
						</svg>
						{bars.label}
						{bars.money ? ` (${bars.money.currency})` : ""}
						{bars.money ? netHelp : null}
					</span>
				) : null}
				{canCompare ? (
					<button
						type="button"
						className="ml-auto inline-flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1 hover:bg-muted aria-pressed:bg-accent aria-pressed:text-accent-foreground"
						aria-pressed={prior}
						onClick={() => setShowPrior(!showPrior)}
					>
						<span className="w-5 border-t-2 border-dashed border-current" />
						Prior period
					</button>
				) : null}
			</div>
			<Plot model={model} line={line} bars={bars} prior={prior} />
			{overview?.supporting}
			<div className="mt-5 space-y-1 text-xs text-muted-foreground empty:hidden">
				{time && metrics[0]?.value === 0 ? <p>No visitors yet today.</p> : null}
				{model.others ? (
					<p>Other currencies are shown separately in Revenue.</p>
				) : null}
				{model.warnings ? <p>Review payment warnings in Revenue.</p> : null}
				{unavailable || model.missing ? (
					<p>Net revenue unavailable for this period.</p>
				) : null}
			</div>
		</div>
	);
}
