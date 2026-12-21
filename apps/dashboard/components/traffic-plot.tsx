"use client";

import { useState } from "react";
import { TrafficBars, type TrafficDay } from "@/components/traffic-bars";
import { formatNumber } from "@/lib/format";
import type { Kind } from "@/lib/query-state";

// Only daily aggregates are needed in the interactive chart.
export function TrafficPlot({
	rows,
	kinds,
	peak,
}: {
	rows: TrafficDay[];
	kinds: Kind[];
	peak: number;
}) {
	const [share, setShare] = useState(false);
	const shares = kinds.length > 1 && share;
	return (
		<div className="space-y-3">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<h3 className="text-sm font-medium">
					{shares ? "Share of daily events" : "Daily events"}
				</h3>
				{kinds.length > 1 ? (
					<fieldset
						aria-label="Chart scale"
						className="flex gap-1 rounded-lg bg-muted p-1 text-sm"
					>
						{["Events", "Share"].map((label) => (
							<button
								type="button"
								key={label}
								aria-pressed={shares === (label === "Share")}
								onClick={() => setShare(label === "Share")}
								className="rounded-md px-3 py-1 text-muted-foreground aria-pressed:bg-card aria-pressed:font-medium aria-pressed:text-foreground aria-pressed:shadow-sm"
							>
								{label}
							</button>
						))}
					</fieldset>
				) : null}
			</div>
			<div className="flex items-stretch gap-2">
				<div className="flex flex-col justify-between text-right text-xs text-muted-foreground tabular-nums">
					<span>{shares ? "100%" : formatNumber(peak)}</span>
					{shares || peak % 2 === 0 ? (
						<span>{shares ? "50%" : formatNumber(peak / 2)}</span>
					) : null}
					<span>{shares ? "0%" : "0"}</span>
				</div>
				<div className="relative min-w-0 flex-1 border-y before:absolute before:inset-x-0 before:top-1/2 before:border-t before:border-dashed">
					<div className="relative">
						<TrafficBars
							rows={rows}
							kinds={kinds}
							peak={shares ? null : peak}
						/>
					</div>
				</div>
			</div>
		</div>
	);
}
