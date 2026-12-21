import { Archive, ArrowDown, ArrowUp, Search } from "lucide-react";
import Link from "next/link";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { hrefWith } from "@/lib/query-state";
import {
	directionWords,
	SITE_SORTS,
	type SitesView,
	sitesParams,
	withArchived,
	withSort,
} from "@/lib/sites-view";

const PATHNAME = "/";

/**
 * The search, the sort and the archived switch. Nothing here needs a script.
 * The search is a form that reads the address (method get), with the sort and
 * the switch carried in hidden fields that hold only values from the fixed
 * lists. The sort and the switch are plain links to this page with the view
 * changed, written by `sitesParams`, so the visitor's text can only be a value
 * inside the query string, which URLSearchParams encodes. A link sends the
 * search along and the form sends the sort along.
 */
export function SitesControls({ view }: { view: SitesView }) {
	const archiveLabel = view.archived
		? "Hide archived sites"
		: "Show archived sites";
	return (
		<div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
			<form method="get" className="flex gap-2">
				{view.all && <input type="hidden" name="sites" value="all" />}
				{view.sort !== "visitors" ? (
					<input type="hidden" name="sort" value={view.sort} />
				) : null}
				{sitesParams(view).has("direction") ? (
					<input type="hidden" name="direction" value={view.direction} />
				) : null}
				{view.archived ? (
					<input type="hidden" name="archived" value="1" />
				) : null}
				<Input
					type="search"
					name="q"
					defaultValue={view.q}
					maxLength={100}
					aria-label="Find a site"
					placeholder="Name or domain"
					className="w-full sm:w-64 [&::-webkit-search-cancel-button]:hidden"
				/>
				<Button
					type="submit"
					variant="outline"
					size="icon"
					aria-label="Search"
					title="Search"
				>
					<Search aria-hidden="true" />
				</Button>
			</form>
			<nav
				aria-label="Sort sites"
				className="flex flex-wrap items-center gap-1 text-sm"
			>
				{SITE_SORTS.map((sort) => {
					const current = view.sort === sort.value;
					const Arrow = view.direction === "asc" ? ArrowUp : ArrowDown;
					return (
						<Link
							prefetch={false}
							key={sort.value}
							href={hrefWith(PATHNAME, sitesParams(withSort(view, sort.value)))}
							aria-current={current ? "true" : undefined}
							className="flex h-8 items-center gap-1 rounded-md px-2 sm:px-2.5 text-muted-foreground hover:text-foreground aria-[current=true]:bg-accent aria-[current=true]:text-foreground"
						>
							{sort.label}
							{current ? (
								<>
									<Arrow aria-hidden="true" className="size-3.5" />
									<span className="sr-only">
										, {directionWords(view.sort, view.direction)}
									</span>
								</>
							) : null}
						</Link>
					);
				})}
				<Link
					prefetch={false}
					href={hrefWith(
						PATHNAME,
						sitesParams(withArchived(view, !view.archived)),
					)}
					aria-label={archiveLabel}
					title={archiveLabel}
					className={buttonVariants({
						variant: view.archived ? "default" : "ghost",
						size: "icon-sm",
						className: "ml-auto sm:ml-2",
					})}
				>
					<Archive aria-hidden="true" />
				</Link>
			</nav>
		</div>
	);
}
