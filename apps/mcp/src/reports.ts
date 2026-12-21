import type { ApiClient, components } from "@folkstats/api-client";
import {
	normalizeHostname,
	planEventsSchema,
	privacyNameAllowed,
	storedFunnelSchema,
} from "@folkstats/core";
import { z } from "zod";

type Site = components["schemas"]["Site"];
type Range = "today" | "7d" | "30d";
type Totals = components["schemas"]["TotalsQuery"];

// Match the dashboard's setup checks, including automation but excluding
// retained declared crawlers, which have neither visitors nor sessions.
const kinds = ["person", "agent", "bot"];
const filters: Totals["filters"] = [
	{ dimension: "kind", operator: "in", values: kinds },
];

function check(condition: unknown): asserts condition {
	if (!condition) throw new Error("Report unavailable.");
}

function count(value: number | null | undefined) {
	check(typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
	return value;
}

function dates(
	site: Site,
	range: Range,
	answer: Pick<
		components["schemas"]["TotalsAnswer"],
		"site_id" | "range" | "freshness"
	>,
) {
	check(
		answer.site_id === site.id && answer.range?.time_zone === site.time_zone,
	);
	const clock = z.iso.datetime().safeParse(answer.freshness?.as_of);
	check(clock.success);
	// Subtract calendar days from the site-local date, even across a clock change.
	const to_date = new Date(clock.data).toLocaleDateString("sv-SE", {
		timeZone: site.time_zone,
	});
	const first = new Date(to_date);
	first.setUTCDate(
		first.getUTCDate() - { today: 0, "7d": 6, "30d": 29 }[range],
	);
	const from_date = first.toISOString().slice(0, 10);
	check(
		answer.range.from_date === from_date && answer.range.to_date === to_date,
	);
	return { range, from_date, to_date };
}

async function totals(
	api: ApiClient,
	site: Site,
	range: Range,
	metrics: Totals["metrics"],
	selection: Totals["filters"],
) {
	const { data } = await api.POST("/v1/sites/{id}/query/totals", {
		params: { path: { id: site.id } },
		body: {
			range: { preset: range },
			filters: selection,
			metrics,
			compare: false,
		},
	});
	// The native report omits history. Never use an imported total as evidence.
	check(data?.metrics && !data.history);
	return { period: dates(site, range, data), metrics: data.metrics };
}

// Native events include page views and custom events.
function activity(metrics: components["schemas"]["QueryMetrics"]) {
	const pageviews = count(metrics.pageviews);
	const events = count(metrics.events);
	check(events >= pageviews);
	return { pageviews, custom_events: events - pageviews };
}

export async function overview(api: ApiClient, site: Site, range: Range) {
	const { period, metrics } = await totals(
		api,
		site,
		range,
		["visitors", "sessions", "pageviews", "events"],
		[],
	);
	return {
		...period,
		kinds: ["person"],
		visitors: count(metrics.visitors),
		sessions: count(metrics.sessions),
		...activity(metrics),
	};
}

async function browserActivity(api: ApiClient, site: Site) {
	const { data } = await api.GET("/v1/sites/{id}/hostnames", {
		params: { path: { id: site.id } },
	});
	check(
		data?.site_id === site.id &&
			Array.isArray(data.hostnames) &&
			data.hostnames.length === site.hostnames.length,
	);
	return site.hostnames.map((hostname, i) => {
		const row = data.hostnames[i];
		check(
			normalizeHostname(hostname) === hostname && row?.hostname === hostname,
		);
		const { state, last_event_at } = row;
		check(
			state === "never"
				? last_event_at === null
				: (state === "fresh" || state === "stale") &&
						z.iso.datetime().safeParse(last_event_at).success,
		);
		return { hostname, state };
	});
}

async function eventCheck(
	api: ApiClient,
	site: Site,
	period: ReturnType<typeof dates>,
	event: string,
) {
	const { data } = await api.GET("/v1/sites/{id}/tracking-plan", {
		params: { path: { id: site.id } },
	});
	check(data?.site_id === site.id);
	const events = planEventsSchema.safeParse(data.events);
	check(events.success);
	const declared = Object.hasOwn(events.data, event);
	const conversion = declared && events.data[event]?.conversion === true;
	if (
		site.settings.analytics_mode === "privacy" &&
		(!declared || !privacyNameAllowed(event))
	) {
		return { declared, conversion, count: null };
	}
	const answer = await totals(
		api,
		site,
		period.range,
		["events"],
		[...filters, { dimension: "event_name", operator: "eq", value: event }],
	);
	check(answer.period.to_date === period.to_date);
	return { declared, conversion, count: count(answer.metrics.events) };
}

export async function tracking(
	api: ApiClient,
	site: Site,
	range: Range,
	event?: string,
) {
	const [summary, hosts] = await Promise.all([
		totals(api, site, range, ["pageviews", "events"], filters),
		browserActivity(api, site),
	]);
	const { period, metrics } = summary;
	return {
		...period,
		kinds,
		...activity(metrics),
		hosts,
		...(event !== undefined && {
			event: await eventCheck(api, site, period, event),
		}),
	};
}

const definitionSchema = storedFunnelSchema.extend({ revision: z.uuid() });

async function definition(api: ApiClient, id: string, slug: string) {
	const { data } = await api.GET("/v1/sites/{id}/funnels/{slug}", {
		params: { path: { id, slug }, query: { include_revision: "true" } },
		headers: { "cache-control": "no-cache" },
	});
	const parsed = definitionSchema.safeParse(data);
	check(parsed.success && parsed.data.slug === slug);
	return parsed.data;
}

export async function funnel(
	api: ApiClient,
	site: Site,
	range: Range,
	slug: string,
) {
	const before = await definition(api, site.id, slug);
	const { data } = await api.POST("/v1/sites/{id}/query/funnel", {
		params: { path: { id: site.id } },
		body: { slug, range: { preset: range }, filters, limit: 1, offset: 0 },
	});
	const counting_unit =
		site.settings.analytics_mode === "privacy" ? "session" : "actor";
	check(
		data?.slug === slug &&
			data.counting_unit === counting_unit &&
			data.dimension === null,
	);
	const period = dates(site, range, data);
	check(Array.isArray(data.steps) && data.steps.length === before.steps.length);
	const steps = data.steps.map((step) => count(step?.actors));
	check(steps.every((value, i) => value <= (steps[i - 1] ?? value)));
	const after = await definition(api, site.id, slug);
	check(JSON.stringify(before) === JSON.stringify(after));
	return {
		...period,
		kinds,
		counting_unit,
		window_days: before.window_days,
		managed_by: before.managed_by,
		steps,
	};
}
