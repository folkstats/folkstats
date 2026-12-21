"use client";

import Link from "next/link";
import { CompareLabel } from "@/components/shell/compare-label";
import { hrefWith } from "@/lib/query-state";

/** The same Overview URL, with just its optional comparison changed. */
export function CompareToggle({
	pathname,
	query,
	compare,
}: {
	pathname: string;
	query: string;
	compare: boolean;
}) {
	const next = new URLSearchParams(query);
	if (compare) {
		if (["imported", "combined"].includes(next.get("history") ?? ""))
			next.delete("compare");
		else next.set("compare", "0");
	} else next.set("compare", "1");
	return (
		<Link
			href={hrefWith(pathname, next)}
			prefetch={false}
			role="switch"
			aria-checked={compare}
			onKeyDown={(event) => {
				// Enter already follows the link. A switch also accepts Space.
				if (event.key === " ") {
					event.preventDefault();
					if (!event.repeat) event.currentTarget.click();
				}
			}}
			className="group inline-flex min-h-9 items-center gap-2 rounded-md text-sm"
		>
			<CompareLabel />
		</Link>
	);
}
