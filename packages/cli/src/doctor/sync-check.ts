import { searchSyncSchema } from "@folkstats/core";
import { answer } from "../client.js";
import { blind, type CheckSpec, eachSite, fail, pass } from "./framework.js";

const fix =
	"Check search-console sync. Have the owner review grant, gaps, retry time and job health before refreshing.";
const ms = 86400000;
export const syncCheck: CheckSpec = {
	id: "search_sync",
	summary:
		"Show coverage, failure reason, last completed import and reporting delay for Search Console.",
	needs: ["server"],
	run: async (ctx) =>
		eachSite(
			(await ctx.sites()).filter((site) => !!site.settings.search_console),
			4,
			async (site) => {
				const parsed = searchSyncSchema.safeParse(
					await answer(
						ctx.api.GET("/v1/sites/{id}/search-console/sync", {
							params: { path: { id: site.id } },
						}),
					),
				);
				if (
					!parsed.success ||
					parsed.data.site_id !== site.id ||
					parsed.data.property !== site.settings.search_console?.property ||
					site.archived_at !== null
				)
					return blind(
						"Search selection changed or the report was invalid.",
						fix,
						site.slug,
					);
				const row = parsed.data;
				const slices = row.slices.filter(
					(s) => row.from && row.to && s.day >= row.from && s.day <= row.to,
				);
				const reported = slices.filter((s) => s.coverage === "reported");
				const days =
					row.from && row.to
						? (Date.parse(row.to) - Date.parse(row.from)) / ms + 1
						: 0;
				const partial = reported.filter(
					(s) => s.capped || s.redacted > 0,
				).length;
				const summary = `Search sync ${row.state}. ${reported.length} reported slices across ${days} requested days, ${partial} capped or redacted. Last success ${row.last_success ?? "none"}. Through ${row.data_through ?? "unknown"}, delay ${row.delay_days ?? "unknown"} days. Failure ${row.failure ?? "none"}. Retry ${row.retry_at ?? "none"}.`;
				const detail = {
					reported: reported.length,
					days,
					partial,
					last_success: row.last_success,
					data_through: row.data_through,
					delay_days: row.delay_days,
					failure: row.failure,
				};
				if (
					row.state === "blocked" ||
					row.state === "failed" ||
					(row.failure &&
						row.failure !== "quota" &&
						row.failure !== "unreachable")
				)
					return fail(summary, fix, site.slug, detail);
				const age = row.last_success
					? Date.now() - Date.parse(row.last_success)
					: NaN;
				const today = new Date().toLocaleDateString("sv-SE", {
					timeZone: "America/Los_Angeles",
				});
				if (
					row.state !== "done" ||
					!row.connection_id ||
					!row.revision ||
					row.failure ||
					row.next_day ||
					row.pending_days.length > 0 ||
					row.retry_at ||
					!Number.isFinite(age) ||
					age < 0 ||
					age > 2 * ms ||
					row.today !== today ||
					!row.data_through ||
					row.delay_days === null ||
					row.delay_days > 7 ||
					row.delay_days < 1 ||
					Date.parse(row.data_through) !==
						Date.parse(today) - row.delay_days * ms ||
					days < 1 ||
					days > 486 ||
					reported.length !== days * 2 ||
					slices.length !== days * 2 ||
					new Set(slices.map((s) => s.day + s.scope)).size !== days * 2 ||
					partial > 0
				)
					return { ...blind(summary, fix, site.slug), data: detail };
				return pass(
					`${summary} Google exposes top rows only.`,
					site.slug,
					detail,
				);
			},
		),
};
