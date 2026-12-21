import type { Recorded, Routes } from "./fake-api.js";

// Synthetic wire examples for the contract in docs/plausible-notes.md.
// The caller supplies the site and time range. No copy of provider data.
export function stats(request: Recorded) {
	const query = JSON.parse(request.body);
	const day = query.date_range === "all" ? "2021-08-03" : "2026-10-10";
	// Echo resolved local endpoints with different offsets across DST.
	const [from, to] = Array.isArray(query.date_range)
		? query.date_range
		: [query.date_range === "all" ? "2021-08-03" : "2026-10-02", "2026-10-31"];
	const endOffset = to < "2026-10-25" ? "+02:00" : "+01:00";
	query.date_range = [`${from}T00:00:00+02:00`, `${to}T23:59:59${endOffset}`];
	query.filters ??= [];
	const plan = query.include?.total_rows === true;
	const labels: Record<string, string> = {
		"event:page": "/a",
		"event:props:url": "https://shop.test/checkout",
		"visit:country": "SE",
	};
	const dimensions = query.dimensions.map((name: string) =>
		name === "time:day"
			? day
			: plan
				? (labels[name] ?? "sample")
				: "sensitive-row",
	);
	const metrics = query.metrics.map(() => 3);
	return {
		status: 200,
		body: {
			query,
			results: [{ dimensions, metrics }],
			meta: plan
				? { imports_included: query.include.imports, total_rows: 1 }
				: { imports_included: true },
		},
	};
}

export const plausibleRoutes: Routes = {
	"POST /api/v2/query": stats,
	"GET /api/v1/sites/shop.test": {
		status: 200,
		body: {
			domain: "shop.test",
			timezone: "Europe/Oslo",
			extra: "sensitive-site",
		},
	},
	"GET /api/v1/sites/goals": {
		status: 200,
		body: {
			goals: ["Signup", "Outbound Link: Click", "sensitive-goal"].map(
				(display_name) => ({ display_name }),
			),
			meta: { after: null, before: null, limit: 100 },
		},
	},
	"GET /api/v1/stats/timeseries": {
		status: 200,
		body: {
			results: [{ date: "2026-10-10", visitors: 1, visits: 2, pageviews: 4 }],
		},
	},
};
