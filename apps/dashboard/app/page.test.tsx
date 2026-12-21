import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const incoming = vi.hoisted(() => ({ value: new Headers() }));
vi.mock("next/headers", () => ({ headers: async () => incoming.value }));
// `redirect` throws in Next.js. The test sees where it was sent.
vi.mock("next/navigation", () => ({
	redirect: (to: string) => {
		throw new Error(`REDIRECT ${to}`);
	},
}));

import Page, { dynamic } from "./page";

type Search = Record<string, string | string[] | undefined>;

async function render(search: Search = {}): Promise<string> {
	return renderToStaticMarkup(
		await Page({ searchParams: Promise.resolve(search) }),
	);
}

const API = "http://api.test:3210";
const NOW = "2026-12-07T12:00:00.000Z";

function hours(visitors: number[]) {
	return Array.from({ length: 24 }, (_, i) => ({
		start: new Date(
			Date.parse("2026-12-06T13:00:00Z") + i * 3_600_000,
		).toISOString(),
		visitors: visitors[i] ?? 0,
		pageviews: visitors[i] ?? 0,
	}));
}

function freshness(
	state: "fresh" | "stale" | "never",
	lastEventAt: string | null,
) {
	return {
		state,
		as_of: NOW,
		stale_after_minutes: 2880,
		last_event_at: lastEventAt,
		last_test_event_at: null,
		kinds: {
			browser: { state, last_event_at: lastEventAt },
			server: { state: "never", last_event_at: null },
			request: { state: "never", last_event_at: null },
		},
	};
}

function row(over: Record<string, unknown> = {}) {
	return {
		id: "11111111-1111-4111-8111-111111111111",
		name: "Shop",
		slug: "shop",
		hostname: "shop.example.test",
		archived_at: null,
		pinned: false,
		analytics_mode: "extended",
		revenue: null,
		last_24h: { visitors: 40, pageviews: 90 },
		previous_24h: { visitors: 20, pageviews: 50 },
		hourly: hours([1, 2, 3, 0, 5]),
		freshness: freshness("fresh", "2026-12-07T11:58:00.000Z"),
		...over,
	};
}

const answer = (
	sites: ReturnType<typeof row>[],
	totals = { pageviews: 90, previous_pageviews: 50 },
) => ({
	since: "2026-12-06T12:00:00.000Z",
	until: NOW,
	previous_since: "2026-12-05T12:00:00.000Z",
	sites,
	totals,
});

const TWO = [
	row(),
	row({
		id: "22222222-2222-4222-8222-222222222222",
		name: "Blog",
		slug: "blog",
		hostname: "blog.example.test",
		last_24h: { visitors: 0, pageviews: 0 },
		previous_24h: { visitors: 0, pageviews: 0 },
		hourly: hours([]),
		freshness: freshness("fresh", "2026-12-05T12:00:00.000Z"),
	}),
];

function stubFetch(body: unknown, init?: ResponseInit) {
	const fetchMock = vi.fn(async (request: Request) =>
		new URL(request.url).pathname === "/v1/sites"
			? Response.json({ sites: [] })
			: Response.json(body, init),
	);
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

const summaryCalls = (fetchMock: ReturnType<typeof stubFetch>) =>
	fetchMock.mock.calls
		.map(([request]) => new URL((request as Request).url))
		.filter((url) => url.pathname === "/v1/sites/summary");

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	incoming.value = new Headers();
});

