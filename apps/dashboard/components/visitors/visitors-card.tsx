import { ArrowDown } from "lucide-react";
import Link from "next/link";
import { DataCard } from "@/components/data-card";
import { hrefWith } from "@/lib/query-state";
import { type LoadedVisitors, VISITORS_FAILURE_WORDS } from "@/lib/visitors";
import {
	ACTOR_SORTS,
	type VisitorsView,
	withAfter,
	withoutAfter,
	withSort,
} from "@/lib/visitors-view";
import { VisitorsTable } from "./visitors-table";

/**
 * The card of the Visitors page (#78). The sort and the pages are links to
 * this same page with a changed query, so the view is in the address and no
 * script is needed. "Next" carries the cursor the API gave, as it came, and
 * "Back to the first page" drops it, because a signed cursor cannot go
 * backwards. A list that is empty in the range is the card's empty state, and
 * a failure is its error state with a plain sentence.
 */
export function VisitorsCard({
	slug,
	pathname,
	params,
	view,
	loaded,
}: {
	slug: string;
	pathname: string;
	params: URLSearchParams;
	view: VisitorsView;
	loaded: LoadedVisitors;
}) {
	const first = withoutAfter(params);
	if (!loaded.ok) {
		return (
			<div className="space-y-3">
				<DataCard
					name="visitors"
					title="Visitors"
					state={{
						kind: "error",
						message: VISITORS_FAILURE_WORDS[loaded.failure],
					}}
				/>
				{view.after !== null ? (
					<p className="text-sm">
						<Link
							href={hrefWith(pathname, first)}
							className="text-muted-foreground hover:text-foreground"
						>
							Back to the first page
						</Link>
					</p>
				) : null}
			</div>
		);
	}
	const { rows, next_cursor: next, range } = loaded.data;
	if (rows.length === 0 && view.after === null) {
		return (
			<DataCard
				name="visitors"
				title="Visitors"
				state={{
					kind: "empty",
					message:
						view.filters.length === 0
							? "No visitors in this range."
							: "No visitors in this range match these filters.",
				}}
			/>
		);
	}
	const sortLink = (sort: (typeof ACTOR_SORTS)[number]) => (
		<Link
			key={sort.value}
			href={hrefWith(pathname, withSort(params, sort.value))}
			aria-current={sort.value === view.sort ? "true" : undefined}
			className="inline-flex min-h-8 items-center gap-0.5 rounded-sm underline decoration-muted-foreground/50 underline-offset-4 hover:decoration-foreground aria-[current=true]:no-underline"
		>
			{sort.label}
			{sort.value === view.sort ? (
				<ArrowDown aria-hidden="true" className="size-3" />
			) : null}
		</Link>
	);
	return (
		<DataCard
			name="visitors"
			title="Visitors"
			state={{ kind: "ready" }}
			className="gap-2 max-[390px]:[&_[data-slot=card-header]]:px-3 max-[390px]:[&_[data-slot=card-content]]:px-3"
		>
			<div className="space-y-3">
				{rows.length === 0 ? (
					<>
						<nav aria-label="Sort by" className="flex flex-wrap gap-3 text-sm">
							{ACTOR_SORTS.map(sortLink)}
						</nav>
						<p className="text-sm text-muted-foreground">
							There are no more visitors in this list.
						</p>
					</>
				) : (
					<VisitorsTable
						sort={{ current: view.sort, link: sortLink }}
						rows={rows}
						timeZone={range.time_zone}
						slug={slug}
						params={params}
					/>
				)}
				{view.after !== null || next !== null ? (
					<nav
						aria-label="Visitors pages"
						className="flex items-center justify-between text-sm"
					>
						{view.after !== null ? (
							<Link
								href={hrefWith(pathname, first)}
								className="text-muted-foreground hover:text-foreground"
							>
								Back to the first page
							</Link>
						) : (
							<span />
						)}
						{next !== null ? (
							<Link
								href={hrefWith(pathname, withAfter(params, next))}
								className="text-muted-foreground hover:text-foreground"
							>
								Next
							</Link>
						) : null}
					</nav>
				) : null}
			</div>
		</DataCard>
	);
}
