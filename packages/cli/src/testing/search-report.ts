export function reportFixture(
	id: string,
	host = "shop.test",
	raw = "/IgnoreThis",
) {
	const metrics = { clicks: 1, impressions: 100, position: 3, ctr: 0.01 };
	const scope = {
		days: 1,
		reported: 1,
		unreported: 0,
		unavailable: 0,
		through: "2026-03-08",
		missing: 0,
		redacted: 0,
		capped: false,
		aggregation: "byProperty",
		total: metrics,
	};
	const current = {
		from: "2026-03-08",
		to: "2026-03-08",
		start: "2026-03-08T08:00:00.000Z",
		end: "2026-03-09T07:00:00.000Z",
		overall: scope,
		generativeAi: scope,
		native: {
			coverage: "observed",
			first_event: "2026-02-01T00:00:00.000Z",
			conversion_declared: true,
			unresolved_sessions: 0,
			revenue: "privacy",
			unresolved_movements: null,
		},
	};
	const row = {
		overall: metrics,
		generativeAi: metrics,
		observations: 1,
		ai_observations: 1,
		opportunity: "low_ctr",
		landings: 2,
		conversions: 1,
		revenue: null,
	};
	return {
		site_id: id,
		mode: "privacy",
		property: "https://shop.test/",
		zone: "America/Los_Angeles",
		touch: "first",
		current,
		previous: null,
		pages: [
			{ host, path: raw, current: row, previous: null, click_change: null },
		],
		omitted: 0,
		sort: "impressions",
		offset: 0,
		next_offset: null,
		changes: null,
	};
}
