import { cache } from "react";
import type { SiteOption } from "@/components/shell/site-switcher";
import { serverApi } from "@/lib/api/owner";
import type { Kind } from "./query-state";

const LIMIT = 500;

/**
 * The sites the owner can see, from `GET /v1/sites`, or null when the list
 * cannot be read. The list is read once and the switcher's search filters it
 * in the browser, so a keystroke makes no request and needs no cache. An
 * install holds tens of sites and the route returns up to 500. Archived sites
 * are left out by the route's default.
 */
export async function loadSites(): Promise<SiteOption[] | null> {
	try {
		const api = await serverApi();
		if (api === null) return null;
		const { data } = await api.GET("/v1/sites", {
			params: { query: { limit: LIMIT } },
		});
		if (!data || !Array.isArray(data.sites)) return null;
		return data.sites.map((site) => ({
			slug: String(site.slug),
			name: String(site.name),
			hostnames: Array.isArray(site.hostnames)
				? site.hostnames.map(String)
				: [],
		}));
	} catch {
		return null;
	}
}

/** The server's rule for a slug, lower case letters, digits and single dashes, up to 63 characters. */
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_SLUG_LENGTH = 63;

export function isSlug(text: string): boolean {
	return text.length <= MAX_SLUG_LENGTH && SLUG.test(text);
}

export type SiteLookup =
	| {
			status: "found";
			analyticsMode: "privacy" | "extended";
			persistent?: true;
			primaryFunnel?: string;
			stopBots?: true;
			site: SiteOption;
			id: string;
			timeZone: string;
			defaultKinds?: Kind[];
			email?: {
				recipientCount: number;
				weekday: number;
				mode: "combined" | "per_site";
				digest: boolean;
				search: boolean;
				changes: boolean;
				sales: "off" | "first" | "every";
				silence: boolean;
			};
	  }
	| { status: "missing" }
	| { status: "unavailable" };

/**
 * Looks a site up by the slug in an address. The slug is checked against the
 * server's rule before anything else, and it goes to the API only as the value
 * of the `q` search, which the client encodes. A site is found only when a
 * result has exactly that slug. A list that cannot be read is "unavailable",
 * which is not the same as "missing". A found site comes with its time zone,
 * for a page whose answer does not name one (#80).
 */
export const lookupSite = cache(async function lookupSite(
	slug: string,
): Promise<SiteLookup> {
	if (!isSlug(slug)) return { status: "missing" };
	try {
		const api = await serverApi();
		if (api === null) return { status: "unavailable" };
		const { data } = await api.GET("/v1/sites", {
			params: { query: { q: slug, limit: 100 } },
		});
		if (!data || !Array.isArray(data.sites)) return { status: "unavailable" };
		const site = data.sites.find((candidate) => candidate.slug === slug);
		if (!site) return { status: "missing" };
		const analyticsMode = site.settings?.analytics_mode;
		const email = site.settings?.email;
		if (analyticsMode !== "privacy" && analyticsMode !== "extended")
			return { status: "unavailable" };
		return {
			status: "found",
			analyticsMode,
			// Project only the choices shown on the settings page. Never forward
			// recipient identifiers or settings for neighbouring search results.
			...(email && {
				email: {
					recipientCount: email.recipients.length,
					weekday: email.digest_weekday,
					mode: email.digest_mode,
					digest: email.digest,
					search: email.digest_search,
					changes: email.digest_changes,
					sales: email.sales,
					silence: email.silence,
				},
			}),
			...(analyticsMode === "extended" &&
				site.settings.identity_mode === "persistent" && {
					persistent: true as const,
				}),
			...(site.settings.primary_funnel && {
				primaryFunnel: site.settings.primary_funnel,
			}),
			...(site.settings?.bots === "stop" && { stopBots: true as const }),
			...(site.settings?.default_kinds && {
				defaultKinds: site.settings.default_kinds,
			}),
			id: String(site.id),
			timeZone: String(site.time_zone),
			site: {
				slug: String(site.slug),
				name: String(site.name),
				hostnames: Array.isArray(site.hostnames)
					? site.hostnames.map(String)
					: [],
			},
		};
	} catch {
		return { status: "unavailable" };
	}
});
