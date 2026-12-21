import { createHash } from "node:crypto";
import type { components } from "@folkstats/api-client";
import { Failure } from "../client.js";
import type { HistoricalReport, readPlausiblePlan } from "./plan.js";

type Manifest = components["schemas"]["HistoricalManifest"];
type Chunk = components["schemas"]["HistoricalChunk"];
type Slice = Manifest["slices"][number];
const CHUNK = 500;
const DAY = 86400000;

// The server hashes the validated row representation. Keep the same field
// order even when a source returned metrics in a different order.
function canonical(
	row: HistoricalReport["rows"][number],
): Chunk["rows"][number] {
	const { labels, visitors } = row;
	const allocation = {
		...(row.page_id && { page_id: row.page_id }),
		...(row.link_id && { link_id: row.link_id }),
	};
	return "events" in row
		? { labels, visitors, events: row.events, ...allocation }
		: {
				labels,
				visitors,
				visits: row.visits,
				pageviews: row.pageviews,
				...allocation,
			};
}

export function prepareHistory(
	preview: Awaited<ReturnType<typeof readPlausiblePlan>>,
	plan: string,
) {
	const { summary, reports, input } = preview;
	if (!summary.api || summary.fingerprint !== plan)
		throw new Failure(
			"Plausible no longer matches this plan. Check the source and plan again.",
		);
	const { source, zone, from, to, cutoff, target, imports } = input;
	const slices: Slice[] = [],
		chunks: Chunk[] = [];
	const byReport = new Map<
		HistoricalReport["shape"],
		Map<string | null, Chunk["rows"]>
	>();
	for (const report of Object.values(reports)) {
		let days = byReport.get(report.shape);
		if (!days) {
			days = new Map();
			byReport.set(report.shape, days);
			if (report.shape === "total") days.set(null, []);
			else
				for (let t = Date.parse(from); t <= Date.parse(to); t += DAY)
					days.set(new Date(t).toISOString().slice(0, 10), []);
		}
		// Requested goals share a report with one labelled row per observed goal.
		// Withhold that slice if any selected goal lacks evidence.
		for (const row of report.rows) {
			if (
				report.shape === "goal" &&
				row.day &&
				preview.mixedGoalDays.has(row.day)
			)
				continue;
			const rows = days.get(row.day);
			if (!rows) throw new Failure("Unexpected report day.");
			rows.push(canonical(row));
		}
	}
	let expected = 0;
	for (const [report, days] of byReport) {
		for (const [day, rows] of days) {
			const digests: string[] = [];
			for (let i = 0; i < rows.length; i += CHUNK) {
				const part = rows.slice(i, i + CHUNK);
				chunks.push({ report, day, index: digests.length, rows: part });
				digests.push(
					createHash("sha256").update(JSON.stringify(part)).digest("hex"),
				);
			}
			expected += rows.length;
			slices.push({
				report,
				day,
				coverage: rows.length ? "complete" : "missing",
				rows: rows.length,
				imports: rows.length ? (imports ? "included" : "excluded") : "unknown",
				digests,
			});
		}
	}
	if (!expected)
		throw new Failure(
			"No historical rows were observed. Nothing can be staged.",
		);
	// Use the exact field order of the server's validated submission and
	// slices. The plan binds the source. This second digest binds its mapping.
	const manifest: Manifest = {
		source,
		api: summary.api,
		zone,
		from,
		to,
		cutoff,
		plan,
		slices,
		target,
	};
	const manifestHash = createHash("sha256")
		.update(JSON.stringify(manifest))
		.digest("hex");
	return {
		manifest,
		manifestHash,
		chunks,
		expected,
		mixed_goal_days: summary.mixed_goal_days,
	};
}
