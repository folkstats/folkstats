"use client";
import Link from "next/link";
import { useState } from "react";
import {
	FILTER_DIMENSION_LABELS,
	hrefWith,
	MAX_FILTERS,
	parseFilters,
	withFilter,
	withoutFilter,
} from "@/lib/query-state";

const input = "h-9 min-w-0 w-full rounded-lg border bg-background px-2 text-sm";
const dimensions = ["device", "browser", "os", "country"] as const;

/** Only exact opening-session filters. Empty values clear that dimension. */
export function Audience({
	pathname,
	query,
}: {
	pathname: string;
	query: string;
}) {
	const params = new URLSearchParams(query);
	const filters = parseFilters(params);
	const [changes, setChanges] = useState<
		Partial<Record<(typeof dimensions)[number], string>>
	>({});
	let next = params;
	let full = false;
	for (const dimension of dimensions) {
		const change = changes[dimension];
		if (change === undefined) continue;
		for (let i = parseFilters(next).length - 1; i >= 0; i--) {
			if (parseFilters(next)[i]?.dimension === dimension)
				next = withoutFilter(next, i);
		}
		const value = change.trim();
		if (!value) continue;
		if (parseFilters(next).length >= MAX_FILTERS - 1) full = true;
		next = withFilter(next, {
			dimension,
			operator: "eq",
			value:
				dimension === "country"
					? value.toLowerCase() === "unknown"
						? "unknown"
						: value.toUpperCase()
					: value,
		});
	}
	return (
		<div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-[repeat(4,minmax(0,1fr))_auto] lg:items-end">
			{dimensions.map((dimension) => {
				const current = filters.find(
					(f) => f.dimension === dimension && f.operator === "eq",
				)?.value;
				const value = changes[dimension] ?? current ?? "";
				const change = (value: string) =>
					setChanges((old) => ({ ...old, [dimension]: value }));
				return (
					<label
						htmlFor={`audience-${dimension}`}
						className="min-w-0 space-y-1"
						key={dimension}
					>
						<span className="block text-muted-foreground">
							{FILTER_DIMENSION_LABELS[dimension]}
						</span>
						{dimension === "device" ? (
							<select
								id={`audience-${dimension}`}
								className={input}
								value={value}
								onChange={(event) => change(event.target.value)}
							>
								<option value="">All devices</option>
								<option value="mobile">Mobile</option>
								<option value="desktop">Desktop</option>
								<option value="tablet">Tablet</option>
								<option value="unknown">Unknown</option>
							</select>
						) : (
							<input
								id={`audience-${dimension}`}
								className={input}
								value={value}
								onChange={(event) => change(event.target.value)}
								maxLength={dimension === "country" ? 7 : 80}
								placeholder={
									dimension === "country"
										? "SE or unknown"
										: dimension === "browser"
											? "Chrome"
											: "Android"
								}
							/>
						)}
					</label>
				);
			})}
			{full ? (
				<span>Remove a filter first.</span>
			) : (
				<Link
					className="inline-flex h-9 items-center justify-center rounded-lg border px-3 text-sm hover:bg-muted"
					prefetch={false}
					href={hrefWith(pathname, next)}
				>
					Apply filters
				</Link>
			)}
		</div>
	);
}
