import type { ActorKind, Funnel } from "@folkstats/core";
import { z } from "@hono/zod-openapi";
import type { RevenueFilter } from "../store/event-store.js";
import { minorUnitDigitsSchema } from "./currency.js";
import type { QueryFilter } from "./definitions.js";
import { type HistoryRequest, historyMode } from "./history.js";

export const comparisonMoney = z.strictObject({
	mode: z.enum(["live", "test"]),
	touch: z.enum(["first", "last"]),
});
const rate = z.number().nullable();
const count = z.int().nonnegative();
const days = z.array(z.iso.date());
const period = z
	.object({
		from_date: z.iso.date(),
		to_date: z.iso.date(),
		visitors: count.nullable(),
		converted: count.nullable(),
		conversion_rate: rate,
		empty_days: days,
		missing_days: days,
		imported_days: days,
		funnel: z.object({ entered: count, finished: count, rate }).nullable(),
		revenue: z
			.object({
				purchases: count,
				new_customers: count,
				customer_rate: rate,
				currencies: z.array(
					z.object({
						currency: z.string(),
						minor_unit_digits: minorUnitDigitsSchema,
						net_minor: z.int(),
					}),
				),
			})
			.nullable(),
	})
	.meta({ id: "ComparisonPeriod" });
export const markerComparisonSchema = z
	.object({
		site_id: z.uuid(),
		marker_id: z.uuid(),
		revision: z.int(),
		time_zone: z.string(),
		day: z.iso.date(),
		available_on: z.iso.date(),
		overlaps: count,
		history: historyMode,
		revenue: comparisonMoney.nullable(),
		counting_unit: z.enum(["session", "actor"]).nullable(),
		before: period,
		after: period,
		changes_pp: z.object({ conversion: rate, funnel: rate, customer: rate }),
		warnings: z.array(
			z.enum([
				"incomplete",
				"overlap",
				"small_sample",
				"empty_days",
				"missing_coverage",
				"coverage_change",
				"imported",
				"zero_denominator",
				"payment_checks",
			]),
		),
	})
	.meta({ id: "MarkerComparison" });

export type MarkerComparison = z.infer<typeof markerComparisonSchema>;
export interface ComparisonQuery {
	siteId: string;
	marker: string;
	revision: number;
	timeZone: string;
	now: Date;
	filters: QueryFilter[];
	kinds: ActorKind[];
	history: HistoryRequest;
	funnel: (Funnel & { revision?: string }) | null;
	countingUnit: "actor" | "session";
	revenue:
		| (z.infer<typeof comparisonMoney> & {
				baseCurrency: string;
				filters: RevenueFilter[];
		  })
		| null;
}
export type ComparisonResult = MarkerComparison | "not_found" | "conflict";
