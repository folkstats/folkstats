import { notFound } from "next/navigation";
import { PrivacyControls } from "@/components/privacy-controls";
import { SiteHeading } from "@/components/shell/site-heading";
import { ownerSession } from "@/lib/api/owner";
import { lookupSite } from "@/lib/sites";

export const dynamic = "force-dynamic";
export default async function PrivacyPage({
	params,
}: {
	params: Promise<{ slug: string }>;
}) {
	const { slug } = await params;
	const [owner, lookup] = await Promise.all([ownerSession(), lookupSite(slug)]);
	if (lookup.status === "missing") return notFound();
	if (lookup.status !== "found" || !owner?.csrf_token)
		return (
			<p role="alert">Sign in as the owner to review this site's settings.</p>
		);

	return (
		<>
			<SiteHeading
				name={lookup.site.name}
				slug={slug}
				hostname={lookup.site.hostnames?.[0]}
			/>
			<PrivacyControls
				key={lookup.id}
				id={lookup.id}
				slug={slug}
				extended={lookup.analyticsMode === "extended"}
				csrf={owner.csrf_token}
			/>
		</>
	);
}
