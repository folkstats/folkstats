import { notFound } from "next/navigation";
import { Help } from "@/components/help";
import { SiteHeading } from "@/components/shell/site-heading";
import {
	Card,
	CardContent,
	CardDescription,
	CardFooter,
	CardHeader,
} from "@/components/ui/card";
import { ownerSession } from "@/lib/api/owner";
import { lookupSite } from "@/lib/sites";

export const dynamic = "force-dynamic";
const weekdays = [
	"Monday",
	"Tuesday",
	"Wednesday",
	"Thursday",
	"Friday",
	"Saturday",
	"Sunday",
];
const sales = {
	off: "Off",
	first: "First sale per customer",
	every: "Every sale",
};

export default async function EmailPage({
	params,
}: {
	params: Promise<{ slug: string }>;
}) {
	const { slug } = await params;
	const [owner, lookup] = await Promise.all([ownerSession(), lookupSite(slug)]);
	if (lookup.status === "missing") return notFound();
	if (!owner?.csrf_token)
		return <p role="alert">Sign in as the owner to review email settings.</p>;
	if (lookup.status !== "found")
		return (
			<p role="alert">Email settings are unavailable. Reload to try again.</p>
		);
	const { email } = lookup;
	const count = email?.recipientCount ?? 0;
	const salesAlerts =
		lookup.analyticsMode === "extended" ? (email?.sales ?? "off") : "off";
	const enabled = email?.digest || email?.silence || salesAlerts !== "off";
	const choices = [
		["Weekly report", email?.digest ? weekdays[email.weekday - 1] : "Off"],
		...(email?.digest
			? [
					[
						"Report format",
						email.mode === "combined" ? "Combined" : "This site only",
					],
					["Search highlights", email.search ? "On" : "Off"],
					["Site changes", email.changes ? "On" : "Off"],
				]
			: []),
		...(lookup.analyticsMode === "extended"
			? [["Sales alerts", sales[salesAlerts]]]
			: []),
		["Silence alerts", email?.silence ? "On" : "Off"],
	];
	return (
		<>
			<SiteHeading
				name={lookup.site.name}
				slug={slug}
				hostname={lookup.site.hostnames?.[0]}
			/>
			<section aria-labelledby="email-settings" className="max-w-2xl">
				<Card className="gap-4 py-5">
					<CardHeader>
						<div className="flex items-center gap-1">
							<h2 id="email-settings" className="font-semibold">
								Email settings
							</h2>
							<Help label="email delivery">
								Review changes in the site configuration. Ask recipients to
								confirm delivery.
							</Help>
						</div>
						<CardDescription className="flex flex-wrap justify-between gap-x-4 gap-y-1">
							<span className="font-medium text-foreground">
								{count === 0
									? "No recipients selected"
									: count === 1
										? "1 recipient selected"
										: `${count} recipients selected`}
							</span>
							{enabled ? (
								<span>
									{count === 0
										? "No delivery without recipients"
										: "Delivery unverified"}
								</span>
							) : null}
						</CardDescription>
					</CardHeader>
					<CardContent className="text-sm">
						<dl className="space-y-2">
							{choices.map(([label, value]) => (
								<div
									key={label}
									className="flex flex-wrap justify-between gap-x-4 gap-y-1"
								>
									<dt className="text-muted-foreground">{label}</dt>
									<dd className="font-medium">{value}</dd>
								</div>
							))}
						</dl>
						{email?.digest && email.mode === "combined" ? (
							<p className="mt-2 text-muted-foreground">
								Combined reports wait for the latest weekday selected for each
								recipient.
							</p>
						) : null}
					</CardContent>
					<CardFooter className="text-sm text-muted-foreground">
						<p>
							Email from this tool is sent through Molted Email. Analytics work
							without it.
						</p>
					</CardFooter>
				</Card>
			</section>
		</>
	);
}
