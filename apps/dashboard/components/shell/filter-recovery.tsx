import Link from "next/link";
import { Suspense } from "react";
import { hrefWith } from "@/lib/query-state";
import { FilterChips } from "./filter-chips";
import { SiteHeading } from "./site-heading";

export function FilterLimit({
	site,
}: {
	site: { name: string; hostnames?: string[] };
}) {
	return (
		<div className="space-y-4">
			<SiteHeading name={site.name} hostname={site.hostnames?.[0]} />
			<p className="text-sm" role="alert">
				Too many filters. Remove one filter to continue.
			</p>
			<Suspense fallback={null}>
				<FilterChips />
			</Suspense>
		</div>
	);
}

export function FilterRecovery({
	pathname,
	unsupported,
	recovery,
}: {
	pathname: string;
	unsupported: string[];
	recovery: URLSearchParams;
}) {
	return (
		<div
			data-testid="filters-left-out"
			className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm"
		>
			<span>
				Unavailable for {unsupported.join(", ")} · Net, customer rate and
				revenue per visitor
			</span>
			<Link
				prefetch={false}
				href={hrefWith(pathname, recovery)}
				className="underline underline-offset-4"
			>
				Remove unsupported filters
			</Link>
		</div>
	);
}
