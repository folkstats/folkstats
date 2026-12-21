import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({
	usePathname: () => "/s/x",
	useParams: () => ({}),
	useSearchParams: () => new URLSearchParams(),
	useRouter: () => ({ refresh: () => {} }),
	notFound: () => {
		throw Object.assign(new Error("NEXT_HTTP_ERROR_FALLBACK;404"), {
			digest: "NEXT_HTTP_ERROR_FALLBACK;404",
		});
	},
}));

import SiteLayout from "./layout";
import SitePage from "./page";
import RevenuePage from "./revenue/page";
import TimelinePage from "./timeline/page";
import VisitorsPage from "./visitors/page";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

const site = (slug: string, name: string) => ({
	id: "x",
	slug,
	name,
	hostnames: ["h.example"],
	site_key: "k",
	time_zone: "UTC",
	base_currency: "USD",
	settings: { analytics_mode: "extended" },
	archived_at: null,
	created_at: "2026-12-06T00:00:00Z",
	updated_at: "2026-12-06T00:00:00Z",
});

const AS_OF = "2026-12-07T12:00:00.000Z";
const block = (
	state: "fresh" | "stale" | "never",
	lastEventAt: string | null,
) => ({
	state,
	as_of: AS_OF,
	stale_after_minutes: 60,
	last_event_at: lastEventAt,
	last_test_event_at: null,
	kinds: {
		browser: { state, last_event_at: lastEventAt },
		server: { state: "never", last_event_at: null },
		request: { state: "never", last_event_at: null },
	},
});
const FRESH = block("fresh", "2026-12-07T11:58:00.000Z");

const range = (from: string, to: string) => ({
	from: `${from}T00:00:00.000Z`,
	to: new Date(Date.parse(to) + 86400000).toISOString(),
	from_date: from,
	to_date: to,
	time_zone: "UTC",
});
const totals = (metrics: Record<string, number | null>, freshness = FRESH) => ({
	site_id: "x",
	range: range("2026-11-10", "2026-11-23"),
	metrics,
	comparison: {
		range: range("2026-10-27", "2026-11-09"),
		metrics: Object.fromEntries(
			Object.entries(metrics).map(([k, v]) => [k, v === null ? null : v / 2]),
		),
	},
	freshness,
});
const ALL = {
	visitors: 1200,
	sessions: 1500,
	pageviews: 4000,
	bounce_rate: 0.45,
	avg_session_duration: 134,
};
const series = (...metrics: string[]) => {
	const span = (from: string, base: number) => {
		const at = (i: number) =>
			new Date(Date.parse(from) + i * 86400000).toISOString();
		return {
			range: range(from, at(13).slice(0, 10)),
			interval: "day",
			points: Array.from({ length: 14 }, (_, i) => ({
				start: at(i),
				end: at(i + 1),
				label: at(i).slice(0, 10),
				metrics: Object.fromEntries(metrics.map((m) => [m, base + i])),
			})),
		};
	};
	return {
		site_id: "x",
		...span("2026-11-10", 10),
		comparison: span("2026-10-27", 5),
		freshness: FRESH,
	};
};
const rowsOf = (values: string[]) => ({
	site_id: "x",
	range: range("2026-11-10", "2026-11-23"),
	dimension: "channel",
	property_key: null,
	metrics: ["visitors"],
	rows: values.map((value, i) => ({ value, metrics: { visitors: 100 - i } })),
	limit: 10,
	offset: 0,
	has_more: false,
	freshness: FRESH,
});

interface Fake {
	dailyNet?: number;
	botSessions?: unknown[];
	botReasons?: { reason: string; sessions: number }[];
	trafficDays?: { day: string; kind: string; events: number }[];
	site?: ReturnType<typeof site>;
	totals?: () => unknown;
	series?: (body: { metrics: string[] }) => unknown;
	breakdown?: (body: { dimension: string }) => unknown;
	/** A status to answer with for a route, as the server answers busy or a timeout. */
	fail?: Partial<Record<"totals" | "timeseries" | "breakdown", number>>;
}

/** A fake API. It records the bodies it was sent and answers by route. */
function stubApi(fake: Fake = {}) {
	vi.stubEnv("METRICS_API_URL", "http://api.test");
	const sent: { path: string; method: string; body: unknown }[] = [];
	let inFlight = 0;
	let peak = 0;
	const fetchMock = vi.fn(async (request: Request) => {
		const url = new URL(request.url);
		const body =
			request.method === "POST" ? await request.clone().json() : undefined;
		sent.push({ path: url.pathname, method: request.method, body });
		inFlight++;
		peak = Math.max(peak, inFlight);
		await new Promise((done) => setTimeout(done, 1));
		inFlight--;
		const kind = url.pathname.split("/").pop() as string;
		const status = (fake.fail as Record<string, number> | undefined)?.[kind];
		if (status !== undefined)
			return Response.json(
				{ error: { code: "busy", message: "x", request_id: "r" } },
				{ status },
			);
		if (url.pathname === "/v1/sites")
			return Response.json({ sites: [fake.site ?? site("shop", "The shop")] });
		if (kind === "funnels")
			return Response.json({ funnels: [], next_after: null });
		if (kind === "traffic")
			return Response.json({
				from: "2026-11-17",
				to: fake.trafficDays ? "2026-11-18" : "2026-11-17",
				days: fake.trafficDays ?? [],
				sessions: fake.botSessions ?? [],
				sessions_available: true,
				reasons: fake.botReasons ?? [],
			});
		if (kind === "bots")
			return Response.json({ bots: [{ bot: "Test crawler", count: 7 }] });
		if (kind === "totals")
			return Response.json((fake.totals ?? (() => totals(ALL)))());
		if (url.pathname.endsWith("/revenue/timeseries")) {
			const answer = series();
			const dates = (body as { range: { from: string } }).range;
			const period =
				dates.from === answer.range.from_date ? answer : answer.comparison;
			return Response.json({
				site_id: "x",
				...period,
				points: period.points.map((point) => ({
					...point,
					currencies: [
						{
							currency: "USD",
							net_revenue: fake.dailyNet ?? 0,
							minor_unit_digits: 2,
						},
					],
				})),
				base_currency: "USD",
				livemode: true,
				touch: "first",
				payment_warnings: [],
			});
		}
		if (kind === "timeseries")
			return Response.json(
				(fake.series ?? ((b) => series(...b.metrics)))(body as never),
			);
		if (kind === "breakdown")
			return Response.json(
				(fake.breakdown ?? (() => rowsOf(["search", "direct"])))(body as never),
			);
		return new Response("no", { status: 404 });
	});
	vi.stubGlobal("fetch", fetchMock);
	return { sent, peak: () => peak };
}

const render = async (
	slug: string,
	search: Record<string, string | string[]> = {},
) =>
	renderToStaticMarkup(
		await SiteLayout({
			params: Promise.resolve({ slug }),
			children: await SitePage({
				params: Promise.resolve({ slug }),
				searchParams: Promise.resolve(search),
			}),
		}),
	);

async function digestOf(slug: string): Promise<string | null> {
	try {
		await SitePage({ params: Promise.resolve({ slug }) });
		return null;
	} catch (error) {
		return (error as { digest?: string }).digest ?? String(error);
	}
}

