import { formatNumber } from "@/lib/format";

type Item = { dataKey?: unknown; value?: unknown };

/**
 * The tooltip of every chart. A label and a series name can come from a
 * visitor, so both are React text. Nothing here sets HTML. A tooltip shows on
 * hover and cannot hold a control, so it wraps the value on two lines at
 * most, and the whole value is in the table under the chart.
 */
export function ChartTooltip({
	active,
	payload,
	coverage,
	label,
	names,
	format = formatNumber,
}: {
	active?: boolean;
	payload?: readonly Item[];
	label?: unknown;
	coverage?: Map<string, string[]>;
	names: Record<string, string>;
	/** How a value is printed. A number unless the chart holds money. */
	format?: (value: number, key: string) => string;
}) {
	if (!active || !payload || payload.length === 0) return null;
	return (
		<div
			data-slot="chart-tooltip"
			className="max-w-64 rounded-md border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md"
		>
			<p className="mb-1 line-clamp-2 font-medium break-all [unicode-bidi:isolate]">
				{String(label ?? "")}
			</p>
			<ul className="space-y-0.5">
				{payload.map((item) => {
					const key = String(item.dataKey);
					const source = coverage?.get(String(label))?.[
						key === "current" ? 0 : 1
					];
					return (
						<li key={key} className="flex justify-between gap-4">
							<span className="line-clamp-2 break-all text-muted-foreground [unicode-bidi:isolate]">
								{names[key] ?? key}
								{source ? ` · ${source}` : ""}
							</span>
							<span className="tabular-nums">
								{typeof item.value === "number"
									? format(item.value, key)
									: String(item.value ?? (coverage ? "Unavailable" : ""))}
							</span>
						</li>
					);
				})}
			</ul>
		</div>
	);
}
