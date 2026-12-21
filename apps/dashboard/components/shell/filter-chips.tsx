"use client";

import { X } from "lucide-react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { Badge } from "@/components/ui/badge";
import { INLINE_MAX, VisitorText } from "@/components/visitor-text";
import {
	FILTER_DIMENSION_LABELS,
	filterToParam,
	hrefWith,
	OPERATOR_WORDS,
	parseFilters,
	withoutFilter,
} from "@/lib/query-state";
import { cn } from "@/lib/utils";

/**
 * The filters in the address, as chips. A value is written by a stranger, so
 * it goes through VisitorText, cut short with the whole value one press away,
 * and is never a link.
 * The only link on a chip is the one that removes it.
 */
export function FilterChips({ summary = false }: { summary?: boolean }) {
	const pathname = usePathname();
	const params = useSearchParams();
	const filters = parseFilters(params);
	if (filters.length === 0) return null;
	return (
		<ul
			aria-label="Filters"
			className={cn(
				"flex flex-wrap items-center gap-1.5",
				summary && "min-w-0 basis-full",
			)}
		>
			{filters.map((filter, index) => (
				<li key={filterToParam(filter)} className="min-w-0 max-w-full">
					<Badge
						variant="secondary"
						className={cn(
							"gap-1.5 py-1",
							summary
								? "max-w-full text-sm whitespace-normal [&_button]:min-h-6"
								: "max-w-56",
						)}
					>
						<span className="shrink-0 text-muted-foreground">
							{FILTER_DIMENSION_LABELS[filter.dimension]}{" "}
							{OPERATOR_WORDS[filter.operator]}
						</span>
						<VisitorText
							value={filter.value}
							wrap={summary && filter.value.length <= INLINE_MAX}
							className={summary ? "min-w-0 max-w-56" : undefined}
						/>
						<Link
							href={hrefWith(pathname, withoutFilter(params, index))}
							aria-label={`Remove the filter ${FILTER_DIMENSION_LABELS[filter.dimension]} ${OPERATOR_WORDS[filter.operator]} ${filter.value}`}
							className="inline-flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:text-foreground focus-visible:outline-2"
						>
							<X aria-hidden="true" className="size-4" />
						</Link>
					</Badge>
				</li>
			))}
		</ul>
	);
}
