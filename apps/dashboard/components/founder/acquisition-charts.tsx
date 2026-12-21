"use client";

import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { CHANNEL_LABELS, type Channel } from "@/lib/channels";
import { formatNumber as count } from "@/lib/format";
import type { Daily } from "./acquisition-data";
import { line, note, panel, subtle, title } from "./shared";

const colors: Record<Channel, string> = {
	direct: "var(--chart-goal)",
	search: "var(--chart-line)",
	social: "var(--chart-rate)",
	ai_assistant: "#d565c7",
	email: "#0fabb8",
	paid: "#ed7551",
	referral: "var(--chart-bar)",
};
export function Dot({ channel }: { channel: Channel }) {
	return (
		<svg width="10" height="10" aria-hidden="true" className="shrink-0">
			<circle cx={5} cy={5} r={5} fill={colors[channel]} />
		</svg>
	);
}

function usePlot() {
	const box = useRef<HTMLDivElement>(null);
	const [width, setWidth] = useState(640);
	useLayoutEffect(() => {
		if (!box.current || !window.ResizeObserver) return;
		setWidth(Math.max(255, box.current.clientWidth));
		const observer = new ResizeObserver(([entry]) => {
			if (entry && entry.contentRect.width > 0)
				setWidth(Math.max(255, Math.floor(entry.contentRect.width)));
		});
		observer.observe(box.current);
		return () => observer.disconnect();
	}, []);
	return { box, width };
}

const compact = new Intl.NumberFormat("en-US", {
	notation: "compact",
	maximumSignificantDigits: 3,
});
const percent = new Intl.NumberFormat("en-US", {
	style: "percent",
	maximumSignificantDigits: 3,
});
const ticks = [0, 1, 2, 3, 4];
function step(max: number, integer: boolean) {
	if (!max) return integer ? 1 : 0.01;
	const power = 10 ** Math.floor(Math.log10(max / 4));
	return Math.max(integer ? 1 : 0, Math.ceil(max / (4 * power)) * power);
}

type Position = { key: Channel; x: number; y: number };
type Placed = Position & { cx: number; cy: number };
const hit = 20;

// Keep the exact coordinate as a pin when a cluster needs to spread out.
// There are at most seven channels. Search outwards from each true point
// until its entire keyboard and touch target fits clear of the others.
export function plotPositions(
	points: Position[],
	width: number,
	height: number,
) {
	const placed: Placed[] = [];
	for (const point of points) {
		search: for (
			let radius = 0;
			radius <= Math.hypot(width, height);
			radius += 4
		) {
			const samples = Math.max(1, Math.ceil((radius * Math.PI) / 2));
			for (let i = 0; i < samples; i++) {
				const angle = (2 * Math.PI * i) / samples;
				const cx = point.x + Math.cos(angle) * radius,
					cy = point.y + Math.sin(angle) * radius;
				if (cx < 0 || cy < 0 || cx > width || cy > height) continue;
				if (
					placed.every((p) => Math.hypot(cx - p.cx, cy - p.cy) >= hit * 2 + 4)
				) {
					placed.push({ ...point, cx, cy });
					break search;
				}
			}
		}
	}
	return placed;
}

function labels(points: Placed[], width: number, height: number) {
	const occupied = points.map(({ cx, cy }) => ({
		x: cx,
		y: cy,
		w: hit,
		h: hit,
	}));
	return points.map(({ key, cx, cy }) => {
		const w = CHANNEL_LABELS[key].length * 3.6 + 4,
			h = 10;
		for (let gap = 0; gap <= height; gap += 16) {
			for (const [dx, dy] of [
				[0, -1],
				[0, 1],
				[1, 0],
				[-1, 0],
				[1, -1],
				[-1, -1],
				[1, 1],
				[-1, 1],
			] as const) {
				const x = Math.max(
						w - hit,
						Math.min(width + hit - w, cx + dx * (hit + w + gap)),
					),
					y = Math.max(
						h - hit,
						Math.min(height + hit - h, cy + dy * (hit + h + gap)),
					);
				if (
					occupied.some(
						(o) => Math.abs(x - o.x) < o.w + w && Math.abs(y - o.y) < o.h + h,
					)
				)
					continue;
				occupied.push({ x, y, w, h });
				return { key, x, y, cx, cy, leader: gap > 0 };
			}
		}
		return null;
	});
}

