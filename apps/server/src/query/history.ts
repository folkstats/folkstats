import { isHistoryLabel, privacyValueAllowed } from "@folkstats/core";
import { z } from "@hono/zod-openapi";
import type { BreakdownQuery, SeriesQuery } from "../store/event-store.js";
import { dimensions } from "../store/history-store.js";
import { METRICS } from "./definitions.js";

export const metricValuesSchema = z
	.object({
		visitors: z.number().nullable().optional(),
		sessions: z.number().nullable().optional(),
		pageviews: z.number().nullable().optional(),
		events: z.number().nullable().optional(),
		bounce_rate: z.number().nullable().optional(),
		avg_session_duration: z.number().nullable().optional(),
		views_per_session: z.number().nullable().optional(),
	})
	.describe(
		"One key for each metric asked for. A count is a whole number. `bounce_rate`, `avg_session_duration` and `views_per_session` are null when there were no sessions. With history, unavailable counts and rates are null as well.",
	)
	.meta({ id: "QueryMetrics" });

export const historyMode = z
	.enum(["combined", "imported", "native"])
	.describe(
		"Omit for unchanged native results. Combined uses the active Plausible revision before the site-local cutoff, then native. Without a revision combined reads native. Imported never falls back to native. Combined and imported default to days. A gap yields null metrics or a withheld ranking. See HistoryEvidence for supported grains.",
	);
const reasons = z.enum([
	"missing_coverage",
	"no_revision",
	"stale_revision",
	"unsupported_interval",
	"unsupported_kind",
	"unsupported_filter",
	"unsupported_dimension",
	"unsupported_conversions",
	"unsupported_metric",
	"unmapped_property",
	"distinct_scope",
	"unsafe_sum",
]);
const origin = z.enum(["imported", "native"]);
export const historySchema = z
	.object({
		mode: historyMode,
		allocation: z
			.literal("mapped_only")
			.optional()
			.describe(
				"Only proven resource rows. Unmatched counts remain in site reports. Never infer ownership or access.",
			),
		dataset_id: z.uuid().nullable(),
		source: z
			.string()
			.nullable()
			.describe("Untrusted source domain. Display only as text."),
		api: z.enum(["v1", "v2"]).nullable(),
		cutoff: z.string().nullable(),
		days: z
			.array(
				z.object({
					date: z.string(),
					origin,
					report: z.string().nullable(),
					coverage: z.enum(["complete", "empty", "missing", "native"]),
					imports: z.enum(["included", "excluded", "unknown"]).nullable(),
					reason: reasons.optional(),
				}),
			)
			.describe(
				"One per local day. total covers all its listed days together. Complete describes the exact source report. Native says which days used the native query. Sampling, retention and tracker uptime are unknown. Imports describes earlier imports included by Plausible.",
			),
		unsupported: z
			.array(z.object({ metric: z.enum(METRICS), reason: reasons }))
			.describe(
				"Null or withheld metrics. A series can still have covered points. Never show an unavailable ranking as empty traffic.",
			),
		components: z
			.array(
				z.object({
					origin,
					from_date: z.string(),
					to_date: z.string(),
					metrics: metricValuesSchema,
				}),
			)
			.describe(
				"Separate, inclusive spans for totals. Distinct counts do not add.",
			),
	})
	.describe(
		"Plausible pageviews and exact-scope visitors by day, whole import period, page_path, source, country, device, utm_campaign or one of the last four with page_path. Equality filters only. For events use a selected goal by event_name or outbound_click with page_path. Only a wholly imported span can group or filter those clicks by event_property destination (host/path). Filters outside the imported label format are unsupported. Privacy mode also checks public labels on every origin, requires currently declared events and refuses campaign and destination queries with 403. An exact event_property page_id filter selects only allocated rows. For mapped outbound_click counts use that page_id with an optional link_id filter or breakdown. Unknown mappings are unavailable. Alias visitors and clickers cannot be added. IDs never grant access. No hourly, kind, session, bounce, unfiltered event or conversion inference. Missing evidence yields null. A gap or unsupported sort withholds the whole ranking. Freshness always refers to native activity.",
	)
	.meta({ id: "HistoryEvidence" });

