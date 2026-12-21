"use client";

import { useParams } from "next/navigation";
import { type SiteOption, SiteSwitcher } from "./site-switcher";

/** The switcher, with the current site read from the address `/s/<slug>` or `/setup/<site>`. */
export function RouteSiteSwitcher({ sites }: { sites: SiteOption[] | null }) {
	const params = useParams<{ slug?: string; site?: string }>();
	const slug = params.slug ?? params.site;
	return (
		<SiteSwitcher
			sites={sites}
			current={typeof slug === "string" ? slug : null}
		/>
	);
}