export type Opportunity = {
	key: Channel;
	visitors: number;
	value: number;
	size: number | null;
	control: ReactNode;
};
export function Opportunities({
	points,
	average,
	selected,
	rate,
	label,
}: {
	points: Opportunity[];
	average: number | null;
	selected: Channel | null;
	rate: boolean;
	label: string;
}) {
	const { box, width } = usePlot();
	const left = 62,
		w = width - left - 23,
		h = 210,
		top = 23;
	const xStep = step(Math.max(...points.map((p) => p.visitors)), true);
	const values = points.map((p) => p.value);
	if (average != null) values.push(average);
	const high = Math.max(...values),
		low = Math.min(...values);
	const scale = step(high - low || high, false);
	const base = high === low ? 0 : Math.floor(low / scale) * scale;
	const yStep = step(high - base, false);
	const y = (value: number) =>
		Math.max(0, h - (h * (value - base)) / (4 * yStep));
	const max = Math.max(0, ...points.map((p) => p.size ?? 0));
	const placed = plotPositions(
		points.map((p) => ({
			key: p.key,
			x: (p.visitors * w) / (4 * xStep),
			y: y(p.value),
		})),
		w,
		h,
	);
	const captions = labels(placed, w, h);
	return (
		<div ref={box} className="min-w-0">
			<div className={`${line} ${subtle}`}>
				<span>{label}</span>
				<span>Visitors →</span>
			</div>
			<svg
				width="100%"
				viewBox={`0 0 ${width} ${h + 76}`}
				className="text-[11px] tabular-nums"
			>
				<title>
					{`Channel opportunities by visitor count and ${label.toLowerCase()}`}
				</title>
				<g transform={`translate(${left},${top})`}>
					{ticks.map((i) => (
						<g key={i} fill="var(--chart-line-muted)">
							<path
								d={`M0 ${(h * i) / 4}H${w} M${(w * i) / 4} 0V${h}`}
								stroke="var(--chart-grid)"
							/>
							<text x={-23} y={(h * (4 - i)) / 4 + 4} textAnchor="end">
								{(rate ? percent : compact).format(base + yStep * i)}
							</text>
							{w > 300 || i % 2 === 0 ? (
								<text x={(w * i) / 4} y={h + 40} textAnchor="middle">
									{compact.format(xStep * i)}
								</text>
							) : null}
						</g>
					))}
					{average != null ? (
						<line
							x1={0}
							x2={w}
							y1={y(average)}
							y2={y(average)}
							stroke="var(--chart-line-muted)"
							strokeDasharray="4 5"
						/>
					) : null}
					{captions.map((p) =>
						p?.leader ? (
							<line
								key={p.key}
								x1={p.cx}
								y1={p.cy}
								x2={p.x}
								y2={p.y}
								stroke={colors[p.key]}
								strokeDasharray="2 3"
							/>
						) : null,
					)}
					{placed.map((p) =>
						p.cx === p.x && p.cy === p.y ? null : (
							<g key={p.key} stroke={colors[p.key]}>
								<line x1={p.x} x2={p.cx} y1={p.y} y2={p.cy} />
								<circle cx={p.x} cy={p.y} r={2} fill={colors[p.key]} />
							</g>
						),
					)}
					{placed.map(({ cx, cy, key }, i) => {
						const point = points[i];
						if (!point) return null;
						const radius =
							point.size == null
								? 9
								: point.size > 0
									? Math.max(3, 16 * Math.sqrt(point.size / max))
									: 5;
						return (
							<g key={key} transform={`translate(${cx},${cy})`}>
								{key === selected ? (
									<circle
										r={19}
										fill="none"
										stroke={colors[key]}
										strokeWidth={2}
									/>
								) : null}
								<circle
									r={radius}
									fill={colors[key]}
									fillOpacity={
										point.size != null && point.size <= 0
											? 0
											: key === selected
												? 1
												: 0.68
									}
									stroke={colors[key]}
									strokeWidth={2}
								/>
								<foreignObject
									x={-hit}
									y={-hit}
									width={2 * hit}
									height={2 * hit}
								>
									{point.control}
								</foreignObject>
							</g>
						);
					})}
					{captions.map((p) =>
						p ? (
							<text
								key={p.key}
								data-channel={p.key}
								x={p.x}
								y={p.y + 4}
								textAnchor="middle"
								fill="currentColor"
								stroke="var(--card)"
								strokeWidth={4}
								paintOrder="stroke"
								className="font-medium"
							>
								{CHANNEL_LABELS[p.key]}
							</text>
						) : null,
					)}
				</g>
			</svg>
		</div>
	);
}

