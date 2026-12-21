import { redirect } from "next/navigation";
import { DataCard } from "@/components/data-card";
import { Help } from "@/components/help";
import { SiteCard } from "@/components/sites/site-card";
import { SitesControls } from "@/components/sites/sites-controls";
import { TotalsLine } from "@/components/sites/totals-line";
import { openSingleSite, Start } from "@/edition/presentation";
import { ownerSession } from "@/lib/api/owner";
import { decideHome } from "@/lib/home";
import { paramsOf } from "@/lib/query-state";
import { siteHref } from "@/lib/site-href";
import { FAILURE_WORDS, loadSummary } from "@/lib/sites-summary";
import { parseSitesView } from "@/lib/sites-view";

/**
 * The first page, the Sites page (#118). It makes one request, the summary of
 * every site, and draws a card for each in a grid (#168). Each card has a pin
 * button, a plain form (#147). It is rendered when a request comes in,
 * never at build time.
 *
 * What it does with the answer is one pure decision, `decideHome`. An install
 * with exactly one site that is not archived goes straight to that site, and an
 * install with none says how to add one. When the API cannot be reached or
 * answers anything unexpected, the page says the list could not be read, never
 * an empty install and never a zero. The explicit All sites link remains
 * on the list even with only one active site.
 *
 * The view, which is the search, the sort, its direction and the archived
 * switch, is read from the address by `parseSitesView`, and whatever does not
 * fit is dropped.
 */
export const dynamic = "force-dynamic";

export default async function Page({
	searchParams,
}: {
	searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
	const view = parseSitesView(paramsOf((await searchParams) ?? {}));
	const loaded = await loadSummary(view);
	// The session the layout read too, once for the request. Its CSRF token goes
	// into each card's pin form (#147).
	const csrfToken = (await ownerSession())?.csrf_token ?? null;

	const sites = loaded.ok ? loaded.data.sites : null;
	const decision = decideHome({ sites, view });
	if (openSingleSite && decision.kind === "redirect")
		redirect(siteHref(decision.slug));
	return (
		<div className="space-y-6">
			<div className="flex items-center justify-between gap-2">
				<h1 className="text-lg font-semibold tracking-tight">Sites</h1>
				{csrfToken && loaded.ok && decision.kind !== "empty" ? (
					<Start csrfToken={csrfToken} />
				) : null}
			</div>
			{decision.kind === "unavailable" ? (
				<DataCard
					title="Sites"
					state={{
						kind: "error",
						message: `The list of sites could not be read. ${
							loaded.ok ? "" : FAILURE_WORDS[loaded.failure]
						}`.trim(),
					}}
					className="max-w-md"
				/>
			) : decision.kind === "empty" ? (
				<NoSites csrfToken={csrfToken} />
			) : loaded.ok ? (
				<>
					<SitesControls view={view} />
					<TotalsLine
						pageviews={loaded.data.totals.pageviews}
						previousPageviews={loaded.data.totals.previous_pageviews}
						sites={loaded.data.sites.length}
					/>
					{loaded.data.sites.length === 0 ? (
						<p className="text-sm text-muted-foreground">
							No site matches this search.
						</p>
					) : (
						<ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
							{loaded.data.sites.map((site, index) => (
								<SiteCard
									key={site.id}
									site={site}
									index={index}
									sortByName={view.sort === "name"}
									csrfToken={csrfToken}
								/>
							))}
						</ul>
					)}
				</>
			) : null}
		</div>
	);
}

function NoSites({ csrfToken }: { csrfToken: string | null }) {
	return (
		<DataCard
			name="no-sites"
			title="No sites yet"
			state={{ kind: "ready" }}
			className="max-w-xl"
		>
			{csrfToken ? (
				<Start csrfToken={csrfToken} />
			) : (
				<p className="text-sm">
					Add a site with <code>folkstats sites create</code> or{" "}
					<code>POST /v1/sites</code>.{" "}
					<Help label="adding a site">
						Supply a name, a slug and at least one host name. For example, send
						this JSON to the API.
						<code className="mt-2 block text-xs">
							{`{ "name": "My shop", "slug": "my-shop", "hostnames": ["shop.example"] }`}
						</code>
					</Help>
				</p>
			)}
		</DataCard>
	);
}