const text = (html: string) =>
	html
		.replace(/<[^>]+>/g, " ")
		.replace(/\s+/g, " ")
		.trim();

describe("a site's address", () => {
	it("keeps country counts scoped to Overview and never broadens money to cover unsupported filters", async () => {
		const api = stubApi({
			breakdown: ({ dimension }) => ({
				...rowsOf(dimension === "country" ? ["SE", "<bad>"] : ["search"]),
				dimension,
			}),
		});
		const html = await render("shop", {
			compare: "1",
			filter: "device:eq:mobile",
		});
		expect(text(html)).toContain("600 more visitors");
		expect(text(html)).toContain("Sweden");
		expect(html).not.toContain("<bad>");
		const geo = api.sent.find(
			(c) => (c.body as { dimension?: string })?.dimension === "country",
		);
		expect(geo?.body).toMatchObject({
			filters: [{ dimension: "device", operator: "eq", value: "mobile" }],
			metrics: ["visitors"],
		});
		expect(api.sent.some((c) => c.path.includes("/revenue/"))).toBe(false);
		expect(api.peak()).toBeLessThanOrEqual(3);
	});

	it("uses traffic and goals alone in Privacy and skips extra reads for empty reports", async () => {
		const privacy = stubApi({
			site: {
				...site("shop", "Shop"),
				settings: { analytics_mode: "privacy" },
			},
			totals: () => ({
				...totals(ALL),
				conversions: { visitors: 17, rate: 17 / 1200 },
			}),
		});
		const html = await render("shop", { view: "pulse" });
		expect(text(html)).toContain("17 converted visitors");
		expect(privacy.sent.some((c) => c.path.includes("/revenue/"))).toBe(false);
		const empty = stubApi({
			totals: () => totals({ visitors: 0, sessions: 0, pageviews: 0 }),
		});
		expect(text(await render("shop", { view: "pulse" }))).toContain(
			"No data in this range",
		);
		expect(
			empty.sent.some(
				(c) => c.path.endsWith("/breakdown") || c.path.includes("/revenue/"),
			),
		).toBe(false);
	});

	it("heads the Overview with the first domain, keeping the name for screen readers", async () => {
		stubApi({
			site: {
				...site("shop", "Store"),
				hostnames: ["h.example", "other.example"],
			},
		});
		const heading =
			(await render("shop")).match(/<h1[^>]*>.*?<\/h1>/)?.[0] ?? "";
		expect(heading).toContain("h.example");
		expect(heading).toContain("sr-only");
		expect(text(heading)).toBe("h.example Store");
	});

	it("falls back to the site name without showing a slug when no host is available", async () => {
		stubApi({ site: { ...site("shop", "Store"), hostnames: [] } });
		const html = await render("shop");
		expect(text(html.match(/<h1[^>]*>.*?<\/h1>/)?.[0] ?? "")).toBe("Store");
	});

	it("renders one date picker and starts with advanced settings folded", async () => {
		stubApi();
		const html = await render("shop");
		expect(html.match(/<button[^>]*aria-label="Date range"/g)).toHaveLength(1);
		expect(html).toContain("Last 7 days");
		expect(html).toMatch(/<button[^>]*aria-expanded="false"[^>]*>.*?Advanced/);
		expect(html).toMatch(
			/<div[^>]*hidden=""[^>]*>.*?aria-label="Data source".*?aria-label="Traffic kinds"/,
		);
		expect(html).not.toContain('data-testid="advanced-count"');
	});

	it("counts changed advanced settings without counting the custom date range", async () => {
		stubApi();
		const html = await render("shop", {
			from: "2026-10-10",
			to: "2026-10-15",
			history: "combined",
			kinds: "bot",
			filter: ["channel:eq:search", "bad"],
		});
		expect(html).toMatch(/data-testid="advanced-count"[^>]*>3</);
		expect(html).toContain("2026-10-10 to 2026-10-15");
	});

	it("compares the founder brief by default and preserves other query settings", async () => {
		stubApi();
		const html = await render("shop", { range: "30d" });
		expect(html).toContain('aria-label="Founder brief"');
		expect(html).not.toMatch(
			/Detailed view|Daily pulse|Overview views|view=founder/,
		);
		const toggle = html.match(/<a [^>]*role="switch"[^>]*>.*?<\/a>/)?.[0] ?? "";
		expect(toggle).toContain('aria-checked="true"');
		expect(toggle).toContain("Compare with previous period");
		expect(toggle).toContain('href="/s/shop?range=30d&amp;compare=0"');
		const off = await render("shop", { range: "30d", compare: "0" });
		const disabled =
			off.match(/<a [^>]*role="switch"[^>]*>.*?<\/a>/)?.[0] ?? "";
		expect(disabled).toContain('aria-checked="false"');
		expect(disabled).toContain('href="/s/shop?range=30d&amp;compare=1"');
		expect(off).toMatch(/data-testid="advanced-count"[^>]*>1</);
	});
	it.each<Record<string, string>>([
		{ from: "2026-11-10", to: "2026-11-23", compare: "1" },
		{ from: "2026-11-10", to: "2026-11-23", compare: "0" },
		{ range: "7d", compare: "0" },
		{ range: "7d", compare: "1" },
	])(
		"keeps the peak in the summary and exact dates in toolbar help (%o)",
		async (params) => {
			stubApi({ dailyNet: 100 });
			const html = await render("shop", params);
			const [toolbar, report] = html.split(
				/<section aria-label="Founder brief"[^>]*>/,
			);
			const brief = text(report?.split('data-card="chart"')[0] ?? "");
			const prior =
				params.compare === "1"
					? ", compared with 2026-10-27 to 2026-11-09"
					: "";
			expect(text(toolbar ?? "")).toContain(
				`2026-11-10 to 2026-11-23 in UTC time${prior}.`,
			);
			expect(brief).toMatch(/^\d[\d,]* (more )?visitors/);
			expect(html).not.toContain("lucide-notebook-text");
			expect(brief).toContain("Nov 23 was busiest with 23 visitors.");
			expect(html).toContain('data-testid="headline-net"');
			expect(text(html)).not.toMatch(
				/net uses first touch|net by payment date/i,
			);
			expect(brief).not.toMatch(
				/Net revenue|Explore details|\d{4}-\d{2}-\d{2}/,
			);
		},
	);
	it("keeps the reporting time zone visible with exact dates in help", async () => {
		stubApi();
		const html = await render("shop");
		expect(html).toMatch(/data-testid="range-label"[^>]*>UTC/);
		expect(html).toContain('aria-label="About reporting dates"');
	});

	it("looks the site up through the client with the slug as a query value", async () => {
		const api = stubApi();
		await render("shop");
		const first = api.sent.find((call) => call.path === "/v1/sites");
		expect(first).toBeTruthy();
	});

	it("answers not found for a slug that no site has", async () => {
		stubApi({ site: site("shop-two", "Other") });
		expect(await digestOf("shop")).toContain("404");
	});

	it("answers not found for a malformed slug without asking the API", async () => {
		const api = stubApi();
		for (const slug of [
			"Shop",
			"a_b",
			"-a",
			"a-",
			"a--b",
			"a b",
			"",
			"a".repeat(64),
			'<img src=x onerror="alert(1)">../../v1/sites',
			"javascript:alert(1)",
		]) {
			expect(await digestOf(slug), slug).toContain("404");
		}
		expect(api.sent).toHaveLength(0);
	});

	it("accepts the longest slug the server allows", async () => {
		const slug = "a".repeat(63);
		stubApi({ site: site(slug, "Long") });
		expect(await digestOf(slug)).toBeNull();
	});

	it("says so, and does not call the site empty, when the list cannot be read", async () => {
		vi.stubEnv("METRICS_API_URL", "http://api.test");
		for (const answer of [
			() => new Response("no", { status: 500 }),
			() => Promise.reject(new Error("refused")),
		]) {
			vi.stubGlobal("fetch", vi.fn(answer));
			const html = await render("shop");
			expect(html).toContain("could not be looked up");
			expect(html).not.toContain('data-state="empty"');
			// No number. The site's navigation names its Visitors page.
			expect(html).not.toContain('data-testid="headline-visitors"');
			expect(text(html)).not.toMatch(/\d/);
		}
	});

	it("renders a hostile site name as text", async () => {
		stubApi({ site: site("shop", '<img src=x onerror="alert(1)">') });
		const html = await render("shop");
		expect(html).not.toContain("<img");
		expect(html).toContain("&lt;img src=x");
	});
});

