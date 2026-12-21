import type {
	BreakdownAnswer,
	SeriesAnswer,
	TotalsAnswer,
} from "@/lib/api/server";
import type { Loaded } from "./overview";
import type { View } from "./query-state";

export type Coverage = NonNullable<TotalsAnswer["history"]>;
type CoverageDay = Coverage["days"][number];
type Reason = Coverage["unsupported"][number]["reason"];

const explanations: Record<Reason, string> = {
	missing_coverage: "Some imported dates are missing.",
	no_revision: "No active import.",
	stale_revision: "The import no longer matches this site.",
	unsupported_interval: "Imported data requires daily intervals.",
	unsupported_kind: "Plausible has no traffic kind filter.",
	unsupported_filter: "This filter is unavailable for imported dates.",
	unsupported_dimension: "This breakdown is unavailable for imported dates.",
	unsupported_conversions: "Conversions require native traffic.",
	unsupported_metric: "Only native sessions support this metric.",
	unmapped_property: "Some rows have no verified mapping.",
	distinct_scope: "Visitor counts cannot be added across days or sources.",
	unsafe_sum: "This count is too large to show exactly.",
};

export function explain(history: Coverage | undefined, metric: string) {
	const problem = history?.unsupported.find((e) => e.metric === metric);
	if (problem?.reason === "unsupported_metric") {
		if (metric === "sessions")
			return "Plausible visits use different session rules.";
		if (metric === "bounce_rate") return "The import has no bounce data.";
		if (metric === "avg_session_duration")
			return "The import has no session lengths.";
	}
	return problem ? explanations[problem.reason] : undefined;
}

export function dayLabel(d: CoverageDay) {
	const source = d.origin === "native" ? "Native" : "Imported";
	return d.reason && d.reason !== "missing_coverage"
		? `${source} · Unavailable`
		: d.coverage === "missing"
			? "Missing"
			: d.coverage === "empty"
				? "Imported · Empty"
				: source;
}

export function summary(data: Coverage) {
	const missed = data.days.filter((d) => d.coverage === "missing").length;
	const native = data.days.filter((d) => d.coverage === "native").length;
	const imported = data.days.length - native - missed;
	const counts = [
		[imported, "imported"],
		[native, "native"],
		[missed, "missing"],
	] as const;
	return counts
		.filter(([n]) => n)
		.map(([n, name]) => `${n} ${name} day${n === 1 ? "" : "s"}`)
		.join(", ");
}

// Each query has its own snapshot. Never present an older native-only
// answer or a different active revision as part of this selection.
type Answer = TotalsAnswer | SeriesAnswer | BreakdownAnswer;
export function sameSelection<T extends Answer>(
	answer: Loaded<T>,
	siteId: string,
	{ range, history: mode, compare }: View,
	headline?: Loaded<TotalsAnswer>,
): Loaded<T> {
	if (!mode || !answer.ok) return answer;
	const ref = headline?.ok ? headline.data : answer.data;
	const missing = { ok: false, failure: "failed" } as const;
	if (!ref.history || (headline && !headline.ok)) return missing;
	const { data } = answer;
	const base = ref.history;
	if (
		data.site_id !== siteId ||
		(range.kind === "dates" &&
			(data.range.from_date !== range.from ||
				data.range.to_date !== range.to)) ||
		data.range.from_date !== ref.range.from_date ||
		data.range.to_date !== ref.range.to_date ||
		data.range.time_zone !== ref.range.time_zone
	)
		return missing;
	function valid(
		part: Pick<Answer, "history" | "range"> & {
			points?: SeriesAnswer["points"];
		},
	) {
		const h = part.history;
		if (
			!h ||
			h.mode !== mode ||
			h.dataset_id !== base.dataset_id ||
			h.source !== base.source ||
			h.cutoff !== base.cutoff ||
			h.api !== base.api ||
			!Array.isArray(h.days) ||
			!Array.isArray(h.unsupported)
		)
			return false;
		const start = Date.parse(part.range.from_date);
		return (
			h.days.length ===
				(Date.parse(part.range.to_date) - start) / 86400000 + 1 &&
			(!part.points || part.points.length === h.days.length) &&
			h.days.every(
				(d, i) =>
					d.date ===
						new Date(start + i * 86400000).toISOString().slice(0, 10) &&
					(!part.points || part.points[i]?.label === d.date),
			)
		);
	}
	if (!valid(data)) return missing;
	if (compare && !("dimension" in data)) {
		const before = data.comparison;
		if (
			!before ||
			!valid(before) ||
			before.range.time_zone !== data.range.time_zone ||
			before.history?.days.length !== data.history?.days.length ||
			Date.parse(before.range.to_date) + 86400000 !==
				Date.parse(data.range.from_date)
		)
			return missing;
	}
	return answer;
}
