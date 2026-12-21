import { Suspense } from "react";
import { DateRange } from "./date-range";
import { FilterChips } from "./filter-chips";

/**
 * The date range and the filter chips. A page puts this on itself when it
 * honours both. A page that does not must not show it, because a control that
 * changes nothing looks like it works. A site's Overview (#33) and the kit
 * page show it.
 */
export function PageControls() {
	return (
		<div className="flex flex-wrap items-center justify-between gap-2">
			<Suspense fallback={null}>
				<FilterChips />
			</Suspense>
			<Suspense fallback={null}>
				<DateRange />
			</Suspense>
		</div>
	);
}