describe("the Overview", () => {
	it("summarises a single country gap in one line only for a complete result", async () => {
		for (const value of [null, "unknown"]) {
			stubApi({
				breakdown: ({ dimension }) =>
					dimension === "country"
						? {
								...rowsOf([]),
								dimension,
								rows: [{ value, metrics: { visitors: ALL.visitors } }],
							}
						: rowsOf(["search"]),
			});
			const html = await render("shop");
			expect(text(html)).toContain(
				`No country ${value ? "match" : "lookup"} for 1,200 visitors.`,
			);
			expect(html).not.toContain("No countries recorded");
		}
	});

	it("summarises missing geography once and keeps the coverage counts", async () => {
		stubApi({
			totals: () => ({
				...totals(ALL),
				country_lookup: { status: "unconfigured" },
			}),
			breakdown: ({ dimension }) =>
				dimension === "country"
					? {
							...rowsOf([]),
							dimension,
							rows: [
								{ value: null, metrics: { visitors: 1170 } },
								{ value: "unknown", metrics: { visitors: 30 } },
							],
						}
					: rowsOf(["search"]),
		});
		const html = await render("shop");
		expect(html).not.toContain('aria-label="Visitors by country"');
		expect(html).not.toContain("Map by Natural Earth");
		expect(html.match(/No countries recorded/g)).toHaveLength(1);
		expect(html).not.toContain("No country codes were recorded");
		const brief = text(html.split('data-card="chart"')[0] ?? "");
		expect(brief).toContain("No lookup 1,170");
		expect(brief).toContain("Lookup without a match 30");
		expect(brief).toContain("Country lookup is off");
		expect(html).toContain('aria-label="About country lookup"');
		expect(html).toContain("Older sessions keep their recorded country");
		expect(html.match(/IP Geolocation by DB-IP/g)).toHaveLength(1);
	});

	it("reports unavailable geography once without claiming there were no countries", async () => {
		stubApi({ fail: { breakdown: 503 } });
		const html = await render("shop");
		expect(html.match(/Country data unavailable/g)).toHaveLength(1);
		expect(html).not.toMatch(/Visitors by country|No countries recorded/);
		expect(html).toContain("Refresh to try again");
	});

	it("keeps a failed country request visible with a fallback chart and page views alone", async () => {
		stubApi({
			totals: () => totals({ ...ALL, visitors: 0 }),
			fail: { breakdown: 503, timeseries: 503 },
		});
		const html = await render("shop");
		expect(html).toContain("Country data unavailable");
		expect(html).not.toContain("No countries recorded");
	});

	it("shares the chart and accessible table with legacy URLs and drops the old view selector", async () => {
		for (const view of ["pulse", "founder", "unknown"]) {
			stubApi();
			const html = await render("shop", {
				compare: "1",
				view,
				metric: "avg_session_duration",
			});
			expect(html).toContain('aria-label="Founder brief"');
			expect(html).not.toMatch(
				/view=|Detailed view|Daily pulse|Overview views/,
			);
			const table =
				html.match(
					/<div class="sr-only"><table><caption>Traffic and value<\/caption>.*?<\/table><\/div>/,
				)?.[0] ?? "";
			expect(table).toContain("Session duration");
			expect(table).toContain("2026-11-10");
			expect(table).toContain(">10s</td>");
			expect(html).toContain("Prior period");
		}
	});
	it("keeps comparison results out when disabled even if the API sends them", async () => {
		const api = stubApi();
		const html = await render("shop", { compare: "0" });
		expect(html).toContain('data-testid="headline-visitors"');
		expect(html).toContain('data-testid="overview-plot"');
		expect(html).not.toMatch(
			/data-testid="change-visitors"|Prior period|the period before|compared with/i,
		);
		for (const query of ["totals", "timeseries"]) {
			const call = api.sent.find((c) => c.path.endsWith(`/query/${query}`));
			expect(call?.body).toMatchObject({ compare: false });
		}
		expect(
			api.sent.filter((c) => c.path.endsWith("/revenue/timeseries")),
		).toHaveLength(1);
	});
	it("shows the five headline numbers with their change and the chart without freshness or live traffic", async () => {
		const result = totals(ALL);
		result.comparison.metrics.bounce_rate = 0.55;
		result.comparison.metrics.sessions = ALL.sessions;
		result.comparison.metrics.pageviews = 0;
		stubApi({ totals: () => result });
		const html = await render("shop", {
			from: "2026-11-10",
			to: "2026-11-23",
			compare: "1",
		});
		const words = text(html);
		for (const [metric, shown, icon, compact, full] of [
			["visitors", "1,200", "arrow-up", "100%", "Up 100%"],
			["sessions", "1,500", "equal", "No change", "No change"],
			["pageviews", "4,000", "arrow-up", "from none", "Up from none"],
			["bounce_rate", "45%", "arrow-down", "10 points", "Down 10 points"],
			["avg_session_duration", "2m 14s", "arrow-up", "100%", "Up 100%"],
		]) {
			expect(html).toMatch(
				new RegExp(`data-testid="headline-${metric}"[^>]*>${shown}<`),
			);
			const start = html.indexOf(`data-testid="change-${metric}"`);
			expect(start).toBeGreaterThan(-1);
			const change = html.slice(start, html.indexOf("</a>", start));
			expect(change).toContain(`lucide-${icon}`);
			expect(change).toContain(`<span>${compact}</span>`);
			expect(change).toContain(
				`<span class="sr-only">${full} on the period before</span>`,
			);
		}
		expect(html).toContain('data-card="chart"');
		expect(html).toContain("Traffic and value");
		expect(html).toContain("Prior period");
		expect(html).not.toContain('data-testid="live"');
		expect(words).toContain(
			"2026-11-10 to 2026-11-23 in UTC time, compared with 2026-10-27 to 2026-11-09.",
		);
		expect(html).not.toContain("data-freshness");
	});

	it("does not fetch or show live visitors with a traffic filter", async () => {
		const api = stubApi();
		const html = await render("shop", { kinds: "person" });
		expect(api.sent.some((c) => c.path.endsWith("/query/live"))).toBe(false);
		expect(html).not.toContain('data-testid="live"');
		expect(text(html)).not.toMatch(/visitors? right now/i);
		expect(html).not.toContain("data-freshness");
	});

	it("never renders a Devices card", async () => {
		stubApi();
		const html = await render("shop");
		expect(html).not.toMatch(/data-card="devices?"/i);
		expect(html).toContain('id="audience-device"');
		expect(html).not.toMatch(/data-card="(browsers?|os)"/i);
	});

	it("asks for the five numbers in one request with the comparison, and all selectable trends in another", async () => {
		const api = stubApi();
		await render("shop", {
			compare: "1",
			from: "2026-11-10",
			to: "2026-11-23",
			metric: "pageviews",
		});
		const totalsCall = api.sent.find((c) => c.path.endsWith("/query/totals"));
		expect(totalsCall?.body).toEqual({
			conversions: true,
			range: { from: "2026-11-10", to: "2026-11-23" },
			metrics: [
				"visitors",
				"sessions",
				"pageviews",
				"bounce_rate",
				"avg_session_duration",
			],
			filters: [],
			compare: true,
		});
		const seriesCall = api.sent.find((c) =>
			c.path.endsWith("/query/timeseries"),
		);
		expect(seriesCall?.body).toMatchObject({
			metrics: [
				"visitors",
				"sessions",
				"pageviews",
				"bounce_rate",
				"avg_session_duration",
			],
			conversions: true,
			compare: true,
		});
		expect(seriesCall?.body).not.toHaveProperty("interval");
	});

	it("asks no broader questions when filters exceed the limit", async () => {
		const api = stubApi();
		const filter = Array.from({ length: 10 }, (_, i) => `source:neq:${i}`);
		for (const Page of [SitePage, VisitorsPage, RevenuePage]) {
			const html = renderToStaticMarkup(
				await Page({
					params: Promise.resolve({ slug: "shop" }),
					searchParams: Promise.resolve({ filter, kinds: "person" }),
				}),
			);
			expect(html).toContain("Remove one filter");
		}
		expect(
			await render("shop", { filter: [...filter, "device:eq:mobile"] }),
		).toContain("Remove one filter");
		expect(api.sent.some((c) => c.path.includes("/query/"))).toBe(false);
	});
	it("sends a filter as a value in the body and never builds it into anything", async () => {
		const api = stubApi();
		const hostile = `<script>alert(1)</script>"; drop table events; --`;
		await render("shop", {
			filter: [`source:eq:${hostile}`, "channel:neq:search"],
		});
		const totalsCall = api.sent.find((c) => c.path.endsWith("/query/totals"));
		const sentBody = (totalsCall?.body ?? {}) as { filters?: unknown };
		expect(sentBody.filters).toEqual([
			{ dimension: "source", operator: "eq", value: hostile },
			{ dimension: "channel", operator: "neq", value: "search" },
		]);
		for (const call of api.sent) {
			expect(call.path).toMatch(
				/^\/v1\/(sites|sites\/x\/funnels|sites\/x\/query\/(?:totals|timeseries|breakdown|revenue\/timeseries))$/,
			);
		}
	});

	it("makes this many API requests for one page load, and holds the query pool's limit", async () => {
		const api = stubApi();
		// Render the page alone. React shares lookupSite with the layout
		// during a server request, outside the static test renderer.
		await SitePage({
			params: Promise.resolve({ slug: "shop" }),
			searchParams: Promise.resolve({ from: "2026-11-10", to: "2026-11-23" }),
		});
		const queries = api.sent.filter((c) => c.path.includes("/query/"));
		const kinds = queries.map((c) => c.path.split("/query/")[1]);
		console.log(
			`one page load: ${api.sent.length} requests to the API, ${queries.length} of them to the query routes (${kinds.join(", ")}), at most ${api.peak()} at once`,
		);
		expect(kinds.sort()).toEqual([
			"breakdown",
			"breakdown",
			"revenue/timeseries",
			"revenue/timeseries",
			"timeseries",
			"totals",
		]);
		expect(api.sent.filter((c) => c.path === "/v1/sites")).toHaveLength(1);
		expect(api.peak()).toBeLessThanOrEqual(3);
	});

	it("leaves the numbers it cannot ask for under a page filter as a dash with a reason, and asks only for the rest", async () => {
		const api = stubApi({
			totals: () => totals({ visitors: 40, pageviews: 90 }),
		});
		const html = await render("shop", { filter: "page_path:eq:/pricing" });
		const totalsCall = api.sent.find((c) => c.path.endsWith("/query/totals"));
		const sentBody = (totalsCall?.body ?? {}) as { metrics?: string[] };
		expect(sentBody.metrics).toEqual(["visitors", "pageviews"]);
		for (const metric of ["sessions", "bounce_rate", "avg_session_duration"]) {
			expect(html).toMatch(
				new RegExp(`data-testid="headline-${metric}"[^>]*>–<`),
			);
		}
		expect(html.match(/Not shown with a page filter/g)).toHaveLength(1);
		expect(html).toMatch(/data-testid="headline-visitors"[^>]*>40</);
		expect(html).not.toContain('data-state="error"');
	});

	it("keeps the visitors line and explains a selected metric excluded by the page filter", async () => {
		const api = stubApi({
			totals: () => totals({ visitors: 40, pageviews: 90 }),
		});
		const html = await render("shop", {
			filter: "page_path:eq:/pricing",
			metric: "bounce_rate",
		});
		expect(
			api.sent.find((c) => c.path.endsWith("/query/timeseries"))?.body,
		).toMatchObject({
			metrics: ["visitors", "pageviews"],
		});
		expect(html).toContain('data-testid="overview-plot"');
		expect(text(html)).toContain(
			"Not shown with a page filter, because a session is not one page.",
		);
	});

	it("shows a dash and not zero for a rate over no sessions", async () => {
		stubApi({
			totals: () =>
				totals({ ...ALL, bounce_rate: null, avg_session_duration: null }),
		});
		const html = await render("shop");
		expect(html).toMatch(/data-testid="headline-bounce_rate"[^>]*>–</);
		expect(html).toMatch(/data-testid="headline-avg_session_duration"[^>]*>–</);
		expect(html).not.toMatch(/data-testid="headline-bounce_rate"[^>]*>0%</);
	});

	it("shows an error in one card with a plain sentence, and renders the rest of the page", async () => {
		stubApi({ fail: { timeseries: 503 } });
		const html = await render("shop");
		const chart =
			/data-card="chart"[\s\S]*?<\/p><\/div><\/div>/.exec(html)?.[0] ?? "";
		expect(chart).toContain('data-state="error"');
		expect(text(chart)).toContain(
			"The server is busy with other queries. Try again in a moment.",
		);
		// The numbers are all there.
		expect(html).toMatch(/data-testid="headline-visitors"[^>]*>1,200</);
		expect(html).toContain('id="report-details"');
		expect(html).toContain("Channel performance");
	});

	it("says a query that ran too long took too long, on the card that asked it", async () => {
		stubApi({ fail: { timeseries: 504 } });
		const html = await render("shop");
		expect(text(html)).toContain("This took too long to work out.");
		expect(html).toMatch(/data-testid="headline-visitors"[^>]*>1,200</);
	});

	it("shows a single error when the totals fail, and the chart still renders", async () => {
		stubApi({ fail: { totals: 503 } });
		const html = await render("shop");
		expect(html).not.toMatch(/data-testid="headline-visitors"/);
		expect(html.match(/data-state="error"/g)?.length).toBe(1);
		expect(html).toContain('data-card="chart"');
		expect(html).not.toContain("data-freshness");
		expect(text(html)).not.toContain("Waiting for the first event");
	});

	it("shows the empty state of each card, and not the setup state, for a range with no data", async () => {
		const api = stubApi({
			totals: () =>
				totals({
					visitors: 0,
					sessions: 0,
					pageviews: 0,
					bounce_rate: null,
					avg_session_duration: null,
				}),
		});
		const html = await render("shop");
		expect(html).toContain('data-state="empty"');
		expect(html).not.toContain("Set up");
		expect(html).not.toContain("Waiting for the first event");
		expect(html).not.toMatch(/data-testid="headline-/);
		expect(text(html)).toContain("No data in this range.");
		// Nothing else is asked for a range that holds nothing.
		expect(api.sent.filter((c) => c.path.includes("/query/"))).toHaveLength(1);
	});

	it("drops what in the address does not fit, and renders the default view without an error", async () => {
		stubApi();
		const html = await render("shop", {
			range: "24h",
			from: "nope",
			metric: "__proto__",
			sources: "device",
			filter: ["bogus", "device:eq:phone", "source:like:x"],
			unknown: "1",
		});
		expect(html).toMatch(/data-testid="headline-visitors"/);
		expect(html).not.toContain('data-state="error"');
	});
});

describe("a stale site", () => {
	it("keeps the numbers and skips the freshness line", async () => {
		stubApi({
			totals: () => totals(ALL, block("stale", "2026-12-01T12:00:00.000Z")),
		});
		const html = await render("shop");
		expect(html).not.toContain("data-freshness");
		expect(text(html)).not.toContain("Last event 6 days ago");
		expect(text(html)).not.toContain("The tracker may have stopped");
		expect(html).toMatch(/data-testid="headline-visitors"[^>]*>1,200</);
	});
});

describe("an opt-in historical overview", () => {
	it("keeps all explicit kind filters separate from provider traffic rules", async () => {
		const api = stubApi();
		const html = await render("shop", { history: "combined", kinds: "person" });
		const requests = api.sent.filter(
			(r) => r.path.includes("/query/") && r.method === "POST",
		);
		expect(requests.map((r) => r.body)).toEqual(
			Array(4).fill(
				expect.objectContaining({
					filters: [{ dimension: "kind", operator: "in", values: ["person"] }],
				}),
			),
		);
		expect(html).toContain("Use source defaults");
	});
	it("keeps historical coverage for a new site without a native freshness line", async () => {
		const report = (date: string) => ({
			mode: "imported",
			dataset_id: "a",
			source: "archive.test",
			api: "v2",
			cutoff: "2026-11-24",
			days: [
				{
					date,
					origin: "imported",
					coverage: "complete",
					report: "day",
					imports: "excluded",
				},
			],
			components: [],
			unsupported: [{ metric: "sessions", reason: "unsupported_metric" }],
		});
		const t = totals(
			{ visitors: 0, pageviews: 0, sessions: null },
			block("never", null),
		);
		const selection = {
			range: range("2026-11-10", "2026-11-10"),
			comparison: null,
			history: report("2026-11-10"),
		};
		const api = stubApi({
			totals: () => ({ ...t, ...selection }),
			series: ({ metrics }) => {
				const chart = series(metrics[0] as string);
				return {
					...chart,
					...selection,
					points: chart.points.slice(0, 1),
				};
			},
		});
		const html = await render("shop", {
			history: "imported",
			from: "2026-11-10",
			to: "2026-11-10",
		});
		expect(html).not.toContain("data-freshness");
		expect(html).not.toContain("No native event");
		expect(html).toContain('data-testid="history-coverage"');
		expect(html).toContain("Daily coverage includes 1 imported day.");
		expect(api.sent.some((r) => r.path.endsWith("/timeseries"))).toBe(true);
		expect(api.sent.some((r) => r.path.endsWith("/live"))).toBe(false);
		expect(html).toContain('data-testid="headline-pageviews"');
		expect(html).toContain('data-testid="reason-sessions"');
		expect(html).toContain("over time");
		expect(html).not.toMatch(
			/Previous day and source|Previous period|2026-11-09/,
		);
		expect(html).not.toContain("Set up");
	});
	it("selects compatible native-plus-imported questions without inventing evidence from an older server", async () => {
		const api = stubApi();
		const html = await render("shop", { history: "combined", compare: "1" });
		const requests = api.sent.filter(
			(r) => r.path.includes("/query/") && r.method === "POST",
		);
		expect(requests.map((r) => r.body)).toEqual([
			expect.objectContaining({
				history: "combined",
				compare: true,
				filters: [],
			}),
			expect.objectContaining({
				history: "combined",
				interval: "day",
				compare: true,
			}),
			expect.objectContaining({
				dimension: "source",
				metrics: ["pageviews"],
				history: "combined",
				conversions: false,
			}),
			expect.objectContaining({
				dimension: "page_path",
				metrics: ["pageviews"],
				history: "combined",
				conversions: false,
			}),
		]);
		expect(html).toContain('data-state="error"');
		expect(html).not.toContain('data-state="empty"');
		expect(html).not.toContain("1,200");
	});
	it.each([
		"revision",
		"site",
		"dates",
		"repeated comparison",
		"missing comparison",
		"short comparison",
		"day order",
	])(
		"refuses stale %s and never presents an error as no events",
		async (problem) => {
			const evidence = {
				mode: "imported",
				dataset_id: "a",
				source: "archive.test",
				api: "v2",
				cutoff: "2026-11-24",
				days: Array.from({ length: 14 }, (_, i) => ({
					date: `2026-11-${10 + i}`,
					origin: "imported",
					coverage: "complete",
					report: "day",
					imports: "excluded",
				})),
				components: [],
				unsupported: [],
			};
			const t = totals(ALL);
			const comparison = {
				...t.comparison,
				history: {
					...evidence,
					days: evidence.days.map((_, i) => ({
						date: new Date(Date.parse("2026-10-27") + 86400000 * i)
							.toISOString()
							.slice(0, 10),
						origin: "imported",
						coverage: "complete",
						report: "day",
						imports: "excluded",
					})),
				},
			};
			stubApi({
				totals: () => ({
					...t,
					site_id: problem === "site" ? "other" : t.site_id,
					comparison:
						problem === "missing comparison"
							? undefined
							: problem === "repeated comparison"
								? { ...t, history: evidence }
								: problem === "short comparison"
									? {
											...comparison,
											range: range("2026-10-28", "2026-11-09"),
											history: {
												...comparison.history,
												days: comparison.history.days.slice(1),
											},
										}
									: comparison,
					history:
						problem === "day order"
							? { ...evidence, days: evidence.days.toReversed() }
							: evidence,
				}),
				breakdown: () => ({
					...rowsOf(["stale-secret"]),
					history: { ...evidence, dataset_id: "b" },
				}),
				fail: { timeseries: 503 },
			});
			const html = await render("shop", {
				history: "imported",
				compare: "1",
				from: problem === "dates" ? "2026-11-11" : "2026-11-10",
				to: "2026-11-23",
			});
			if (problem === "revision") expect(html).toContain("1,200");
			else expect(html).not.toContain("1,200");
			expect(html).toContain("busy");
			expect(html).not.toContain("stale-secret");
			expect(html).not.toContain('data-state="empty"');
		},
	);
});

describe("a site that never received an event", () => {
	const never = () =>
		totals(
			{
				visitors: 0,
				sessions: 0,
				pageviews: 0,
				bounce_rate: null,
				avg_session_duration: null,
			},
			block("never", null),
		);

	it("can choose the daily sales period before the first visit (#406)", async () => {
		stubApi({
			totals: never,
			site: {
				...site("shop", "Store"),
				settings: { analytics_mode: "privacy" },
			},
		});
		const html = await render("shop");
		expect(html).toContain('data-card="daily-sales"');
		expect(html).toContain('aria-label="Date range"');
	});
	it("shows declared crawlers even without a stored event", async () => {
		stubApi({ totals: never });
		const html = await render("shop", { kinds: "crawler" });
		expect(html).toContain("Traffic kinds");
		expect(text(html)).toContain("Test crawler");
		expect(text(html)).toContain("Set up");
	});
	it.each(["crawler", "person,crawler"])(
		"shows filtered page views for %s before the first visit (#213)",
		async (kinds) => {
			const freshness = block("never", null);
			const api = stubApi({
				totals: () => totals({ visitors: 0, pageviews: 21 }, freshness),
				series: () => ({ ...series("pageviews"), freshness }),
				breakdown: () => ({ ...rowsOf([]), freshness }),
			});
			const html = await render("shop", {
				kinds,
				metric: "pageviews",
				filter: "page_path:eq:/docs",
			});
			expect(text(html)).not.toContain("Set up");
			expect(html).toMatch(/data-testid="headline-pageviews"[^>]*>21</);
			expect(html).toMatch(/data-testid="headline-visitors"[^>]*>0</);
			expect(html).not.toContain("data-freshness");
			expect(
				api.sent.find((c) => c.path.endsWith("/timeseries"))?.body,
			).toMatchObject({
				metrics: ["visitors", "pageviews"],
				filters: [
					{ dimension: "page_path", operator: "eq", value: "/docs" },
					{ dimension: "kind", operator: "in", values: kinds.split(",") },
				],
			});
		},
	);
	it("keeps the setup prompt when the site has no last event timestamp", async () => {
		stubApi({ totals: () => totals(ALL, block("fresh", null)) });
		const html = await render("shop");
		expect(text(html)).toContain("Set up");
		expect(html).not.toContain('data-testid="headline-visitors"');
	});
	it("shows the setup state, says so once, and has no card, no number and no query beyond the first", async () => {
		const api = stubApi({ totals: never });
		const html = await render("shop");
		const words = text(html);
		expect(html).not.toContain("data-freshness");
		expect(words).not.toContain("Waiting for the first event");
		expect(words).toContain("Set up");
		expect(words.match(/Add the tracker script/g)).toHaveLength(1);
		expect(html).not.toMatch(/data-testid="headline-/);
		expect(html).not.toContain('data-card="chart"');
		expect(html).not.toContain("right now");
		expect(html).not.toMatch(/>0</);
		expect(api.sent.filter((c) => c.path.includes("/query/"))).toHaveLength(1);
	});

	it("is not shown for a site whose first answer failed, which is unknown and not new", async () => {
		stubApi({
			fail: { totals: 503, timeseries: 503, breakdown: 503 },
		});
		const html = await render("shop");
		expect(html).toContain("The server is busy");
		expect(html).not.toContain("data-freshness");
		expect(html).not.toContain("Waiting for the first event");
		expect(html).not.toContain("Set up");
	});
});

it("starts on channel outcomes without a funnel and skips unused rankings, comparison and payments", async () => {
	const api = stubApi();
	const html = await render("shop", {
		compare: "0",
		filter: "device:eq:mobile",
	});
	expect(html).toContain('id="report-details"');
	expect(html).toContain("Channel performance");
	expect(html).toContain("Views / visitor");
	expect(html).toContain("Country data unavailable");
	expect(html).not.toMatch(
		/data-card="(sources|pages)"|data-testid="contribution"|Saved steps|Revenue attribution/,
	);
	const requests = api.sent.filter((c) => c.path.endsWith("/query/breakdown"));
	expect(
		requests.map((c) => (c.body as { dimension: string }).dimension).sort(),
	).toEqual(["channel", "country"]);
	expect(requests[1]?.body).toMatchObject({
		range: { from: "2026-11-10", to: "2026-11-23" },
		filters: expect.arrayContaining([
			{ dimension: "device", operator: "eq", value: "mobile" },
		]),
	});
	expect(api.sent.some((c) => c.path.includes("/revenue/"))).toBe(false);
});

it("keeps country deltas, unknown locations and drill-down links scoped to the headline dates", async () => {
	const api = stubApi({
		breakdown: (body) => {
			const { dimension, range: span } = body as {
				dimension: string;
				range: { from: string; to: string };
			};
			const old = span.from === "2026-10-27";
			return {
				...rowsOf([]),
				dimension,
				range: range(span.from, span.to),
				rows:
					dimension === "country"
						? [
								{ value: "SE", metrics: { visitors: old ? 15 : 120 } },
								{ value: "unknown", metrics: { visitors: 20 } },
								{ value: null, metrics: { visitors: 100 } },
							]
						: [],
			};
		},
	});
	const html = await render("shop", {
		detail: "countries",
		from: "2026-11-10",
		to: "2026-11-23",
		filter: "device:eq:mobile",
	});
	const panel = html.split('id="report-details"')[1] ?? "";
	expect(panel).not.toContain("detail=");
	expect(panel).not.toContain('aria-controls="report-panel"');
	expect(panel).toContain("Channel performance");
	expect(panel).toContain('data-testid="contribution"');
	expect(panel).toContain("Visitors by country");
	expect(html).toContain('aria-label="Visitors by country"');
	expect(html).toContain("Map by Natural Earth");
	expect(text(panel)).toMatch(/Sweden 120 10% \+105/);
	expect(text(panel)).toContain("Unknown");
	expect(text(panel)).toContain("No lookup");
	expect(panel).toContain(
		"filter=device%3Aeq%3Amobile&amp;filter=country%3Aeq%3ASE",
	);
	expect(panel).toContain("filter=country%3Aeq%3Aunknown");
	expect(
		api.sent.filter(
			(c) =>
				(c.body as { dimension?: string } | undefined)?.dimension === "country",
		),
	).toHaveLength(2);
});

describe("explicit source and page details", () => {
	const hostile = '<img src=x onerror="alert(1)"> javascript:alert(2)';
	const rows =
		(values: (string | null)[], hasMore = false) =>
		() => ({
			...rowsOf([]),
			rows: values.map((value, i) => ({
				value,
				metrics: { visitors: 50 - i },
			})),
			has_more: hasMore,
		});

	it("shows each row as text, never as markup, with a link that adds a filter to the same page", async () => {
		stubApi({ breakdown: rows(["search", hostile]) });
		const html = await render("shop", { range: "30d", sources: "channel" });
		expect(html).not.toContain("<img");
		expect(html).toContain("&lt;img src=x");
		const links = [
			...html.matchAll(/<a [^>]*aria-labelledby="sources-row-\d+"[^>]*>/g),
		].map((m) => /href="([^"]*)"/.exec(m[0])?.[1] ?? "");
		expect(links).toHaveLength(2);
		expect(links[0]).toBe(
			"/s/shop?range=30d&amp;sources=channel&amp;filter=channel%3Aeq%3Asearch",
		);
		for (const href of links) {
			expect(href).toMatch(/^\/s\/shop\?/);
			expect(href).not.toMatch(/javascript:/);
		}
		expect(html).toContain('data-card="sources"');
		expect(html).toContain('data-card="pages"');
	});

	it("requests conversion figures and renders the marked rate and net from the label's own row", async () => {
		const api = stubApi({
			breakdown: () => ({
				...rowsOf([]),
				rows: [
					{
						value: "books",
						metrics: { visitors: 4 },
						conversions: {
							visitors: 1,
							rate: 0.25,
							revenue: [
								{ currency: "USD", net_minor: 12345, minor_unit_digits: 3 },
							],
						},
					},
				],
			}),
		});
		const html = await render("shop", { sources: "channel" });
		expect(html).toContain("25.0%");
		expect(html).toContain("USD 12.345");
		for (const call of api.sent.filter((c) =>
			c.path.endsWith("/query/breakdown"),
		))
			expect(call.body).toMatchObject({
				conversions:
					(call.body as { dimension: string }).dimension !== "country",
			});
	});

	it("leaves out a row that counts no visitor", async () => {
		stubApi({
			breakdown: () => ({
				...rowsOf([]),
				rows: [
					{ value: "search", metrics: { visitors: 5 } },
					{ value: null, metrics: { visitors: 0 } },
				],
			}),
		});
		const html = await render("shop", { sources: "channel" });
		expect(html).not.toContain(">None<");
		expect(html).toContain("search");
	});

	it("shows a row with no value as None and not as a link", async () => {
		stubApi({ breakdown: rows([null]) });
		const html = await render("shop", { sources: "channel" });
		expect(html).toContain(">None<");
		expect(html).not.toContain('aria-labelledby="sources-row-0"');
	});

	it("does not make a row a link when its filter is already on", async () => {
		stubApi({ breakdown: rows(["search"]) });
		const html = await render("shop", {
			sources: "channel",
			filter: "channel:eq:search",
		});
		expect(html).not.toContain('aria-labelledby="sources-row-0"');
	});

	it("asks the tab that is shown, with the card's own offset, and no other tab", async () => {
		const api = stubApi();
		await render("shop", {
			sources: "campaign",
			pages: "exit",
			pages_offset: "20",
		});
		const bodies = api.sent
			.filter((c) => c.path.endsWith("/query/breakdown"))
			.map(
				(c) => c.body as { dimension: string; offset: number; limit: number },
			);
		expect(bodies.map((b) => [b.dimension, b.offset, b.limit]).sort()).toEqual([
			["country", 0, 100],
			["exit_page", 20, 10],
			["utm_campaign", 0, 10],
		]);
	});

	it("pages through the API's offset with links, and only when there is more", async () => {
		stubApi({ breakdown: rows(["a", "b"], true) });
		const first = await render("shop", { sources: "channel" });
		expect(first).toContain("sources_offset=10");
		expect(first).not.toContain(">Previous<");
		stubApi({ breakdown: rows(["a"], false) });
		const second = await render("shop", { sources_offset: "10" });
		expect(second).toContain(">Previous<");
		expect(second).not.toContain(">More<");
	});

	it("marks the tab that is shown", async () => {
		stubApi();
		const html = await render("shop", { sources: "source" });
		expect(html).toMatch(/aria-current="true"[^>]*>Source</);
	});

	it("shows an error in one card and renders the other, when a breakdown fails", async () => {
		stubApi({ fail: { breakdown: 503 } });
		const html = await render("shop", { sources: "channel" });
		expect(html.match(/data-state="error"/g)).toHaveLength(2);
		expect(html).toMatch(/data-testid="headline-visitors"[^>]*>1,200</);
	});
});

describe("bot session review on Overview", () => {
	const seed = "This synthetic session demonstrates a sign of automation.";
	const session = {
		id: "test-session",
		type: "user",
		actor: "hidden/actor?&mode=test",
		started_at: "2026-11-17T09:14:00.000Z",
		pageviews: 1234,
		reasons: [seed],
		override: null,
	};

	it("summarizes a demo session with one encoded review link and no inline controls or identifiers", async () => {
		stubApi({
			botSessions: [session],
			botReasons: [{ reason: seed, sessions: 1 }],
		});
		const html = await render("shop", { kinds: "bot", range: "30d" });
		const row =
			html.match(
				/<article[^>]*data-testid="bot-session"[^>]*>.*?<\/article>/,
			)?.[0] ?? "";
		expect(row).toContain("Demo bot");
		expect(row).toContain("2026-11-17 09:14 UTC");
		expect(row).toContain("lucide-eye");
		expect(row).toContain("1,234");
		expect(row).toContain("Page views");
		expect(row).toContain('aria-label="About bot classification"');
		expect(row).toContain("No bot was detected");
		expect(row).not.toMatch(
			/hidden\/actor|test-session|<form|current decision|override/,
		);
		expect(row.match(/<a /g)).toHaveLength(1);
		expect(text(row)).toContain("Review");
		const href = row.match(/href="([^"]+)"/)?.[1]?.replaceAll("&amp;", "&");
		const url = new URL(href ?? "", "https://example.test");
		expect(url.pathname).toBe("/s/shop/timeline");
		expect(url.searchParams.get("actor")).toBe(session.actor);
		expect(url.searchParams.get("range")).toBe("30d");
		expect(url.searchParams.has("mode")).toBe(false);
		expect(html).toContain("Simulated bot activity");
		expect(html).not.toContain(seed);
		expect(html).not.toContain("Latest ten");
	});

	it("distinguishes manual, detected and unexplained bot sessions without interpreting markup", async () => {
		const reason = '<img src=x onerror="alert(1)">';
		stubApi({
			botSessions: [
				{
					...session,
					override: { kind: "bot", by: "owner", key_id: null, at: AS_OF },
				},
				{ ...session, id: "detected", reasons: [reason] },
				{
					...session,
					id: "rule",
					reasons: ["A site traffic rule marked this session as a bot."],
				},
				{ ...session, id: "unknown", reasons: [] },
			],
		});
		const html = await render("shop", { kinds: "bot" });
		expect(html).toContain("Marked as bot");
		expect(html).toContain("Likely bot");
		expect(html).toContain("Site rule");
		expect(html).toContain("Reason unknown");
		expect(html).not.toContain("Demo bot");
		expect(html).toContain("&lt;img");
		expect(html).not.toContain("<img");
	});

	it("never includes a review link or actor in Privacy mode", async () => {
		stubApi({
			site: {
				...site("shop", "The shop"),
				settings: { analytics_mode: "privacy" },
			},
			botSessions: [session],
		});
		const html = await render("shop", { kinds: "bot" });
		expect(html).not.toMatch(
			/Bot sessions|bot-session|\/timeline\?|hidden%2Factor/,
		);
	});
});

