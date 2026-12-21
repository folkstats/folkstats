import { notFound } from "next/navigation";
import { DataCard } from "@/components/data-card";
import { LiveActivity } from "@/components/live-activity";
import { SiteHeading } from "@/components/shell/site-heading";
import { ownerSession } from "@/lib/api/owner";
import { signupGoal } from "@/lib/overview";
import { lookupSite } from "@/lib/sites";

export const dynamic = "force-dynamic";

export default async function LivePage({
	params,
}: {
	params: Promise<{ slug: string }>;
}) {
	const { slug } = await params;
	const lookup = await lookupSite(slug);
	if (lookup.status === "missing") notFound();
	if (lookup.status === "unavailable")
		return (
			<DataCard
				title="Site"
				state={{ kind: "error", message: "This site could not be looked up." }}
				className="max-w-sm"
			/>
		);

	const { name, hostnames } = lookup.site;
	const session = await ownerSession();
	return (
		<div className="space-y-6">
			<SiteHeading name={name} hostname={hostnames?.[0]} slug={slug} />
			<LiveActivity
				key={lookup.id}
				id={lookup.id}
				csrf={session?.csrf_token}
				extended={lookup.analyticsMode === "extended"}
				signup={session ? await signupGoal(lookup.id) : false}
			/>
		</div>
	);
}
