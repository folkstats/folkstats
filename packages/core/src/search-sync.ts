import { z } from "zod";
import { isHistoryLabel } from "./history.js";
import { privacyNameAllowed } from "./privacy.js";
import { searchPropertySchema } from "./search-console.js";
export function safeTerm(value: string) {
	// On-demand only. Reject identifiers, URLs, address-like and sensitive labels.
	return (
		/^[a-zA-Z]{2,20}(?: [a-zA-Z]{2,20}){0,4}$/.test(value) &&
		isHistoryLabel("goal", value) &&
		value.split(" ").every(privacyNameAllowed) &&
		!/(?:^| )(?:name|credit|debit|card|pay|billing|bank|loan|login|medical|health|disease|sexual|sex|diagnosis|cancer|religion|race|ethnicity|politics|personal|private|address|password|reset|bearer|profile|username|www|https?)(?: |$)/i.test(
			value,
		)
	);
}
const d = z.iso.date();
const scope = z.enum(["overall", "generativeAi"]);
const output = z.object({ site_id: z.uuid(), property: searchPropertySchema });
const dates = output.extend({ from: d, to: d });
export const searchSyncSchema = output
	.extend({
		property: searchPropertySchema.nullable(),
		connection_id: z.uuid().nullable(),
		revision: z.uuid().nullable(),
		pending_days: z.array(d),
		retained: z.array(z.uuid()),
		today: d,
		schedule: z.enum(["daily", "manual"]),
		refresh_days: z.number().int().min(1).max(7),
		state: z.enum([
			"idle",
			"queued",
			"waiting",
			"failed",
			"done",
			"paused",
			"blocked",
			"disconnected",
		]),
		from: d.nullable(),
		to: d.nullable(),
		next_day: d.nullable(),
		data_through: d.nullable(),
		delay_days: z.number().nonnegative().nullable(),
		last_success: z.iso.datetime().nullable(),
		retry_at: z.iso.datetime().nullable(),
		failure: z
			.enum([
				"check_grant",
				"mismatch",
				"malformed",
				"unreachable",
				"denied",
				"expired_or_revoked",
				"locked",
				"quota",
			])
			.nullable(),
		slices: z.array(
			z.object({
				day: d,
				scope,
				coverage: z.enum(["reported", "unreported", "unavailable"]),
				capped: z.boolean(),
				redacted: z.number().int().nonnegative(),
			}),
		),
	})
	.meta({ id: "SearchSync" });
export const searchPreviewSchema = dates
	.extend({
		today: d,
		ai_available_from: d,
		overall: z.array(d),
		generativeAi: z.array(d),
	})
	.meta({ id: "SearchPreview" });
const termWindow = dates.extend({
	scope: z.literal("overall"),
	aggregation: z.enum(["byProperty", "byPage"]),
	withheld: z.literal("unknown"),
	terms: z
		.array(
			z.object({
				term: z.string().refine(safeTerm),
				impressions: z.number().nonnegative().nullable(),
				clicks: z.number().nonnegative().nullable(),
				ctr: z.number().nonnegative().nullable(),
				position: z.number().nonnegative().nullable(),
			}),
		)
		.max(20),
	redacted: z.number(),
	capped: z.boolean(),
});
export const searchTermsSchema = termWindow
	.extend({
		previous: termWindow.optional(),
		comparisons: z
			.array(
				z.object({
					term: z.string().refine(safeTerm),
					trend: z.enum([
						"rising",
						"falling",
						"steady",
						"low_volume",
						"unknown",
					]),
					click_change: z.int().nullable(),
				}),
			)
			.max(40)
			.optional(),
	})
	.meta({ id: "SearchTerms" });

export function previousSearchDays(from: string, to: string) {
	const start = Date.parse(from);
	const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);
	return {
		from: date(start - (Date.parse(to) - start) - 86400000),
		to: date(start - 86400000),
	};
}