describe("the Sites page", () => {
	it("opens the explicit list for one site and lets the owner start or resume setup", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		incoming.value = new Headers({ cookie: "mm_session=s" });
		let sites = [row()];
		vi.stubGlobal("fetch", async (request: Request) =>
			Response.json(
				new URL(request.url).pathname === "/v1/auth/session"
					? { csrf_token: "test" }
					: answer(sites),
			),
		);
		const html = await render({ sites: "all" });
		expect(html).toContain('href="/setup/shop"');
		expect(html).toContain('name="sites" value="all"');
		expect(html).toContain("sort=name&amp;sites=all");
		expect(html).toContain("archived=1&amp;sites=all");
		expect(html).toContain("Add site");
		sites = [];
		expect(await render()).toContain("Add site");
		sites = [row({ archived_at: NOW })];
		expect(await render({ archived: "1" })).not.toContain('href="/setup/shop"');
	});

	it("is rendered at request time and never prerendered", () => {
		expect(dynamic).toBe("force-dynamic");
	});

	it("makes one request, to the summary route, with no caching, and nothing else", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		const fetchMock = stubFetch(answer(TWO));
		await render();
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const request = fetchMock.mock.calls[0]?.[0] as Request;
		expect(request.url).toBe(`${API}/v1/sites/summary`);
		expect(request.method).toBe("GET");
		expect(request.cache).toBe("no-store");
	});

	it("passes the owner's cookie on to the API and nothing else", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		incoming.value = new Headers({
			cookie: "s=1",
			"x-forwarded-for": "198.51.100.7",
		});
		const fetchMock = stubFetch(answer(TWO));
		await render();
		const request = fetchMock.mock.calls[0]?.[0] as Request;
		expect([...request.headers.keys()]).toEqual(["cookie"]);
	});

	it("shows one row for each site, each a link to that site's Overview", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		stubFetch(answer(TWO));
		const html = await render();
		expect(html).toMatch(/<h1[^>]*>Sites<\/h1>/);
		expect(html.match(/data-testid="site-card"/g)).toHaveLength(2);
		expect(html).toMatch(/data-slug="shop"/);
		expect(html).toMatch(/href="\/s\/shop"/);
		expect(html).toMatch(/href="\/s\/blog"/);
		expect(html).toContain("shop.example.test");
		expect(html).toMatch(/data-testid="card-visitors"[^>]*>40</);
	});

	it("leads with the host and a local initial, without an invisible tab stop for long names", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		stubFetch(
			answer([
				row({
					name: "A shop with a very long name",
					hostname: "www.shop-with-a-long-domain.test",
				}),
			]),
		);
		const html = await render({ q: "shop" });
		expect(html).toMatch(/data-testid="card-icon"[^>]*>S</);
		expect(html).toMatch(
			/data-testid="card-hostname"[^>]*><span[^>]*>www\.shop-with-a-long-domain\.test</,
		);
		expect(html).toMatch(
			/data-testid="card-name"[^>]*class="sr-only">A shop with a very long name</,
		);
		expect(html).not.toContain("<img");
	});

	it("shows saved names when sorting by name", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		stubFetch(answer(TWO));
		expect(
			(await render()).match(/data-testid="card-name" class="sr-only"/g),
		).toHaveLength(2);
		expect(await render({ sort: "name" })).not.toContain(
			'data-testid="card-name" class="sr-only"',
		);
	});

	it("shows the saved name when no hostname is available", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		stubFetch(answer([row({ hostname: "" })]));
		const html = await render({ q: "shop" });
		expect(html).not.toContain('data-testid="card-hostname"');
		expect(html).toMatch(/data-testid="card-name"[^>]*><span[^>]*>Shop</);
		expect(html).toMatch(/data-testid="card-icon"[^>]*>S</);
	});

	it("puts Visitors and Net revenue on help icons without another Analytics caption", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		stubFetch(answer([row(), row({ ...TWO[1], analytics_mode: "privacy" })]));
		const html = await render();
		const cards = html.slice(html.indexOf('data-testid="site-card"'));
		expect(cards).toContain('aria-label="About Visitors"');
		expect(cards.match(/aria-label="About Net revenue"/g)).toHaveLength(1);
		expect(cards).toContain("lucide-users-round");
		expect(cards).toContain("lucide-banknote");
		expect(cards).toContain("Privacy mode");
		expect(cards).not.toContain(">Analytics<");
	});

	it("asks for the sort, the search and the archived sites that the address names, and drops the rest", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		const fetchMock = stubFetch(answer(TWO));
		await render({
			q: "sh op",
			sort: "name",
			direction: "desc",
			archived: "1",
			evil: "x",
		});
		const [call] = summaryCalls(fetchMock);
		expect(call?.searchParams.get("q")).toBe("sh op");
		expect(call?.searchParams.get("sort")).toBe("name");
		expect(call?.searchParams.get("direction")).toBe("desc");
		expect(call?.searchParams.get("include_archived")).toBe("true");
		expect(call?.searchParams.has("evil")).toBe(false);
		await render({ sort: "revenue", direction: "up", archived: "yes" });
		const second = summaryCalls(fetchMock)[1];
		expect(second?.search).toBe("");
	});

	it("shows a healthy site with no visitors as a real zero and a flat graph, and no more words than that", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		stubFetch(answer(TWO));
		const html = await render();
		const blog = html.slice(html.indexOf('data-slug="blog"'));
		expect(blog).toMatch(/data-testid="card-visitors"[^>]*>0</);
		expect(blog).toContain('data-testid="card-graph"');
		const cards = html.slice(html.indexOf('data-testid="site-card"'));
		expect(cards).not.toContain('data-testid="card-change"');
		expect(cards).not.toContain('data-testid="card-freshness"');
		expect(cards).not.toContain("on the period before");
		expect(cards).not.toContain("Fresh");
	});

	it.each([
		["USD", 2, 0, "$0.00"],
		["EUR", 2, Number.MAX_SAFE_INTEGER, "€90,071,992,547,409.91"],
		["GBP", 2, -1, "-£0.01"],
		["JPY", 0, 4900, "¥4,900"],
		["INR", 2, 100, "₹1.00"],
		["CNY", 2, 200, "CN¥2.00"],
	] as const)(
		"shows %s on a Sites card with its symbol and the supplied precision",
		async (currency, minor_unit_digits, net_minor, expected) => {
			vi.stubEnv("METRICS_API_URL", API);
			stubFetch(
				answer([
					row({
						revenue: {
							last_24h: [{ currency, minor_unit_digits, net_minor }],
							previous_24h: [],
						},
					}),
				]),
			);
			expect(await render({ q: "shop" })).toContain(`>${expected}</dd>`);
		},
	);

	it("keeps dollar currencies distinct and uses a spaced code for a missing symbol", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		stubFetch(
			answer([
				row({
					revenue: {
						last_24h: [
							{ currency: "USD", minor_unit_digits: 2, net_minor: 500 },
							{ currency: "AUD", minor_unit_digits: 2, net_minor: 500 },
							{ currency: "CAD", minor_unit_digits: 2, net_minor: 500 },
							{ currency: "KWD", minor_unit_digits: 3, net_minor: 500 },
						],
						previous_24h: [],
					},
				}),
			]),
		);
		const html = await render({ q: "shop" });
		for (const expected of ["$5.00", "A$5.00", "CA$5.00", "KWD 0.500"]) {
			expect(html).toContain(`>${expected}</dd>`);
		}
	});

	it("shows live revenue even before the first visit and never rounds an unsafe sum", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		stubFetch(
			answer([
				row({
					freshness: freshness("never", null),
					revenue: {
						last_24h: [
							{ currency: "USD", minor_unit_digits: 3, net_minor: -12345 },
							{ currency: "JPY", minor_unit_digits: 0, net_minor: null },
						],
						previous_24h: [],
					},
				}),
			]),
		);
		const html = await render({ q: "shop" });
		expect(html).toContain("Waiting for the first event");
		expect(html).toContain("-$12.345");
		expect(html).toContain("JPY unavailable");
		expect(html).toContain("Net revenue");
		expect(html).not.toContain("Not connected");
	});

	it("keeps a place for revenue that says it is not connected, and never shows a zero for it", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		stubFetch(answer(TWO));
		const html = await render();
		const shop = html.slice(
			html.indexOf('data-slug="shop"'),
			html.indexOf('data-slug="blog"'),
		);
		const revenue = shop.slice(shop.indexOf('data-testid="card-revenue"'));
		expect(revenue).toContain("Net revenue");
		expect(revenue).toContain("Not connected");
		expect(revenue).not.toMatch(/>0</);
		expect(html.match(/data-testid="card-revenue"/g)).toHaveLength(2);
	});

	it("leaves a stale site to its graph, and gives a site with no event its setup state with no zero", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		stubFetch(
			answer([
				row({
					name: "Silent",
					slug: "silent",
					freshness: freshness("stale", "2026-12-02T12:00:00.000Z"),
					last_24h: { visitors: 0, pageviews: 0 },
					hourly: hours([]),
				}),
				row({
					id: "33333333-3333-4333-8333-333333333333",
					name: "New",
					slug: "new",
					freshness: freshness("never", null),
					last_24h: { visitors: 0, pageviews: 0 },
					previous_24h: { visitors: 0, pageviews: 0 },
					hourly: hours([]),
				}),
			]),
		);
		const html = await render();
		const silent = html.slice(
			html.indexOf('data-slug="silent"'),
			html.indexOf('data-slug="new"'),
		);
		expect(silent).not.toContain("data-freshness");
		expect(silent).toContain('data-testid="card-graph"');
		expect(silent).not.toContain("Stale");
		expect(silent).not.toContain("Last event");
		expect(silent).not.toContain("warning");
		const fresh = html.slice(html.indexOf('data-slug="new"'));
		expect(fresh).not.toContain("data-freshness");
		expect(fresh).toContain("Waiting for the first event");
		expect(fresh).toContain("border-dashed");
		expect(fresh).not.toContain('data-testid="card-visitors"');
		expect(fresh).not.toContain('data-testid="card-revenue"');
		expect(fresh).not.toContain('data-testid="card-graph"');
		expect(fresh).not.toContain("Stale");
	});

	it("marks a pinned site in words and an archived site in words", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		stubFetch(
			answer([
				row({ pinned: true }),
				row({
					id: "44444444-4444-4444-8444-444444444444",
					name: "Old",
					slug: "old",
					archived_at: "2026-11-01T00:00:00.000Z",
				}),
			]),
		);
		const html = await render({ archived: "1" });
		expect(html).toMatch(/data-slug="shop"[^>]*data-pinned="true"/);
		expect(html).toContain("Pinned");
		const old = html.slice(html.indexOf('data-slug="old"'));
		expect(old).toContain("Archived");
		expect(old).toMatch(/data-pinned="false"/);
	});

	it("gives every card a pin form with the session's CSRF token, and none without a session (#147)", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		const token = crypto.randomUUID();
		incoming.value = new Headers({ cookie: "mm_session=s" });
		vi.stubGlobal(
			"fetch",
			vi.fn(async (request: Request) => {
				const path = new URL(request.url).pathname;
				if (path === "/v1/auth/session") {
					return Response.json({
						email: "owner@example.test",
						csrf_token: token,
						expires_at: NOW,
					});
				}
				return Response.json(answer([row({ pinned: true }), ...TWO.slice(1)]));
			}),
		);
		const html = await render();
		expect(html.match(/<form [^>]*method="post"/g)).toHaveLength(2);
		expect(html).toContain(
			'action="/v1/sites/11111111-1111-4111-8111-111111111111/pin"',
		);
		expect(html).toContain(
			'action="/v1/sites/22222222-2222-4222-8222-222222222222/pin"',
		);
		expect(html.match(new RegExp(`value="${token}"`, "g"))).toHaveLength(2);
		const shop = html.slice(
			html.indexOf('data-slug="shop"'),
			html.indexOf('data-slug="blog"'),
		);
		expect(shop).toContain('aria-label="Unpin Shop"');
		expect(shop.match(/lucide-pin\b/g)).toHaveLength(1);
		expect(shop).not.toMatch(/<\/svg>Unpin<\/button>/);
		expect(shop).toContain('name="pinned" value="false"');
		const blog = html.slice(html.indexOf('data-slug="blog"'));
		expect(blog).toContain('aria-label="Pin Blog"');
		expect(blog).not.toMatch(/<\/svg>Pin<\/button>/);
		expect(blog).toContain('name="pinned" value="true"');

		incoming.value = new Headers();
		stubFetch(answer([row({ pinned: true }), ...TWO.slice(1)]));
		const without = await render();
		expect(without.match(/lucide-pin\b/g)).toHaveLength(1);
		expect(without).not.toContain('method="post"');
		expect(without).not.toContain("csrf_token");
	});

	it("draws the graph with attributes only and gives the numbers as text for a screen reader", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		stubFetch(answer(TWO));
		const html = await render();
		expect(html).not.toMatch(/style=/);
		const graph = html.slice(html.indexOf('data-testid="card-graph"'));
		expect(graph).toContain("<polyline");
		expect(graph).toMatch(/Visitors each hour, oldest first\. 1, 2, 3, 0, 5/);
	});

	it("totals page views for the window and the change, and says visitors are not added up", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		stubFetch(answer(TWO, { pageviews: 1284, previous_pageviews: 642 }));
		const html = await render();
		expect(html).toMatch(/data-testid="pageviews"[^>]*>1,284</);
		expect(html).toContain(
			'<span class="sr-only">Up 100% on the period before</span>',
		);
		expect(html).toContain('aria-label="About page view totals"');
		expect(html).toContain("Visitors are not added up across sites");
		expect(html).toContain("one person on two sites");
	});

	it("shows no visitor total anywhere, whatever the rows hold", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		const marker = 7137;
		stubFetch(
			answer(
				[
					row({ last_24h: { visitors: 4_000, pageviews: 1 } }),
					row({
						id: "22222222-2222-4222-8222-222222222222",
						slug: "b",
						name: "B",
						last_24h: { visitors: 3_000, pageviews: 1 },
					}),
					row({
						id: "33333333-3333-4333-8333-333333333333",
						slug: "c",
						name: "C",
						last_24h: { visitors: 137, pageviews: 1 },
					}),
				],
				{ pageviews: 3, previous_pageviews: 3 },
			),
		);
		const html = await render();
		// 4,000 + 3,000 + 137, in the two ways a number is written.
		expect(html).not.toContain(String(marker));
		expect(html).not.toContain("7,137");
		const totals = html.slice(html.indexOf('data-testid="totals"'));
		const line = totals.slice(0, totals.indexOf("</section>"));
		// The only word "visitors" in the totals line is the sentence that says
		// they are not added.
		expect(line.match(/[Vv]isitors/g)).toHaveLength(1);
		expect(line).toContain("not added up");
	});

	it("says there is no site that matches a search, which is not an empty install", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		stubFetch(answer([], { pageviews: 0, previous_pageviews: 0 }));
		const html = await render({ q: "zzz" });
		expect(html).toContain("No site matches");
		expect(html).not.toContain("No sites yet");
	});

	it("keeps the search, the sort and the toggle in the address as plain links and a GET form", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		stubFetch(answer(TWO));
		const html = await render({ q: "sh", sort: "name" });
		expect(html).toMatch(/<form[^>]*method="get"/i);
		expect(html).toMatch(
			/<input[^>]*type="search"[^>]*name="q"[^>]*value="sh"/,
		);
		expect(html).toMatch(
			/<input[^>]*type="hidden"[^>]*name="sort"[^>]*value="name"/,
		);
		expect(html).toContain('aria-label="Sort sites"');
		expect(html).toMatch(/href="\/\?q=sh&amp;sort=name&amp;direction=desc"/);
		expect(html).toMatch(/href="\/\?q=sh&amp;sort=last_event"/);
		expect(html).toMatch(/href="\/\?q=sh&amp;sort=name&amp;archived=1"/);
		expect(html).toContain("Show archived sites");
		expect(html).not.toMatch(/<script/);
	});

	it("renders what the owner wrote as text, and makes no address of it", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		const hostile = '<img src=x onerror="alert(1)">';
		stubFetch(
			answer([
				row({
					name: hostile,
					hostname: "javascript:alert(1)",
					slug: "shop",
				}),
			]),
		);
		const html = await render({ q: hostile });
		expect(html).not.toContain("<img");
		expect(html).toContain("&lt;img");
		const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
		for (const href of hrefs) expect(href).toMatch(/^\/(s\/shop)?(\?.*)?$/);
		expect(html).not.toContain('href="javascript');
	});

	it("goes straight to the one site of an install that has one", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		stubFetch(answer([row()]));
		await expect(render()).rejects.toThrow("REDIRECT /s/shop");
	});

	it("does not redirect a person who is searching or looking at archived sites", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		stubFetch(answer([row()]));
		expect(await render({ q: "sh" })).toContain('data-slug="shop"');
		expect(await render({ archived: "1" })).toContain('data-slug="shop"');
	});

	it("gives the first step to add a site and offers an API example on request", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		stubFetch(answer([], { pageviews: 0, previous_pageviews: 0 }));
		const html = await render();
		expect(html).toContain("No sites yet");
		expect(html).toContain("POST /v1/sites");
		expect(html).toContain("folkstats sites create");
		expect(html).toContain('aria-label="About adding a site"');
		expect(html).toContain("shop.example");
		expect(html).not.toMatch(/<form/);
		expect(html).not.toContain('data-testid="site-card"');
	});

	it("answers with a normal page, and shows no zero, when the list cannot be read", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		for (const [label, make] of [
			["a 500", () => stubFetch({}, { status: 500 })],
			["not JSON", () => stubFetch("<html>", { status: 200 })],
			["no sites", () => stubFetch({ totals: {} })],
			[
				"a refusal",
				() => {
					const fetchMock = vi.fn(async () =>
						Promise.reject(new Error("refused")),
					);
					vi.stubGlobal("fetch", fetchMock);
					return fetchMock;
				},
			],
		] as const) {
			make();
			const html = await render();
			expect(html, label).toContain("could not be read");
			expect(html, label).not.toContain('data-testid="site-card"');
			expect(html, label).not.toContain('data-testid="pageviews"');
			expect(html, label).not.toContain("No sites yet");
		}
	});

	it("says the server is busy, or took too long, in the words of the other pages", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		stubFetch({}, { status: 503 });
		expect(await render()).toContain(
			"The server is busy with other queries. Try again in a moment.",
		);
		stubFetch({}, { status: 504 });
		expect(await render()).toContain("This took too long to work out.");
	});

	it("says the list is not available when the address is not set, without calling anything", async () => {
		vi.stubEnv("METRICS_API_URL", "");
		const fetchMock = stubFetch(answer(TWO));
		const html = await render();
		expect(html).toContain("could not be read");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	// The page's two seconds are counted on a clock the test moves (#240, #294).
	// Node keeps the timer of `AbortSignal.timeout` inside itself, where a fake
	// clock cannot reach it, so it is rebuilt here on the faked `setTimeout`. A
	// limit made with `setTimeout` directly runs on the same clock. Nothing
	// reads the real time, so a slow machine can neither pass nor fail it.
	it("gives up on an API that does not answer, after two seconds", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const timeout = vi
			.spyOn(AbortSignal, "timeout")
			.mockImplementation((ms: number) => {
				const controller = new AbortController();
				setTimeout(
					() =>
						controller.abort(
							new DOMException("The operation timed out.", "TimeoutError"),
						),
					ms,
				);
				return controller.signal;
			});
		try {
			vi.stubEnv("METRICS_API_URL", API);
			let started!: (signal: AbortSignal) => void;
			const requested = new Promise<AbortSignal>((resolve) => {
				started = resolve;
			});
			// Hold delivery of the rejection to model a delayed render.
			let resume!: () => void;
			const delivery = new Promise<void>((resolve) => {
				resume = resolve;
			});
			vi.stubGlobal(
				"fetch",
				(request: Request) =>
					new Promise<Response>((_resolve, reject) => {
						request.signal.addEventListener("abort", () => {
							void delivery.then(() => reject(request.signal.reason));
						});
						started(request.signal);
					}),
			);
			let html: string | undefined;
			const rendered = render().then((markup) => {
				html = markup;
			});
			const signal = await requested;
			await vi.advanceTimersByTimeAsync(1_999);
			expect(signal.aborted).toBe(false);
			expect(html, "still waiting a millisecond before two seconds").toBe(
				undefined,
			);
			await vi.advanceTimersByTimeAsync(1);
			expect(signal.aborted, "given up at two seconds").toBe(true);
			// The request deadline has fired. Let the page finish rendering
			// without advancing the network clock any further.
			resume();
			await rendered;
			expect(html).toContain("could not be read");
		} finally {
			timeout.mockRestore();
			vi.useRealTimers();
		}
	});
});

it("explains the missing revenue on a Privacy site", async () => {
	vi.stubEnv("METRICS_API_URL", API);
	stubFetch(
		answer(TWO.map((site) => ({ ...site, analytics_mode: "privacy" }))),
	);
	const html = await render();
	expect(html).toContain("Privacy mode");
	expect(html).not.toContain("Not connected");
	expect(html).not.toContain("Net revenue");
});
