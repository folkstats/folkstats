import { z } from "zod";
import { searchPropertySchema } from "./search-console.js";

const day = z.iso.date().refine((d) => d >= "2000-01-01" && d < "9999-12-01");
const sort = z.enum(["impressions", "gains", "losses", "opportunities"]);
const offset = z.int().min(0).max(61999);
export const searchReportInput = z
	.object({
		from: day,
		to: day,
		compare: z.boolean().optional(),
		sort: sort.optional(),
		offset: offset.optional(),
		touch: z.enum(["first", "last"]).optional(),
	})
	.strict()
	.refine(
		(q) => Boolean(q.compare) || !(q.sort === "gains" || q.sort === "losses"),
	)
	.refine(
		({ from, to }) =>
			from <= to && Date.parse(to) - Date.parse(from) <= 30 * 86400000,
	);
const count = z.int().nonnegative();
const metrics = z
	.object({
		clicks: count.nullable(),
		impressions: count.nullable(),
		ctr: z.number().nonnegative().nullable(),
		position: z.number().positive().nullable(),
	})
	.describe(
		"Google web counts, CTR as a fraction and impression-weighted average position on returned observations. Null means unavailable.",
	);
const scope = z
	.object({
		days: count,
		reported: count,
		unreported: count,
		unavailable: count,
		missing: count,
		through: z.iso.date().nullable(),
		redacted: count,
		capped: z.boolean(),
		aggregation: z.enum(["byProperty", "byPage"]).nullable(),
		total: metrics.nullable(),
	})
	.describe(
		"Daily Search Console totals, independent of top pages. Missing means no stored slice. Through is the latest reported Pacific date.",
	);
const windowSchema = z
	.object({
		from: z.iso.date(),
		to: z.iso.date(),
		start: z.iso.datetime(),
		end: z.iso.datetime(),
		overall: scope,
		generativeAi: scope,
		native: z.object({
			coverage: z.enum(["unavailable", "partial", "observed"]),
			first_event: z.iso.datetime().nullable(),
			conversion_declared: z.boolean(),
			unresolved_sessions: count
				.nullable()
				.describe(
					"Null when native landings are unavailable. Otherwise counts unresolved organic sessions outside this matched page batch.",
				),
			revenue: z.enum(["privacy", "unavailable", "observed"]),
			unresolved_movements: count.nullable(),
		}),
	})
	.describe(
		"Inclusive Pacific dates, UTC instants with exclusive end. Native coverage is relative to the first retained person pageview, not an uptime guarantee.",
	);
const pageWindow = z
	.object({
		overall: metrics.nullable(),
		generativeAi: metrics.nullable(),
		observations: count,
		ai_observations: count,
		opportunity: z.enum(["low_ctr", "low_volume", "other", "unknown"]),
		landings: count.nullable(),
		conversions: count.nullable(),
		revenue: z
			.array(
				z.object({
					currency: z.string().regex(/^[A-Z]{3}$/),
					net_minor: z.int().nullable(),
					minor_unit_digits: count.max(4),
				}),
			)
			.nullable(),
	})
	.describe(
		"Returned page days per scope. Measured Google organic person sessions, sessions converted in this window and eligible live net money by movement date are independent of AI. Null means unavailable.",
	);
const difference = z
	.object({
		clicks: z.int().nullable(),
		impressions: z.int().nullable(),
		ctr: z.number().nullable(),
		position: z.number().nullable(),
	})
	.nullable();
export const searchReportSchema = z
	.object({
		site_id: z.uuid(),
		property: searchPropertySchema,
		mode: z.enum(["privacy", "extended"]),
		zone: z.literal("America/Los_Angeles"),
		touch: z.enum(["first", "last"]),
		current: windowSchema,
		previous: windowSchema.nullable(),
		omitted: count,
		sort,
		offset,
		next_offset: offset.nullable(),
		changes: z
			.object({ overall: difference, generativeAi: difference })
			.nullable()
			.describe(
				"Current minus preceding total on fully reported periods of the same grouping. CTR is a fraction. Each scope stands alone.",
			),
		pages: z
			.array(
				z.object({
					host: z.string().max(253),
					path: z.string().max(512),
					current: pageWindow,
					previous: pageWindow.nullable(),
					click_change: z.int().nullable(),
				}),
			)
			.max(250),
	})
	.meta({ id: "SearchReport" });
export type SearchReport = z.infer<typeof searchReportSchema>;
