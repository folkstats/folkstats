import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { Channel } from "@/lib/channels";
import { breakdown, question, type Site } from "@/lib/founder";
import { Acquisition } from "./acquisition";
import { plotPositions } from "./acquisition-charts";
import {
	channelQuestion,
	credited,
	dailySeries,
	sourceChanges,
} from "./acquisition-data";

const request = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/owner", () => ({
	serverApi: async () => ({ POST: request }),
}));
const site: Site = {
	status: "found",
	analyticsMode: "extended",
	id: "demo",
	timeZone: "Asia/Tokyo",
	site: { name: "Demo", slug: "demo" },
};
const view = (search = "", settings: Site = site) =>
	question(
		settings,
		new URLSearchParams(`from=2026-03-01&to=2026-03-02&${search}`),
	);
afterEach(() => {
	request.mockReset();
});
const channelNames: Channel[] = [
	"direct",
	"paid",
	"search",
	"ai_assistant",
	"referral",
	"social",
	"email",
];
it("keeps all seven hit targets separate even when every observation is identical", () => {
	for (const width of [170, 380, 940]) {
		const points = channelNames.map((key) => ({
			key,
			x: 0,
			y: 210,
		}));
		const positions = plotPositions(points, width, 210);
		expect(positions.length).toBe(7);
		for (const [i, p] of positions.entries()) {
			expect(p.cx).toBeGreaterThanOrEqual(0);
			expect(p.cx).toBeLessThanOrEqual(width);
			expect(p.cy).toBeLessThanOrEqual(210);
			for (const other of positions.slice(0, i)) {
				expect(
					Math.hypot(p.cx - other.cx, p.cy - other.cy),
				).toBeGreaterThanOrEqual(44);
			}
		}
	}
});
const range = (dates: { from: string; to: string }) => ({
	from_date: dates.from,
	to_date: dates.to,
	time_zone: site.timeZone,
});
it("keeps customer data scoped to live, first-touch channel results", async () => {
	const q = view("filter=source:eq:Google");
	const data = {
		site_id: site.id,
		range: range(q.dates),
		dimension: "channel",
		touch: "first",
		livemode: true,
	};
	for (const mismatch of [
		{ site_id: "other" },
		{ range: range(q.prior) },
		{ livemode: false },
		{ touch: "last" },
		{ dimension: "source" },
	]) {
		request.mockResolvedValueOnce({ data: { ...data, ...mismatch } });
		expect(await credited(q, q.dates)).toBeNull();
	}
	expect(request.mock.calls[0]?.[1].body).toMatchObject({
		filters: q.filters,
		range: q.dates,
		dimension: "channel",
		touch: "first",
		mode: "live",
	});
	request.mockReset();
	for (const query of ["filter=device:eq:mobile", "kinds=agent"]) {
		expect(await credited(view(query), q.dates)).toBeNull();
	}
	expect(request).not.toHaveBeenCalled();
});
it("reads daily observations in the site calendar, keeps kinds and refuses misaligned data", async () => {
	const q = view("filter=device:eq:mobile&kinds=agent");
	const data = {
		site_id: site.id,
		range: range(q.dates),
		interval: "day",
		points: [
			{ label: "2026-03-01", metrics: { visitors: 7, pageviews: 10 } },
			{ label: "2026-03-02", metrics: { visitors: 0, pageviews: 0 } },
		],
	};
	request.mockResolvedValue({ data });
	const answer = await dailySeries(q, ["search"], "pageviews");
	expect(answer[0]).toMatchObject({
		key: "search",
		visitors: [7, 0],
		outcomes: [10, 0],
	});
	expect(request.mock.calls[0]?.[1].body.filters).toEqual(
		expect.arrayContaining([
			...q.where,
			{ dimension: "channel", operator: "eq", value: "search" },
		]),
	);
	for (const mismatch of [
		{ site_id: "other" },
		{ range: range(q.prior) },
		{ interval: "hour" },
		{ points: [...data.points].reverse() },
	]) {
		request.mockResolvedValueOnce({ data: { ...data, ...mismatch } });
		expect(await dailySeries(q, ["search"], "pageviews")).toEqual([]);
	}
});
it("does not widen the audience when adding a channel would exceed the filter limit", async () => {
	const q = view(
		Array.from({ length: 9 }, (_, i) => `filter=source:neq:source${i}`).join(
			"&",
		),
	);
	expect(channelQuestion(q, "search")).toBeNull();
	expect(await dailySeries(q, ["search"], "pageviews")).toEqual([]);
	expect(request).not.toHaveBeenCalled();
});
it("ranks source gains and refuses to invent a prior count outside a partial list", () => {
	const rows = (values: [string, number][]) =>
		values.map(([value, visitors]) => ({ value, metrics: { visitors } }));
	const current = {
		rows: rows([
			["old", 90],
			["new", 30],
			["rising", 25],
		]),
		has_more: false,
	};
	const prior = {
		rows: rows([
			["old", 100],
			["rising", 10],
		]),
		has_more: true,
	};
	expect(sourceChanges(current, prior).map((r) => [r.value, r.change])).toEqual(
		[
			["rising", 15],
			["old", -10],
			["new", null],
		],
	);
	expect(sourceChanges(current, { ...prior, has_more: false })[0]?.change).toBe(
		30,
	);
});