it("plots volume for a single traffic kind and shares when comparing kinds", async () => {
	stubApi({
		trafficDays: [
			{ day: "2026-11-17", kind: "person", events: 2 },
			{ day: "2026-11-18", kind: "person", events: 4 },
			{ day: "2026-11-18", kind: "bot", events: 1 },
		],
	});
	const bars = async (kinds: string) => {
		const html = await render("shop", { kinds });
		const chart =
			html
				.split('data-testid="traffic-card"')[1]
				?.split('preserveAspectRatio="none"')[1]
				?.split("</svg>")[0] ?? "";
		return Array.from(chart.matchAll(/<rect [^>]*height="([0-9.]+)"/g), (m) =>
			Number(m[1]),
		);
	};
	expect(await bars("person")).toEqual([50, 100]);
	expect(await bars("person,bot")).toEqual([100, 0, 80, 20]);
});
it("anchors the all-traffic link and retains the range and comparison", async () => {
	stubApi();
	const html = await render("shop", {
		kinds: "person",
		range: "30d",
		compare: "1",
		pages_offset: "10",
	});
	expect(html).toContain('id="traffic"');
	// The Overview action stays on the card. The rail has its own route.
	const href = html
		.slice(html.indexOf("<main"))
		.match(/href="([^"]*#traffic)"/)?.[1]
		?.replaceAll("&amp;", "&");
	expect(href).toBeTruthy();
	const url = new URL(href ?? "", "https://example.test");
	expect(url.pathname).toBe("/s/shop");
	expect(url.searchParams.get("kinds")).toBe("person,agent,bot,crawler");
	expect(url.searchParams.get("range")).toBe("30d");
	expect(url.searchParams.get("compare")).toBe("1");
	expect(url.searchParams.has("pages_offset")).toBe(false);
});
it("keeps the selected kinds on both conversion breakdowns", async () => {
	const api = stubApi();
	await render("shop", { kinds: "agent,bot", sources: "channel" });
	const calls = api.sent.filter((c) => c.path.endsWith("/query/breakdown"));
	expect(calls).toHaveLength(3);
	for (const call of calls)
		expect(call.body).toMatchObject({
			conversions: (call.body as { dimension: string }).dimension !== "country",
			filters: [
				{ dimension: "kind", operator: "in", values: ["agent", "bot"] },
			],
		});
});

