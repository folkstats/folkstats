// The requests of the timing run, built the way the dashboard sends them.
// The sources are apps/dashboard/lib/overview.ts (the bodies and the order of
// one Overview load), apps/dashboard/lib/query-state.ts (the five headline
// metrics, the tabs and the page size) and apps/dashboard/lib/sites-summary.ts
// (the one request of the Sites page). A test reads scripts/timing/mark.json
// and fails when this list and the mark do not name the same requests.

/** The headline metrics of the Overview, in the dashboard's order. */
const HEADLINE = [
	"visitors",
	"sessions",
	"pageviews",
	"bounce_rate",
	"avg_session_duration",
];
/** The rows of a card on one page. */
const PAGE_SIZE = 10;
/** The most query requests of one page in flight at once. The pool has four connections. */
const IN_TURNS = 3;

const BREAKDOWNS = [
	["breakdown_channel", "channel"],
	["breakdown_source", "source"],
	["breakdown_utm_campaign", "utm_campaign"],
	["breakdown_page_path", "page_path"],
	["breakdown_landing_page", "landing_page"],
	["breakdown_exit_page", "exit_page"],
];

const DAY_MS = 86_400_000;

/** `YYYY-MM-DD` moved by whole days. */
export function addDays(date, days) {
	return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS)
		.toISOString()
		.slice(0, 10);
}

/**
 * The whole seeded window as two dates, from the day after `end` minus
 * `days` up to the day before `end`. The seed writes `days` days that finish
 * the day before its end date.
 */
export function windowDates(end, days) {
	return { from: addDays(end, -days), to: addDays(end, -1) };
}

function post(siteId, route, body) {
	return { method: "POST", path: `/v1/sites/${siteId}/query/${route}`, body };
}

function singles(siteId, range, filters, suffix) {
	const out = [
		{
			name: `totals${suffix}`,
			kind: "single",
			request: post(siteId, "totals", {
				range,
				metrics: HEADLINE,
				filters,
				compare: true,
			}),
		},
		{
			name: `timeseries${suffix}`,
			kind: "single",
			request: post(siteId, "timeseries", {
				range,
				metrics: ["visitors"],
				filters,
				compare: true,
			}),
		},
	];
	for (const [name, dimension] of BREAKDOWNS) {
		out.push({
			name: `${name}${suffix}`,
			kind: "single",
			request: post(siteId, "breakdown", {
				range,
				metrics: ["visitors"],
				filters,
				dimension,
				limit: PAGE_SIZE,
				offset: 0,
			}),
		});
	}
	return out;
}

/** One Overview load, as loadOverview in the dashboard asks it. */
function overviewLoad(name, siteId, range, filters) {
	const totals = singles(siteId, range, filters, "")[0].request;
	const chart = singles(siteId, range, filters, "")[1].request;
	const breakdown = (dimension) =>
		post(siteId, "breakdown", {
			range,
			metrics: ["visitors"],
			filters,
			dimension,
			limit: PAGE_SIZE,
			offset: 0,
		});
	return {
		name,
		kind: "group",
		first: totals,
		// The order of the page: live, the chart, the Sources card, the Pages card.
		turns: {
			limit: IN_TURNS,
			requests: [
				{ method: "GET", path: `/v1/sites/${siteId}/query/live` },
				chart,
				breakdown("channel"),
				breakdown("page_path"),
			],
		},
	};
}

/**
 * Every request of the run for one site and one window. `lines` are the
 * requests of the pass mark. `recorded` are the ones that are measured and
 * kept but not part of the mark. `filterChannel` is a channel value that the
 * site has.
 */
export function buildRequests({
	siteId,
	from,
	to,
	filterChannel,
	funnel = false,
}) {
	const range = { from, to };
	const weekRange = { from: addDays(to, -6), to };
	// The last 30 seeded days. The 30 days before them hold data as well, so
	// `compare` does its work twice here, which it does not for the whole
	// window, whose period before is empty.
	const monthRange = { from: addDays(to, -29), to };
	if (funnel) return funnelRequests(siteId, monthRange);
	const lines = [
		...singles(siteId, range, [], "").filter((r) => r.name !== "live"),
		{
			name: "live",
			kind: "single",
			request: { method: "GET", path: `/v1/sites/${siteId}/query/live` },
		},
		overviewLoad("overview_load", siteId, range, []),
		{
			name: "sites_summary",
			kind: "single",
			request: { method: "GET", path: "/v1/sites/summary" },
		},
	];
	const recorded = [
		...singles(siteId, weekRange, [], "_7d"),
		overviewLoad("overview_load_7d", siteId, weekRange, []),
		overviewLoad("overview_load_filter_channel", siteId, range, [
			{ dimension: "channel", operator: "eq", value: filterChannel },
		]),
		...singles(siteId, monthRange, [], "_30d").slice(0, 2),
		overviewLoad("overview_load_30d", siteId, monthRange, []),
	];
	return { lines, recorded };
}

/** #87 uses the #52 seed, limits and repetitions. Cold time is recorded only.
 * An entrant sees home and two more pages before the demo's sign-up flow.
 */
export const funnelMark = {
	issue: 87,
	confirmed: "2026-12-13",
	note: "Eight steps over 30 days on the busiest site. Every counted warm request must answer 200 in under two seconds. Cold is recorded only.",
	lines: [{ name: "funnel", kind: "single", limit_ms: 2000 }],
	recorded: [],
	cold_limit_ms: null,
};

function funnelRequests(siteId, range) {
	const slug = "benchmark";
	const steps = [
		{ path: "/" },
		{ path: "/*" },
		{ path: "/*" },
		{ path: "/pricing" },
		{ path: "/signup" },
		{ event: "signup_started" },
		{ event: "signup_completed" },
		{ path: "/welcome" },
	];
	const name = "funnel",
		kind = "single";
	return {
		setup: {
			method: "POST",
			path: `/v1/sites/${siteId}/funnels`,
			body: { name: "Demo signup", slug, steps, window_days: 7 },
		},
		lines: [{ name, kind, request: post(siteId, name, { slug, range }) }],
		recorded: [],
		check(answer) {
			if (!Array.isArray(answer?.steps) || answer.steps.length !== steps.length)
				return null;
			const counts = answer.steps.map((step) => step?.actors);
			return counts.at(-1) > 0 &&
				counts[0] > counts.at(-1) &&
				counts.every(
					(count, i) =>
						Number.isSafeInteger(count) &&
						count >= 0 &&
						(i === 0 || count <= counts[i - 1]),
				)
				? counts
				: null;
		},
	};
}
