import { formatNumber } from "@/lib/format";
import { KIND_LABELS, type Kind } from "@/lib/query-state";

export type TrafficDay = {
	date: string;
	counts: Record<Kind, number>;
	total: number;
};
export const trafficTones = {
	person: "fill-[var(--chart-line)]",
	agent: "fill-[var(--chart-bar)]",
	bot: "fill-[var(--chart-rate)]",
	crawler: "fill-[var(--chart-goal)]",
};
export function TrafficBars({
	rows,
	kinds,
	peak,
	tone = trafficTones,
	compact = false,
}: {
	rows: TrafficDay[];
	kinds: Kind[];
	peak: number | null;
	tone?: Record<Kind, string>;
	compact?: boolean;
}) {
	const width =
		rows.length > 90 ? 10 : compact ? 9.5 : rows.length === 1 ? 2 : 8;
	return (
		<svg
			aria-hidden="true"
			className={compact ? "h-16 w-full" : "h-48 w-full"}
			viewBox={`0 0 ${rows.length * 10} 100`}
			preserveAspectRatio="none"
		>
			{rows.map((row, i) => {
				if (!row.total) return null;
				let offset = 100;
				return (
					<g key={row.date}>
						{!compact ? (
							<title>
								{[
									row.date,
									...kinds.map(
										(k) => `${KIND_LABELS[k]} · ${formatNumber(row.counts[k])}`,
									),
								].join("\n")}
							</title>
						) : null}
						{kinds.map((k) => {
							const height = 100 * (row.counts[k] / (peak ?? row.total));
							offset -= height;
							return (
								<rect
									key={k}
									x={i * 10 + (compact ? 0 : (10 - width) / 2)}
									y={offset}
									width={width}
									height={height}
									className={tone[k]}
								/>
							);
						})}
					</g>
				);
			})}
		</svg>
	);
}
