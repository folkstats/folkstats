import type { components } from "@folkstats/api-client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { Verification } from "./verification";

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

const site = {
	id: "28b04bae-2f4d-45a6-b3ab-841c36b10590",
	slug: "shop",
	timeZone: "Europe/Stockholm",
	hostnames: ["shop.test"],
	privacy: true,
};
const as_of = "2026-12-17T23:10:00Z";
const host = {
	hostname: "shop.test",
	state: "fresh",
	last_event_at: as_of,
	age_seconds: 0,
} as const;
const hosts = {
	site_id: site.id,
	as_of,
	hostnames: [host],
	stale_after_minutes: 60,
} satisfies components["schemas"]["HostnameFreshnessAnswer"];
const range = {
	from: "2026-12-17T23:00:00Z",
	to: "2026-12-18T23:00:00Z",
	time_zone: site.timeZone,
	from_date: "2026-12-18",
	to_date: "2026-12-18",
};
const never = { state: "never", last_event_at: null } as const;
const freshness = {
	as_of,
	last_event_at: as_of,
	last_test_event_at: as_of,
	state: "fresh",
	stale_after_minutes: 60,
	kinds: {
		browser: { state: "fresh", last_event_at: as_of },
		server: never,
		request: never,
	},
} satisfies components["schemas"]["QueryFreshness"];
const totals = {
	site_id: site.id,
	range,
	freshness,
	comparison: null,
	metrics: { pageviews: 11, events: 17 },
} satisfies components["schemas"]["TotalsAnswer"];
const definition = {
	name: "Join",
	window_days: 7,
	managed_by: "config",
	slug: "join",
	revision: "e92673a3-f289-47b6-af73-3a4cb6c8c0c6",
	steps: [{ path: "/" }, { path: "/pricing" }, { event: "private-name" }],
} satisfies components["schemas"]["ListedFunnel"];
const report = {
	site_id: site.id,
	slug: definition.slug,
	range,
	freshness,
	has_more: false,
	overall_conversion: 2 / 7,
	counting_unit: "session",
	steps: [
		{ actors: 7, conversion: null, drop_off: null, median_seconds: null },
		{ actors: 4, conversion: 4 / 7, drop_off: 3, median_seconds: 30 },
		{ actors: 2, conversion: 0.5, drop_off: 2, median_seconds: 20 },
	],
	dimension: null,
	rows: [],
	limit: 4,
	offset: 0,
} satisfies components["schemas"]["FunnelResult"];

async function render(overrides: Record<string, unknown> = {}, props = site) {
	const replies: Record<string, unknown> = {
		hostnames: hosts,
		"query/totals": totals,
		funnels: { funnels: [definition], next_after: null },
		"funnels/join": definition,
		"query/funnel": report,
		...overrides,
	};
	const requests: Record<string, unknown> = {};
	vi.stubEnv("METRICS_API_URL", "http://127.0.0.1");
	vi.stubGlobal("fetch", async (request: Request) => {
		const path = new URL(request.url).pathname.replace(
			`/v1/sites/${site.id}/`,
			"",
		);
		requests[path] = request.method === "POST" ? await request.json() : true;
		if (replies[path] === null) return new Response(null, { status: 503 });
		return Response.json(replies[path]);
	});
	const html = renderToStaticMarkup(await Verification(props));
	return { text: html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "), requests };
}

it.each(["session", "actor"])(
	"checks today's stored totals and final funnel step by %s",
	async (unit) => {
		const { text, requests } = await render(
			{ "query/funnel": { ...report, counting_unit: unit } },
			{ ...site, privacy: unit === "session" },
		);
		const selection = {
			range: { preset: "today" },
			filters: [
				{
					dimension: "kind",
					operator: "in",
					values: ["person", "agent", "bot"],
				},
			],
		};
		expect(requests["query/totals"]).toEqual({
			compare: false,
			...selection,
			metrics: ["pageviews", "events"],
		});
		expect(requests["query/funnel"]).toMatchObject({
			...selection,
			slug: "join",
		});
		expect(text).toContain("shop.test Browser event stored");
		expect(text).not.toContain("Open a public page");
		expect(text).not.toContain("2026-12-18 00:10");
		expect(text).toContain("Europe/Stockholm");
		expect(text).toContain("Page views 11");
		expect(text).toContain("Custom events 6");
		expect(text).toContain("Funnel completions 2");
		expect(text).toContain("join");
		expect(text).not.toContain("private-name");
	},
);

it("confirms stored browser activity without an event age or warning", async () => {
	const { text, requests } = await render(
		{
			hostnames: {
				...hosts,
				hostnames: [
					{
						...host,
						state: "stale",
						age_seconds: 4021800,
						last_event_at: "2026-11-01T10:00:00Z",
					},
					{ hostname: "other.test", ...never, age_seconds: null },
				],
			},
			"query/totals": { ...totals, metrics: { pageviews: 0, events: 3 } },
			funnels: { funnels: [], next_after: null },
		},
		{ ...site, hostnames: ["shop.test", "other.test"] },
	);
	expect(text).toContain("shop.test Browser event stored");
	expect(text).not.toContain("2026-11-01 11:00");
	expect(text).toContain("other.test Waiting for a browser event");
	expect(text).toContain("Open a public page with tracking allowed");
	expect(text).not.toContain("Stale");
	expect(text).toContain("Page views 0");
	expect(text).toContain("Custom events 3");
	expect(text).toContain("No funnel yet");
	expect(requests).not.toHaveProperty("query/funnel");
});

it("keeps a confirmed browser event when both reports fail", async () => {
	const { text } = await render({ "query/totals": null, funnels: null });
	expect(text).toContain("Browser event stored");
	expect(text).toContain("Page views Unavailable");
	expect(text).toContain("Custom events Unavailable");
	expect(text).toContain("Funnel completions Unavailable");
});

it.each([
	[
		{ ...hosts, site_id: "another" },
		{ ...totals, site_id: "another" },
		{ ...report, site_id: "another" },
	],
	[
		{ ...hosts, hostnames: [] },
		{ ...totals, metrics: { events: 1, pageviews: 2 } },
		{ ...report, counting_unit: "actor" },
	],
	[
		null,
		{ ...totals, range: { ...range, time_zone: "UTC" } },
		{ ...report, range: { ...range, to_date: "2026-12-17" } },
	],
])(
	"withholds mismatched or unavailable evidence %#",
	async (hostnames, counts, funnel) => {
		const { text } = await render({
			hostnames,
			"query/totals": counts,
			"query/funnel": funnel,
		});
		expect(text).toContain("shop.test Unavailable");
		expect(text).toContain("Page views Unavailable");
		expect(text).toContain("Custom events Unavailable");
		expect(text).toContain("Funnel completions Unavailable");
	},
);
