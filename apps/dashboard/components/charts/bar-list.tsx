import { VisitorText } from "@/components/visitor-text";
import { formatNumber } from "@/lib/format";
import { ChartFrame } from "./chart-frame";

export type BarRow = { label: string; value: number };

/**
 * A horizontal bar list for a breakdown, such as pages or sources. A label
 * can be written by a visitor, so it goes through VisitorText, cut short with
 * the whole value one press away. It is never a link. Plain markup, so it needs no script.
 */
export function BarList({
	title,
	rows,
	valueLabel,
	rowLabel = "Name",
}: {
	title: string;
	rows: readonly BarRow[];
	valueLabel: string;
	rowLabel?: string;
}) {
	if (rows.length === 0)
		return <p className="text-sm text-muted-foreground">No data yet.</p>;
	const max = Math.max(0, ...rows.map((row) => row.value));
	return (
		<ChartFrame
			title={title}
			table={{
				columns: [rowLabel, valueLabel],
				rows: rows.map((row) => [row.label, row.value]),
			}}
		>
			<ul className="space-y-2">
				{rows.map((row, i) => {
					const share =
						max === 0 ? 0 : Math.round((Math.max(0, row.value) / max) * 100);
					return (
						<li
							// biome-ignore lint/suspicious/noArrayIndexKey: two rows can share a label
							key={i}
							data-slot="bar-list-item"
							className="relative flex items-center justify-between gap-4 text-sm"
						>
							{/* A rect and not a style attribute, which the policy refuses. */}
							<svg
								data-slot="bar-list-bar"
								aria-hidden="true"
								className="absolute inset-0 size-full fill-foreground/15"
							>
								<rect width={`${share}%`} height="100%" rx="6" />
							</svg>
							<span
								data-slot="bar-list-label"
								className="relative min-w-0 px-2 py-1"
							>
								<VisitorText value={row.label} />
							</span>
							<span className="relative px-2 tabular-nums">
								{formatNumber(row.value)}
							</span>
						</li>
					);
				})}
			</ul>
		</ChartFrame>
	);
}