export function Momentum({
	days,
	series,
	selected,
	metric,
	controls,
	caption,
}: {
	days: string[];
	series: Daily[];
	selected: Channel | null;
	metric: string;
	controls: ReactNode;
	caption: string;
}) {
	const { box, width } = usePlot();
	const [outcomes, setOutcomes] = useState(false);
	const [index, setIndex] = useState<number | null>(null);
	const last = days.length - 1,
		active = Math.min(index ?? last, last);
	const rows = series
		.map(({ key, visitors, outcomes: conversions }) => ({
			key,
			values: outcomes ? conversions : visitors,
		}))
		.sort((a, b) => Number(a.key === selected) - Number(b.key === selected));
	const h = 163,
		w = width - 68,
		left = 43;
	const tick = step(
		Math.max(0, ...rows.flatMap((r) => r.values.map((v) => v ?? 0))),
		true,
	);
	const x = (i: number) => (last === 0 ? w / 2 : (w * i) / last);
	const y = (v: number) => h - (h * v) / (tick * 4);
	const stops = Math.min(last, Math.max(1, Math.floor(w / 95)));
	const axis = Array.from({ length: stops + 1 }, (_, i) =>
		stops ? Math.round((last * i) / stops) : 0,
	);
	const date = new Intl.DateTimeFormat("en-US", {
		timeZone: "UTC",
		month: "short",
		day: "numeric",
	});
	const metricLabel = outcomes ? metric : "Visitors";
	return (
		<section className={panel} aria-label="Channel momentum">
			<div className={line}>
				<div>
					<h2 className={title}>Channel momentum</h2>
					<p className={note}>{caption}</p>
				</div>
				<fieldset aria-label="Daily metric" className="flex flex-wrap gap-1">
					{["Visitors", metric].map((name, i) => (
						<button
							type="button"
							className="cursor-pointer rounded-lg px-3 py-2 text-sm hover:bg-muted aria-pressed:bg-accent aria-pressed:font-medium aria-pressed:text-accent-foreground"
							key={name}
							aria-pressed={metricLabel === name}
							onClick={() => setOutcomes(i === 1)}
						>
							{name}
						</button>
					))}
				</fieldset>
			</div>
			<div className="my-3 flex flex-wrap items-center gap-1">{controls}</div>
			{!series.length ? (
				<p className={note}>
					Daily channel data is unavailable for this audience.
				</p>
			) : (
				<div ref={box} className="min-w-0">
					<svg
						width="100%"
						viewBox={`0 0 ${width} ${h + 48}`}
						className="text-[11px] tabular-nums"
						onPointerMove={(event) => {
							const rect = event.currentTarget.getBoundingClientRect();
							setIndex(
								Math.min(
									last,
									Math.max(
										0,
										Math.round(
											((((event.clientX - rect.left) * width) / rect.width -
												left) *
												last) /
												w,
										),
									),
								),
							);
						}}
					>
						<title>{`Daily ${metricLabel.toLowerCase()} by channel`}</title>
						<g transform={`translate(${left},10)`}>
							{ticks.map((i) => (
								<g key={i}>
									<path
										d={`M0 ${(h * i) / 4}H${w}`}
										stroke="var(--chart-grid)"
									/>
									<text
										x={-10}
										y={(h * (4 - i)) / 4 + 4}
										fill="var(--chart-line-muted)"
										textAnchor="end"
									>
										{compact.format(tick * i)}
									</text>
								</g>
							))}
							{axis.map((i) => (
								<text
									key={i}
									x={x(i)}
									y={h + 24}
									textAnchor="middle"
									fill="var(--chart-line-muted)"
								>
									{date.format(new Date(days[i] ?? ""))}
								</text>
							))}
							<line
								x1={x(active)}
								x2={x(active)}
								y2={h}
								stroke="var(--chart-line-muted)"
								strokeDasharray="4 4"
							/>
							{rows.map(({ key, values }) => {
								const current = values[active];
								const path = values
									.map((v, i) =>
										v == null
											? ""
											: `${(values[i - 1] == null ? "M" : "L") + x(i)} ${y(v)}`,
									)
									.join(" ");
								return (
									<g key={key} stroke={colors[key]}>
										<path
											data-channel={key}
											fill="none"
											d={path}
											strokeOpacity={key === selected ? 1 : 0.58}
											strokeWidth={key === selected ? 3 : 1.75}
											strokeLinecap="round"
											strokeLinejoin="round"
										/>
										{current != null ? (
											<circle
												cx={x(active)}
												cy={y(current)}
												r={key === selected ? 4 : 2.5}
												fill="var(--card)"
												strokeWidth={2}
											/>
										) : null}
									</g>
								);
							})}
						</g>
					</svg>
					<div className={`${line} text-sm tabular-nums`}>
						<div className="flex items-center gap-2 font-medium">
							{days[active]}
							{last > 0 ? (
								<input
									aria-label="Inspect day"
									aria-valuetext={days[active]}
									className="w-24 cursor-pointer accent-primary"
									type="range"
									min={0}
									max={last}
									value={active}
									onChange={(event) => setIndex(Number(event.target.value))}
								/>
							) : null}
						</div>
						<div className="flex flex-wrap gap-x-4 gap-y-2" aria-live="polite">
							{series.map((r) => {
								const n = (outcomes ? r.outcomes : r.visitors)[active];
								return (
									<span key={r.key} className="inline-flex items-center gap-1">
										<Dot channel={r.key} />
										{CHANNEL_LABELS[r.key]}{" "}
										<strong>{n == null ? "–" : count(n)}</strong>
									</span>
								);
							})}
						</div>
					</div>
				</div>
			)}
		</section>
	);
}
