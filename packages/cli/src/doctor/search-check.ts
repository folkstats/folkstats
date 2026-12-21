import { answer } from "../client.js";
import { blind, type CheckSpec, eachSite, fail, pass } from "./framework.js";

const fix =
	"Have the owner run search-console probe and check the exact property and service account permission. Reauthorize or disconnect if needed.";
export const searchCheck: CheckSpec = {
	id: "search_console",
	summary:
		"Show the last scoped property check for sites declaring Search Console.",
	needs: ["server"],
	run: async (ctx) =>
		eachSite(
			(await ctx.sites()).filter((site) => !!site.settings.search_console),
			4,
			async (site) => {
				const row = await answer(
					ctx.api.GET("/v1/sites/{id}/search-console", {
						params: { path: { id: site.id } },
					}),
				);
				if (
					row.site_id !== site.id ||
					row.property !== site.settings.search_console?.property ||
					!Array.isArray(row.hosts) ||
					[...row.hosts].sort().join() !== [...site.hostnames].sort().join() ||
					site.archived_at !== null
				)
					return blind("The site or boundary changed.", fix, site.slug);
				const state = row.state;
				if (state === "disconnected")
					return blind(
						"The site declares Search Console without a local grant.",
						fix,
						site.slug,
					);
				if (state === "quota" || state === "unreachable")
					return blind(
						state === "quota"
							? "Google limited the last probe."
							: "The last probe could not reach or read Google.",
						fix,
						site.slug,
					);
				if (
					state === "denied" ||
					state === "expired_or_revoked" ||
					state === "locked" ||
					state === "mismatch"
				)
					return fail(
						`The latest Search Console check failed (${state}).`,
						fix,
						site.slug,
						{ state },
					);
				const at = row.checked_at && Date.parse(row.checked_at);
				const age = typeof at === "number" ? Date.now() - at : NaN;
				if (
					!row.revision ||
					state !== "connected" ||
					!Number.isFinite(age) ||
					age < 0 ||
					age > 86400000
				)
					return blind(
						"There is no successful property check from the last day.",
						fix,
						site.slug,
					);
				return pass(
					"Google confirmed this property within the last day. Access can change. No data sync was tested.",
					site.slug,
					{ state, checked_at: new Date(Number(at)).toISOString() },
				);
			},
		),
};