function demo(traffic = "email") {
	request.mockImplementation(async (route, { body }) => {
		const previous = body.range.from === "2026-02-27";
		const base = {
			site_id: site.id,
			range: range(body.range),
			dimension: body.dimension,
			has_more: false,
		};
		const metrics = { visitors: previous ? 4 : 6, pageviews: 12 };
		const conversions = {
			visitors: 1,
			rate: 1 / metrics.visitors,
			revenue: [
				{ currency: "GBP", net_minor: 1750, minor_unit_digits: 2 },
				{ currency: "USD", net_minor: 900000, minor_unit_digits: 2 },
			],
		};
		if (route.includes("/revenue/"))
			return {
				data: {
					...base,
					touch: "first",
					livemode: true,
					base_currency: "GBP",
					payment_warnings: [],
					unexplained: [],
					rows: [
						{
							value: "email",
							visitors: traffic === "email" ? 6 : 0,
							new_customers: previous ? 1 : 4,
							purchases: 4,
							currencies: [
								{ currency: "GBP", net_revenue: 1750, minor_unit_digits: 2 },
								{ currency: "USD", net_revenue: 900000, minor_unit_digits: 2 },
							],
						},
					],
				},
			};
		if (route.endsWith("/totals"))
			return {
				data: {
					...base,
					metrics: { visitors: 10 },
					conversions: { rate: 0.1 },
				},
			};
		if (route.endsWith("/timeseries"))
			return {
				data: {
					...base,
					interval: "day",
					points: ["2026-03-01", "2026-03-02"].map((label) => ({
						label,
						metrics,
						conversions,
					})),
				},
			};
		return {
			data: {
				...base,
				rows: !traffic
					? []
					: [
							{
								value:
									body.dimension === "channel"
										? traffic
										: "<script>evil()</script>",
								metrics,
								conversions:
									traffic === "email"
										? conversions
										: {
												...conversions,
												revenue: [
													{
														currency: "GBP",
														net_minor: 0,
														minor_unit_digits: 2,
													},
												],
											},
							},
						],
			},
		};
	});
}
it("keeps UTM and money out of Privacy and treats source text as text", async () => {
	demo();
	const html = renderToStaticMarkup(
		await Acquisition({ q: view("", { ...site, analyticsMode: "privacy" }) }),
	);
	expect(html).toContain("Email sources");
	expect(html).toContain("&lt;script&gt;");
	expect(html).not.toMatch(/<script>evil|New customers|GBP|Net revenue/);
	expect(
		request.mock.calls.every(
			([path, { body }]) =>
				!path.includes("/revenue/") && body.dimension !== "utm_campaign",
		),
	).toBe(true);
});
it("compares eligible first payments, names a real goal generically, and keeps currencies apart", async () => {
	demo();
	const settings = { ...site, primaryFunnel: "default" };
	const html = renderToStaticMarkup(
		await Acquisition({ q: view("rank=Visitors&funnel=alternate", settings) }),
	);
	expect(html).toContain("New customers");
	expect(html).toContain("Email campaigns");
	expect(html).toContain("Goal rate");
	expect(html).toContain("10%");
	expect(html).toContain("£17.50");
	expect(html).toContain("Bubble area shows positive net revenue (GBP)");
	expect(html).not.toMatch(
		/first touch|payment dates?|earlier visits can receive credit/i,
	);
	expect(html).not.toMatch(/9,000|Signups|funnel=default/);
	expect(html).toContain("funnel=alternate");
	expect(
		renderToStaticMarkup(await Acquisition({ q: view("", settings) })),
	).toContain("funnel=default");
});

it("offers the same Conversion path next to an explicitly selected channel", async () => {
	demo();
	const report = async (choice: string) =>
		renderToStaticMarkup(
			await Acquisition({ q: view(`funnel=signup&channel=${choice}`) }),
		);
	for (const choice of ["", "search", "unknown"]) {
		const html = await report(choice);
		expect(html).not.toContain("Open Conversion");
		expect(html).toContain("Inspect in Conversion");
	}
	const selected = await report("email");
	expect(selected).toContain(
		'aria-label="Open Conversion for the Email channel"',
	);
	const links = [...selected.matchAll(/href="([^"]*\/conversion\?[^"]*)"/g)];
	expect(links).toHaveLength(2);
	expect(links[0]?.[1]).toBe(links[1]?.[1]);
	expect(links[0]?.[1]).toContain("funnel=signup");
	expect(links[0]?.[1]).toContain("filter=channel%3Aeq%3Aemail");
});

it("asks for the top sources in the exact audience, leaving room for movers outside the first ten", async () => {
	const q = view("filter=channel:eq:search");
	await breakdown(q, q.dates, "source", q.where, false, 100);
	expect(request.mock.calls[0]?.[1].body).toMatchObject({
		dimension: "source",
		limit: 100,
		filters: q.where,
		range: q.dates,
	});
});

it.each(["direct", ""])(
	"keeps payments from earlier visits outside the traffic ranking with %s traffic",
	async (traffic) => {
		demo(traffic);
		const html = renderToStaticMarkup(await Acquisition({ q: view() }));
		expect(html).toContain("Payments from earlier visits");
		expect(html).toContain(
			"Net revenue in GBP for channels without traffic in this period.",
		);
		expect(html).not.toMatch(/first touch|payment dates?/i);
		expect(html).toContain("Email");
		expect(html).toContain("£17.50");
		expect(html).toContain("New customers");
		expect(html).not.toContain("9,000");
		if (!traffic) expect(html).toContain("No traffic");
		else expect(html).toContain("among channels with traffic");
	},
);