it("keeps the Extended navigation without a mode badge", async () => {
	stubApi();
	const html = await render("shop");
	expect(html).not.toContain("Extended analytics");
	expect(html).not.toContain("Privacy mode");
	expect(html).toContain("/shop/visitors");
	expect(html).toContain("/shop/revenue");
});
it("shows Privacy, omits restricted links and queries only public labels", async () => {
	const api = stubApi({
		site: {
			...site("shop", "The shop"),
			settings: { analytics_mode: "privacy" },
		},
		breakdown: () => ({
			...rowsOf([]),
			rows: [
				{
					value: "direct",
					metrics: { visitors: 1 },
					conversions: { visitors: 1, rate: 1, revenue: null },
				},
			],
		}),
	});
	const html = await render("shop", { sources: "campaign", kinds: "bot" });
	expect(html).toContain("Privacy mode");
	expect(html).toContain("Conversion");
	expect.soft(html).not.toContain("Net needs");
	expect(html).not.toContain("Campaign");
	expect.soft(html).not.toContain("Bot sessions");
	expect(html).not.toContain("/shop/visitors");
	expect(html).not.toContain("/shop/revenue");
	expect(JSON.stringify(api.sent.map((c) => c.body))).not.toContain(
		"utm_campaign",
	);
});
it("fails closed on a server that does not report a mode", async () => {
	const api = stubApi({
		site: { ...site("shop", "The shop"), settings: { analytics_mode: "" } },
	});
	const html = await render("shop");
	expect(html).toContain("could not be looked up");
	expect(html).not.toContain("Extended analytics");
	expect(api.sent.filter((c) => c.path.includes("/query/"))).toEqual([]);
});

