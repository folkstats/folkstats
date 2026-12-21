"use client";
import { useState } from "react";
import { difference } from "@/components/comparison";
import { formatMoney } from "@/lib/currency";
import { formatNumber } from "@/lib/format";

type Value = number | null;
export type DailyMetric = {
	name: string;
	earlier: Value;
	later: Value;
	values: Value[];
	money?: { currency: string; digits: number };
	percent?: boolean;
	decimal?: boolean;
};
function print(m: DailyMetric, n: Value, delta = false) {
	if (n == null) return "–";
	if (m.percent)
		return delta
			? difference(n * 100)
			: n.toLocaleString("en-US", {
					style: "percent",
					maximumFractionDigits: 2,
				});
	if (m.decimal)
		return n.toLocaleString("en-US", {
			maximumFractionDigits: 2,
			signDisplay: delta ? "exceptZero" : "auto",
		});
	if (!Number.isSafeInteger(n)) return "–";
	return (
		(delta && n > 0 ? "+" : "") +
		(m.money
			? formatMoney(n, m.money.currency, m.money.digits, "symbol")
			: formatNumber(n))
	);
}

function Plot({
	metric: m,
	days,
	boundary,
	showDates,
}: {
	metric: DailyMetric;
	days: string[];
	boundary: string;
	showDates: boolean;
}) {
	const [active, setActive] = useState<number | null>(null);
	const n = days.length / 2;
	const dates = (i: number) =>
		n > 1 ? `${days[i]} to ${days[i + n - 1]}` : days[i];
	const values = m.values.filter((v) => v !== null);
	const min = Math.min(0, ...values),
		max = Math.max(0, ...values);
	const y = (v: number) => 158 - (146 * (v - min)) / (max - min || 1);
	const x = (i: number) =>
		(i < n ? 0 : 420) + (n === 1 ? 190 : (380 * (i % n)) / (n - 1));
	const selected = active ?? days.length - 1;
	const color = m.money
		? "var(--chart-bar)"
		: m.percent || m.decimal
			? "var(--chart-rate)"
			: "var(--chart-line)";
	return (
		<>
			<div className="my-4 flex flex-col gap-1 text-xs text-muted-foreground sm:flex-row sm:items-center sm:justify-between sm:gap-2">
				<span>Dashed · {showDates ? dates(0) : "Prior"}</span>
				<span className="font-medium text-foreground">{boundary}</span>
				<span>Solid · {showDates ? dates(n) : "Current"}</span>
			</div>
			<div className="relative flex items-stretch gap-3">
				<div
					aria-hidden="true"
					className="flex flex-col justify-between py-1 text-right text-xs text-muted-foreground tabular-nums"
				>
					<span>{print(m, max)}</span>
					<span>{print(m, min)}</span>
				</div>
				<svg
					aria-hidden="true"
					className="h-44 min-w-0 flex-1 overflow-visible"
					viewBox="0 0 800 170"
					preserveAspectRatio="none"
					data-testid="change-plot"
					onPointerLeave={() => setActive(null)}
					onPointerMove={(event) => {
						const rect = event.currentTarget.getBoundingClientRect();
						const position = ((event.clientX - rect.left) * 800) / rect.width;
						const right = position >= 400;
						const nearest = Math.round(
							Math.max(0, Math.min(1, (position - (right ? 420 : 0)) / 380)) *
								(n - 1),
						);
						setActive(nearest + (right ? n : 0));
					}}
				>
					{[12, 48.5, 85, 121.5, 158].map((height) => (
						<line
							key={height}
							x1={0}
							x2={800}
							y1={height}
							y2={height}
							stroke="var(--chart-grid)"
						/>
					))}
					<line x1={0} x2={800} y1={y(0)} y2={y(0)} stroke="var(--border)" />
					<line
						x1={400}
						x2={400}
						y1={0}
						y2={170}
						stroke="var(--muted-foreground)"
						strokeDasharray="3 5"
					/>
					{[0, n].map((start) => {
						const a = m.values.slice(start, start + n);
						const stroke = start === 0 ? "var(--chart-line-muted)" : color;
						const d = a
							.map((v, i) =>
								v == null
									? ""
									: `${a[i - 1] == null ? "M" : "L"}${x(i + start)} ${y(v)}`,
							)
							.join(" ");
						return (
							<g key={start}>
								{start && a.every((v) => v != null) ? (
									<path
										d={`${d} L800 ${y(0)} L420 ${y(0)} Z`}
										fill={color}
										opacity=".10"
									/>
								) : null}
								<path
									d={d}
									fill="none"
									stroke={stroke}
									strokeWidth="2.5"
									strokeDasharray={start ? undefined : "6 6"}
									strokeLinejoin="round"
									vectorEffect="non-scaling-stroke"
								/>
								{a.map((v, i) =>
									v != null &&
									(i + start === selected ||
										n < 16 ||
										(a[i - 1] == null && a[i + 1] == null)) ? (
										<circle
											key={days[i + start]}
											cx={x(i + start)}
											cy={y(v)}
											r={i + start === selected ? 5 : 3}
											fill={stroke}
										/>
									) : null,
								)}
							</g>
						);
					})}
					{active != null ? (
						<line
							x1={x(active)}
							x2={x(active)}
							y1="0"
							y2="170"
							stroke="var(--muted-foreground)"
							strokeDasharray="3 3"
						/>
					) : null}
				</svg>
			</div>
			<div className="mt-2 text-right text-xs text-muted-foreground tabular-nums">
				{days[selected]} · {m.name}{" "}
				<strong className="text-foreground">
					{print(m, m.values[selected] ?? null)}
				</strong>
			</div>
			<details className="mt-2 text-sm">
				<summary className="cursor-pointer text-muted-foreground">
					Daily values
				</summary>
				<table className="mt-3 w-full text-right tabular-nums">
					<thead>
						<tr>
							<th className="text-left">Date</th>
							<th>{m.name}</th>
						</tr>
					</thead>
					<tbody>
						{days.map((day, i) => (
							<tr className="border-t" key={day}>
								<td className="py-1 text-left">{day}</td>
								<td>{print(m, m.values[i] ?? null)}</td>
							</tr>
						))}
					</tbody>
				</table>
			</details>
		</>
	);
}
export function DailyResults({
	metrics,
	days,
	boundary,
	showDates = false,
}: {
	metrics: DailyMetric[];
	days: string[];
	boundary: string;
	showDates?: boolean;
}) {
	const [name, choose] = useState(metrics[0]?.name ?? "Visitors");
	const metric = metrics.find((m) => m.name === name) ?? metrics[0];
	if (!metric) return null;
	return (
		<>
			<fieldset
				aria-label="Daily measure"
				className="mt-4 grid grid-cols-2 gap-1 md:grid-cols-[repeat(auto-fit,minmax(120px,1fr))]"
			>
				{metrics.map((m) => {
					const delta =
						m.earlier != null && m.later != null ? m.later - m.earlier : null;
					return (
						<button
							type="button"
							className="rounded-xl border border-transparent p-3 text-left tabular-nums hover:bg-muted aria-pressed:border-primary/40 aria-pressed:bg-accent/70"
							key={m.name}
							aria-pressed={metric === m}
							onClick={() => choose(m.name)}
						>
							<span className="block text-xs text-muted-foreground">
								{m.name}
							</span>
							<strong className="my-1 block text-xl tracking-tight wrap-anywhere">
								{print(m, m.later)}
							</strong>
							<span className="block text-xs text-muted-foreground">
								From {print(m, m.earlier)}
							</span>
							<span
								className={`text-xs font-medium ${!delta ? "text-muted-foreground" : delta > 0 ? "text-[var(--positive)]" : "text-destructive"}`}
							>
								{print(m, delta, true)}
							</span>
						</button>
					);
				})}
			</fieldset>
			<Plot
				key={metric.name}
				metric={metric}
				days={days}
				boundary={boundary}
				showDates={showDates}
			/>
		</>
	);
}
