import { notFound } from "next/navigation";
import { SearchPanel } from "@/components/search-panel";
import { SiteHeading } from "@/components/shell/site-heading";
import { searchAccess } from "@/edition/presentation";
import { ownerSession } from "@/lib/api/owner";
import { lookupSite } from "@/lib/sites";

export const dynamic = "force-dynamic";
export default async function SearchPage({
	params,
}: {
	params: Promise<{ slug: string }>;
}) {
	const { slug } = await params;
	const [owner, lookup] = await Promise.all([ownerSession(), lookupSite(slug)]);
	if (lookup.status === "missing") return notFound();
	if (lookup.status !== "found" || !owner?.csrf_token)
		return <p role="alert">Sign in as the owner to open this search report.</p>;

	const access = await searchAccess();
	if (!access) return notFound();
	return (
		<>
			<SiteHeading
				hostname={lookup.site.hostnames?.[0]}
				name={lookup.site.name}
				slug={slug}
			/>
			<SearchPanel
				key={lookup.id}
				id={lookup.id}
				extended={lookup.analyticsMode === "extended"}
				csrf={owner.csrf_token}
				{...access}
			/>
		</>
	);
}
