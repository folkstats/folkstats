import { type ReactNode, Suspense } from "react";
import { Help } from "@/components/help";
import { SiteNav } from "@/components/shell/site-nav";
import { Badge } from "@/components/ui/badge";
import { lookupSite } from "@/lib/sites";

/**
 * The shell of one site's pages. The pages themselves come with their own
 * issues. The navigation reads the address, so it waits in a Suspense
 * boundary, as the filter chips do.
 */
export default async function SiteLayout({
	children,
	params,
}: {
	children: ReactNode;
	params: Promise<{ slug: string }>;
}) {
	const { slug } = await params;
	const lookup = await lookupSite(slug);
	const extended =
		lookup.status === "found" && lookup.analyticsMode === "extended";
	return (
		<div className="site-shell">
			<Suspense fallback={null}>
				<SiteNav
					slug={slug}
					extended={extended}
					id={lookup.status === "found" ? lookup.id : undefined}
				/>
			</Suspense>
			<main className="mx-auto w-full max-w-6xl min-w-0 space-y-6 px-4 py-6 sm:px-6">
				{lookup.status === "found" && lookup.analyticsMode === "privacy" ? (
					<div className="flex items-center gap-2 text-xs text-muted-foreground">
						<Badge variant="outline">Privacy mode</Badge>
						<Help label="Privacy mode">
							Visitor timelines and attributed revenue are unavailable.
						</Help>
					</div>
				) : null}
				{children}
			</main>
		</div>
	);
}
