import { ArrowLeft, ArrowUpRight } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { DataCard } from "@/components/data-card";
import { Install } from "@/components/onboarding/install";

import { Verification } from "@/components/onboarding/verification";
import { Button } from "@/components/ui/button";
import { CheckAgain, SetupHeader, SignupHelp } from "@/edition/presentation";
import { setupDetails } from "@/lib/onboarding";
import { siteHref } from "@/lib/site-href";

export const dynamic = "force-dynamic";

export default async function Setup({
	params,
}: {
	params: Promise<{ site: string }>;
}) {
	const { site: slug } = await params;
	const details = await setupDetails(slug);

	if (details === "missing") notFound();
	return (
		<div className="mx-auto max-w-3xl space-y-5">
			<div className="flex items-center justify-between gap-3">
				<Button size="sm" variant="ghost" className="-ml-2" asChild>
					<Link href="/?sites=all">
						<ArrowLeft aria-hidden="true" />
						Sites
					</Link>
				</Button>
				{details !== "unavailable" && (
					<Button asChild size="sm" variant="outline">
						<Link href={siteHref(slug)}>
							Overview
							<ArrowUpRight aria-hidden="true" />
						</Link>
					</Button>
				)}
			</div>
			{details === "unavailable" ? (
				<DataCard
					title="Site setup"
					state={{
						kind: "error",
						message: "Site settings are unavailable. Reload to try again.",
					}}
				/>
			) : (
				<>
					<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
						<h1 className="min-w-0 text-xl font-semibold tracking-tight [overflow-wrap:anywhere]">
							{details.site.hostnames[0]}
						</h1>
						<span className="text-sm text-muted-foreground">
							{details.site.settings.analytics_mode === "privacy"
								? "Privacy"
								: "Extended"}
						</span>
					</div>
					<SetupHeader details={details} />
					<Install key={details.id} site={details.site} />
					<section aria-label="Verify tracking" className="space-y-3">
						<SignupHelp />
						<Verification
							id={details.id}
							slug={slug}
							privacy={details.site.settings.analytics_mode === "privacy"}
							timeZone={details.timeZone}
							hostnames={details.site.hostnames}
						/>
						<CheckAgain key={details.id} slug={slug} />
					</section>
				</>
			)}
		</div>
	);
}