export type HistoryEvidence = z.infer<typeof historySchema>;
export type HistoryRequest = {
	mode: z.infer<typeof historyMode>;
	explicitKind: boolean;
};
export type Reason = z.infer<typeof reasons>;
type Report = keyof typeof dimensions;
export type HistoryColumn = number | "page_id" | "link_id";
type Axis = (typeof dimensions)[Report][number];
export type Grain = {
	report: Report;
	filters: { index: HistoryColumn; value: string }[];
	group: HistoryColumn | null;
	mapped: boolean;
	action: boolean;
	distinct: boolean;
};

const axes = new Map<string, Axis>([
	["page_path", "page"],
	["source", "source"],
	["country", "country"],
	["device", "device"],
	["utm_campaign", "campaign"],
	["event_name", "goal"],
]);

/** Require one measured joint distribution. A stable application ID
 * needs a proven allocation (#400), even when it happens to be a path. */
export function historyGrain(
	q: SeriesQuery | BreakdownQuery,
	request: HistoryRequest,
): Grain | Reason {
	if (request.explicitKind || ("dimension" in q && q.dimension === "kind"))
		return "unsupported_kind";
	if ("interval" in q && q.interval === "hour") return "unsupported_interval";
	if ("conversionBase" in q) return "unsupported_conversions";
	const fixed = new Map<Axis, string>();
	const mapped = q.filters.some(
		(f) => f.dimension === "event_property" && f.propertyKey === "page_id",
	);
	const allocatedAxis = (key: string | null) =>
		key === "page_id" ? "page" : key === "link_id" ? "destination" : undefined;
	function axis(name: string, key: string | null) {
		if (mapped) {
			if (name === "event_property") return allocatedAxis(key);
			if (name === "page_path") return undefined;
		}
		return name === "event_property" && key === "destination"
			? "destination"
			: axes.get(name);
	}
	for (const f of q.filters) {
		const a = axis(f.dimension, f.propertyKey);
		if (!a)
			return f.dimension === "event_property"
				? "unmapped_property"
				: "unsupported_filter";
		if (
			f.operator !== "eq" ||
			fixed.has(a) ||
			f.values[0] === undefined ||
			!(mapped && f.dimension === "event_property"
				? privacyValueAllowed(f.propertyKey ?? "", f.values[0])
				: isHistoryLabel(a, f.values[0]))
		)
			return "unsupported_filter";
		fixed.set(a, f.values[0]);
	}
	let group: Axis | undefined;
	if ("dimension" in q) {
		group = axis(q.dimension, q.propertyKey);
		if (!group)
			return q.dimension === "event_property"
				? "unmapped_property"
				: "unsupported_dimension";
	}
	const outbound = fixed.get("goal") === "outbound_click";
	if (mapped && group === "page") return "unsupported_dimension";
	if (outbound) {
		if (!fixed.has("page") || group === "goal") return "unsupported_filter";
		fixed.delete("goal");
	} else if (group === "destination" || fixed.has("destination"))
		return "unsupported_filter";
	const needed = new Set(fixed.keys());
	if (group) needed.add(group);
	if (outbound) needed.add("destination");
	const report = (Object.keys(dimensions) as Report[]).find((name) => {
		const labels = dimensions[name];
		return (
			name !== "total" &&
			labels.length === needed.size &&
			labels.every((a) => needed.has(a))
		);
	});
	if (!report || (report === "goal" && group)) return "unsupported_filter";
	const labels: readonly Axis[] = dimensions[report];
	const column = (a: Axis): HistoryColumn =>
		mapped && a === "page"
			? "page_id"
			: mapped && a === "destination"
				? "link_id"
				: labels.indexOf(a) + 1;
	return {
		mapped,
		report,
		action: report === "goal" || outbound,
		distinct: labels.every((a) => fixed.has(a) || group === a),
		filters: [...fixed].map(([a, value]) => ({
			index: column(a),
			value,
		})),
		group: group ? column(group) : null,
	};
}