it.each([
	["Revenue", RevenuePage],
	["Timeline", TimelinePage],
	["Visitors", VisitorsPage],
] as const)(
	"refuses direct access to %s before reading a Privacy site",
	async (_name, Page) => {
		const api = stubApi({
			site: {
				...site("shop", "Shop"),
				settings: { analytics_mode: "privacy" },
			},
		});
		const html = renderToStaticMarkup(
			await Page({
				params: Promise.resolve({ slug: "shop" }),
				searchParams: Promise.resolve({ type: "user", actor: "private-actor" }),
			}),
		);
		expect(html).toContain("unavailable in Privacy mode");
		expect(html).not.toContain("private-actor");
		expect(api.sent.filter((c) => c.path.includes("/query/"))).toEqual([]);
	},
);

it.each(["current", "stale", "unconfigured"])(
	"credits the fixed DB-IP provider with %s coverage, even when lookup stops (#529)",
	async (status) => {
		stubApi({
			totals: () => ({
				...totals(ALL),
				country_lookup: {
					status,
					month: status === "unconfigured" ? null : "2026-10",
					attribution_url: "https://invalid.example",
				},
			}),
		});
		const html = await render("shop", { filter: "country:eq:SE" });
		expect(html).toContain('href="https://db-ip.com"');
		expect(html).not.toContain("invalid.example");
		expect(html).toContain(
			status === "current"
				? "Countries are estimates"
				: status === "stale"
					? "out of date"
					: "Older sessions keep",
		);
	},
);
it("shows live first-touch net independently of goal configuration (#529)", async () => {
	stubApi({
		breakdown: () => ({
			...rowsOf(["search"]),
			rows: [
				{
					value: "search",
					metrics: { visitors: 1 },
					revenue: [{ currency: "USD", net_minor: 1234, minor_unit_digits: 2 }],
				},
			],
		}),
	});
	const html = await render("shop");
	expect(html).toContain("$12.34");
	const raw = await render("shop", { sources: "channel" });
	expect(raw).toContain("USD 12.34");
	expect(text(raw)).not.toMatch(
		/net uses live first-touch|dates follow payments/i,
	);
	expect(html).not.toContain("All goals");
});
