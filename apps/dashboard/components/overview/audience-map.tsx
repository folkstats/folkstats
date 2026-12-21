"use client";
import { useEffect, useRef } from "react";
import { MapView } from "@/components/live-globe";
import { formatNumber } from "@/lib/format";
import { target } from "@/lib/live-globe";

const regions = new Intl.DisplayNames("en", {
	type: "region",
	fallback: "none",
});

/** Only country aggregates cross into the globe. Period totals have no recent activity. */
export function AudienceMap({
	rows,
	more,
}: {
	rows: { country: string; visitors: number }[];
	more: boolean;
}) {
	const aim = useRef<((lon: number, lat: number) => void) | null>(null);
	const first = rows[0]?.country;
	useEffect(() => {
		const place = first && target(first);
		if (place) aim.current?.(place.lon, place.lat);
	}, [first]);
	return (
		<section
			aria-label="Audience"
			className="grid min-w-0 grid-cols-[48%_1fr] items-center gap-3"
		>
			<MapView
				rows={rows.map((row) => ({ ...row, recent: 0 }))}
				aim={aim}
				report
				paused
			/>
			<div className="min-w-0 space-y-2 pr-2 text-sm">
				<h3 className="font-semibold tracking-tight">Countries</h3>
				<div className="max-h-32 overflow-y-auto overscroll-contain text-xs tabular-nums">
					{rows.map(({ country, visitors }) => {
						const name = regions.of(country) ?? country;
						const place = target(country);
						return (
							<button
								key={country}
								type="button"
								disabled={!place}
								className="flex w-full items-center justify-between gap-1 rounded-md py-1.5 pr-1 text-left enabled:hover:bg-accent"
								onClick={() => {
									if (place) aim.current?.(place.lon, place.lat);
								}}
							>
								<span className="truncate">{name}</span>
								<strong>{formatNumber(visitors)}</strong>
							</button>
						);
					})}
				</div>
				<p className="text-xs text-muted-foreground">
					{more ? "Top 100 rows · " : ""}Map by Natural Earth
				</p>
			</div>
		</section>
	);
}
