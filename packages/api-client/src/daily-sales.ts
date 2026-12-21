import type { components } from "./schema.js";
export type DailySalesReport = components["schemas"]["DailySalesReport"];
export type DailyCurrency = DailySalesReport["currencies"][number];
/** Expand sparse local dates on the calendar, never by advancing a local
 * midnight 24 hours. An absent day is not an implicit zero. */
export function dailyRows(report: DailySalesReport, currency: DailyCurrency) {
	const start = Date.parse(`${report.from}T00:00:00Z`);
	const paid = new Map(currency.rows.map((row) => [row.day, row]));
	const stale = new Map(
		currency.other_zone_days.map((row) => [row.day, row.revision]),
	);
	return Array.from({ length: report.days }, (_, index) => {
		const day = new Date(start + index * 86400000).toISOString().slice(0, 10);
		const row = paid.get(day);
		const revision = stale.get(day);
		const gap =
			revision !== undefined
				? "Different time zone"
				: index >= report.days - report.open_days
					? "Open"
					: "Missing";
		return {
			day,
			row,
			revision: row?.revision ?? revision,
			gap: row ? null : gap,
		};
	});
}
