import { createHash } from "node:crypto";
import type { Recorded } from "./fake-api.js";
import { stats } from "./plausible.js";

// Expected rows written independently of the importer, including every
// label and every distinct count. The tuple layout is the verification API's.
export const frozen = "2026-10-10";
export function independentSlices() {
	const labels: Record<string, string[]> = {
		day: [],
		total: [],
		page: ["/a"],
		device: ["sample"],
		country: ["SE"],
		campaign: ["sample"],
		source: ["sample"],
		page_source: ["/a", "sample"],
		page_device: ["/a", "sample"],
		page_country: ["/a", "SE"],
		page_campaign: ["/a", "sample"],
		page_destination: ["/a", "shop.test/checkout"],
	};
	return Object.entries(labels).map(([report, labels]) => ({
		report,
		day: report === "total" ? null : frozen,
		imports: "excluded",
		coverage: "complete",
		expected: 1,
		rows: 1,
		digest: createHash("sha256")
			.update(
				JSON.stringify([
					[
						labels,
						3,
						...(report === "page_destination" ? [null, null, 3] : [3, 3, null]),
						null,
						null,
					],
				]),
			)
			.digest("hex"),
	}));
}
export const week = Array.from(
	{ length: 7 },
	(_, i) => `2026-10-${String(i + 4).padStart(2, "0")}`,
);
export function weekQuery(request: Recorded) {
	const response = stats(request);
	const { body } = response;
	if (body.query.date_range[0].startsWith(week[0])) {
		const d = body.query.dimensions.join(",");
		body.results =
			d === "time:day"
				? week.map((day) => ({ dimensions: [day], metrics: [3, 3] }))
				: d === "visit:source"
					? [{ dimensions: ["sample"], metrics: [7] }]
					: [{ dimensions: [], metrics: [7, 21] }];
		body.meta.total_rows = body.results.length;
	}
	return response;
}
export function nativeEvidence(site_id: string) {
	const common = {
		history: {
			mode: "native",
			dataset_id: null,
			unsupported: [],
			components: [],
			days: week.map((date) => ({
				date,
				origin: "native",
				coverage: "native",
			})),
		},
		site_id,
		freshness: {
			state: "stale",
			as_of: "2026-10-25T01:00:00.000Z",
			last_event_at: "2026-10-10T12:00:00.000Z",
		},
		range: {
			from_date: week[0],
			to_date: frozen,
			time_zone: "Europe/Oslo",
			from: "2026-10-03T22:00:00.000Z",
			to: "2026-10-10T22:00:00.000Z",
		},
	};
	return {
		totals: { ...common, metrics: { visitors: 7, pageviews: 21 } },
		timeseries: {
			...common,
			interval: "day",
			points: week.map((label) => ({
				label,
				metrics: { visitors: 3, pageviews: 3 },
			})),
		},
		breakdown: {
			...common,
			dimension: "source",
			has_more: false,
			offset: 0,
			limit: 6,
			rows: [{ value: "sample", metrics: { visitors: 7 } }],
		},
	};
}
export function weekOptions(base: string, id: string) {
	return [
		"--site",
		"shop.test",
		"--base",
		base,
		"--target",
		"shop",
		"--target-id",
		id,
		"--time-zone",
		"Europe/Oslo",
		"--from",
		week[0] ?? "",
		"--to",
		frozen,
		"--decided-on",
		"2026-10-01",
		"--visitors-tolerance",
		"0",
		"--pageviews-tolerance",
		"0",
		"--source-share-bps",
		"0",
	];
}
