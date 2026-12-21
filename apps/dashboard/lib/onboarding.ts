import { serverApi } from "./api/owner";
import type { Site } from "./api/server";
import { isSlug } from "./sites";
export type SetupSite = Pick<Site, "id" | "slug" | "hostnames" | "site_key"> & {
	settings: Pick<
		Site["settings"],
		| "require_consent"
		| "respect_gpc"
		| "analytics_mode"
		| "allowed_params"
		| "excluded_paths"
		| "identity_mode"
	>;
};

type Details = { id: string; timeZone: string; site: SetupSite };
export async function setupDetails(
	slug: string,
): Promise<Details | "missing" | "unavailable"> {
	if (!isSlug(slug)) return "missing";
	try {
		const api = await serverApi();
		if (!api) return "unavailable";
		const { data } = await api.GET("/v1/sites", {
			params: { query: { q: slug, limit: 500 } },
		});
		if (!Array.isArray(data?.sites)) return "unavailable";
		const match = data.sites.find((s) => s.slug === slug);
		if (!match || match.archived_at !== null) return "missing";
		const { id, time_zone: timeZone, hostnames, site_key, settings } = match;
		const {
			analytics_mode,
			identity_mode,
			require_consent,
			respect_gpc,
			allowed_params,
			excluded_paths,
		} = settings;
		if (
			typeof id !== "string" ||
			!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id) ||
			!Array.isArray(hostnames) ||
			!hostnames.length ||
			!hostnames.every((host) => typeof host === "string" && host.length > 0) ||
			(analytics_mode !== "privacy" && analytics_mode !== "extended") ||
			!timeZone
		)
			return "unavailable";
		// Never pass a full site record (recipients, integrations and other settings) to the browser.
		return {
			id,
			timeZone,
			site: {
				id,
				slug,
				hostnames,
				site_key,
				settings: {
					analytics_mode,
					identity_mode,
					require_consent,
					respect_gpc,
					allowed_params,
					excluded_paths,
				},
			},
		};
	} catch {
		return "unavailable";
	}
}
