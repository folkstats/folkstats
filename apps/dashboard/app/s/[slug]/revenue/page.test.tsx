import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({
	usePathname: () => "/s/shop/revenue",
	useParams: () => ({}),
	useSearchParams: () => new URLSearchParams(),
	useRouter: () => ({ refresh: () => {} }),
	notFound: () => {
		throw Object.assign(new Error("NEXT_HTTP_ERROR_FALLBACK;404"), {
			digest: "NEXT_HTTP_ERROR_FALLBACK;404",
		});
	},
}));

import { loadRevenue } from "@/lib/revenue";
import { parseRevenueView } from "@/lib/revenue-view";
import RevenuePage from "./page";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

const SITE = {
	id: "8a6e0804-2bd0-4672-b79d-d97027f8ab3c",
	slug: "shop",
	name: "The shop",
	hostnames: ["h.example"],
	site_key: "k",
	time_zone: "UTC",
	base_currency: "USD",
	settings: { analytics_mode: "extended" },
	archived_at: null,
	created_at: "2026-12-06T00:00:00Z",
	updated_at: "2026-12-06T00:00:00Z",
};

const AS_OF = "2026-12-07T12:00:00.000Z";
const FRESH = {
	state: "fresh",
	as_of: AS_OF,
	stale_after_minutes: 60,
	last_event_at: "2026-12-07T11:58:00.000Z",
	last_test_event_at: null,
	kinds: {
		browser: { state: "fresh", last_event_at: "2026-12-07T11:58:00.000Z" },
	},
};
const RANGE = {
	from: "2026-11-10T00:00:00.000Z",
	to: "2026-11-24T00:00:00.000Z",
	from_date: "2026-11-10",
	to_date: "2026-11-23",
	time_zone: "UTC",
};

const money = (currency: string, net: number) => ({
	currency,
	minor_unit_digits: 2,
	gross_revenue: net,
	refunds: 0,
	refunds_reversed: 0,
	disputes: 0,
	disputes_won: 0,
	net_revenue: net,
	revenue_per_visitor: null,
});

const HOSTILE = "<script>alert(1)</script>";

const totals = (livemode = true) => ({
	site_id: SITE.id,
	range: RANGE,
	livemode,
	touch: "first",
	base_currency: "USD",
	payment_warnings: [],
	visitors: 1200,
	purchases: 30,
	new_customers: 12,
	conversion_rate: 0.01,
	currencies: [
		{ ...money("USD", 123450), revenue_per_visitor: 102.875 },
		{ ...money("EUR", 9900), revenue_per_visitor: 8.25 },
	],
	freshness: FRESH,
});
const series = () => ({
	site_id: SITE.id,
	range: RANGE,
	interval: "day",
	livemode: true,
	touch: "first",
	base_currency: "USD",
	payment_warnings: [],
	points: [
		{
			start: "2026-11-10T00:00:00.000Z",
			end: "2026-11-11T00:00:00.000Z",
			label: "2026-11-10",
			visitors: 100,
			purchases: 3,
			new_customers: 1,
			conversion_rate: 0.01,
			currencies: [
				{ ...money("USD", 14700), revenue_per_visitor: 147 },
				{ ...money("EUR", 9900), revenue_per_visitor: 99 },
			],
		},
	],
	freshness: FRESH,
});
const unexplained = (purchases: number) =>
	["before_install", "no_web_session", "unattributed"].map((state) => ({
		state,
		purchases,
		new_customers: 0,
		currencies: [money("USD", purchases * 1900)],
	}));
const breakdown = (rows: unknown[] = [], hasMore = false, zero = 2) => ({
	site_id: SITE.id,
	range: RANGE,
	livemode: true,
	touch: "first",
	base_currency: "USD",
	payment_warnings: [],
	dimension: "channel",
	rows,
	unexplained: unexplained(zero),
	limit: 10,
	offset: 0,
	has_more: hasMore,
	freshness: FRESH,
});
const row = (value: string | null, net: number, eur = 0) => ({
	value,
	purchases: 4,
	new_customers: 2,
	currencies: [money("USD", net), money("EUR", eur)],
});
const states = (rows: number) => ({
	held: [],
	site_id: SITE.id,
	livemode: true,
	states: [
		{ state: "attributed", rows },
		{ state: "before_install", rows: 0 },
		{ state: "no_web_session", rows: 0 },
		{ state: "unattributed", rows: 0 },
	],
});

const VISITOR = "0123456789abcdef0123456789abcdef";
const moneyRow = (over: Record<string, unknown> = {}) => ({
	id: "4a3f0d6e-5f43-4a4b-9a0a-6b1f1d0c2e11",
	occurred_at: "2026-11-20T10:30:00.000Z",
	type: "payment",
	amount_minor: 4900,
	minor_unit_digits: 2,
	currency: "USD",
	attribution_state: "attributed",
	attribution_basis: "session",
	credited_to: { channel: "search", source: "google" },
	actor: { type: "visitor", id: VISITOR },
	settled_in_base_currency: false,
	amount_with_tax_minor: null,
	payment_issues: [],
	amount_estimated: false,
	...over,
});
const rows = (list: unknown[] = [moneyRow()], next: string | null = null) => ({
	site_id: SITE.id,
	range: RANGE,
	as_of: AS_OF,
	livemode: true,
	touch: "first",
	rows: list,
	limit: 25,
	next_cursor: next,
	freshness: FRESH,
});

const purchaseTime = {
	range: RANGE,
	buyers: 3,
	eligible: 2,
	without_session: 1,
	unlinked_payments: 4,
	median_seconds: 3600,
	buckets: { under_hour: 1, hour_to_day: 1, day_to_week: 0, week_or_more: 0 },
};

type Answers = {
	purchaseTime?: () => Response;
	rows?: () => Response;
	totals?: () => Response;
	timeseries?: () => Response;
	breakdown?: () => Response;
	states?: () => Response;
};

/** A fake API that records what it was sent and answers the revenue routes. */
function stubApi(answers: Answers = {}) {
	vi.stubEnv("METRICS_API_URL", "http://api.test");
	const sent: { path: string; method: string; body: unknown }[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (request: Request) => {
			const url = new URL(request.url);
			const body =
				request.method === "POST" ? await request.clone().json() : undefined;
			sent.push({
				path: `${url.pathname}${url.search}`,
				method: request.method,
				body,
			});
			if (url.pathname === "/v1/sites") return Response.json({ sites: [SITE] });
			if (url.pathname.endsWith("/query/purchase-time"))
				return (answers.purchaseTime ?? (() => Response.json(purchaseTime)))();
			if (url.pathname.endsWith("/query/revenue/totals"))
				return (answers.totals ?? (() => Response.json(totals())))();
			if (url.pathname.endsWith("/query/revenue/timeseries"))
				return (answers.timeseries ?? (() => Response.json(series())))();
			if (url.pathname.endsWith("/query/revenue/breakdown"))
				return (
					answers.breakdown ??
					(() =>
						Response.json(
							breakdown([row("search", 50000, 9900), row(null, 1900)]),
						))
				)();
			if (url.pathname.endsWith("/query/revenue/rows"))
				return (answers.rows ?? (() => Response.json(rows())))();
			if (url.pathname.endsWith("/revenue/states"))
				return (answers.states ?? (() => Response.json(states(5))))();
			return new Response("no", { status: 404 });
		}),
	);
	return sent;
}

const render = async (search: Record<string, string | string[]> = {}) =>
	renderToStaticMarkup(
		await RevenuePage({
			params: Promise.resolve({ slug: "shop" }),
			searchParams: Promise.resolve(search),
		}),
	);

const text = (html: string) =>
	html
		.replace(/<[^>]+>/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&#x27;/g, "'")
		.replace(/\s+/g, " ")
		.trim();

const conflict = () =>
	Response.json(
		{
			error: {
				code: "conflict",
				message: "too large",
				request_id: "r",
			},
		},
		{ status: 409 },
	);

describe("refund status", () => {
	const held = [
		{
			reason: "no_payment",
			rows: 2,
			oldest_received_at: "2026-12-07T10:00:00Z",
		},
		{
			reason: "no_figures",
			rows: 1,
			oldest_received_at: "2026-12-04T11:00:00Z",
		},
	];

	it("loads counts by reason for the selected mode separately from booked money", async () => {
		const sent = stubApi({
			states: () => Response.json({ ...states(0), livemode: false, held }),
		});
		const view = parseRevenueView(
			new URLSearchParams("mode=test&range=today&filter=channel:eq:search"),
		);
		const result = await loadRevenue(SITE.id, view);
		expect(
			sent.filter(
				(call) =>
					call.method === "GET" && call.path.endsWith("states?mode=test"),
			),
		).toHaveLength(1);
		expect(result.hasMoney).toBe(false);
		expect(result.held).toEqual(held);
	});

	it("shows the sitewide count and oldest receipt even when only held rows exist", async () => {
		stubApi({
			states: () => Response.json({ ...states(0), livemode: false, held }),
		});
		const html = await render({ mode: "test", filter: "channel:eq:search" });
		expect(text(html)).toContain("3 on hold");
		expect(text(html)).toContain("positive total with tax");
		expect(text(html)).toContain("Oldest received 3 days ago");
		expect(html).toContain('aria-label="About refunds and disputes on hold"');
		expect(html.indexOf('data-testid="test-money"')).toBeLessThan(
			html.indexOf('data-testid="held-money"'),
		);
		expect(text(html)).not.toContain("No money yet");
		expect(html).not.toContain('data-testid="total-net-revenue"');
	});

	it("keeps the count with booked money and makes an unreadable oldest time clear", async () => {
		stubApi({
			states: () =>
				Response.json({
					...states(1),
					held: [held[0], { ...held[1], oldest_received_at: "invalid" }],
				}),
		});
		const html = await render();
		expect(text(html)).toContain("3 on hold");
		expect(text(html)).toContain("Oldest receipt time unknown");
		expect(html).toContain('data-testid="total-net-revenue"');
	});

	it("does not claim the site has no money when a states reply omits hold information", async () => {
		stubApi({ states: () => Response.json({ ...states(0), held: undefined }) });
		const unknown = await render();
		expect(text(unknown)).toContain(
			"Could not check for refunds or disputes on hold.",
		);
		expect(text(unknown)).not.toContain("No money yet");
	});

	it("keeps the UTC receipt when no report can supply the server time", async () => {
		const unavailable = () => new Response("no", { status: 503 });
		stubApi({
			states: () => Response.json({ ...states(0), held }),
			totals: unavailable,
			breakdown: unavailable,
			timeseries: unavailable,
			rows: unavailable,
		});
		const html = await render();
		expect(text(html)).toContain("Oldest received 2026-12-04 11:00 UTC");
		expect(html).not.toContain("data-freshness");
	});

	it("distinguishes a failed states read from a confirmed empty list", async () => {
		stubApi({ states: () => new Response("no", { status: 503 }) });
		const failure = await render();
		expect(text(failure)).toContain(
			"Could not check for refunds or disputes on hold.",
		);
		expect(failure).toContain('data-testid="total-net-revenue"');
		stubApi();
		const quiet = await render();
		expect(text(quiet)).not.toContain("on hold");
		expect(text(quiet)).not.toContain("Estimated");
	});

	it("labels only flagged amounts and keeps each row's direction, currency and digits", async () => {
		stubApi({
			rows: () =>
				Response.json(
					rows([
						moneyRow({
							type: "refund",
							amount_minor: 833,
							amount_estimated: true,
							amount_with_tax_minor: 1000,
						}),
						moneyRow({
							id: "second",
							type: "refund",
							currency: "JPY",
							minor_unit_digits: 0,
							amount_minor: 900,
							amount_with_tax_minor: 1000,
						}),
						moneyRow({
							id: "third",
							type: "refund_reversed",
							currency: "KWD",
							minor_unit_digits: 3,
							amount_minor: 833,
							amount_estimated: true,
							amount_with_tax_minor: 1000,
						}),
					]),
				),
		});
		const page = text(await render());
		expect(page).toContain("-USD 8.33 Estimated");
		expect(page).toContain("-JPY 900");
		expect(page).not.toContain("-JPY 900 Estimated");
		expect(page).toContain("KWD 0.833 Estimated");
		expect(page.match(/Estimated/g)).toHaveLength(2);
	});
});

describe("the Revenue page", () => {
	it("keeps the domain, dates and money context visible with secondary controls collapsed", async () => {
		stubApi();
		const html = await render();
		expect(html).toContain("h.example");
		expect(html).toContain('aria-label="Date range"');
		expect(html).toContain('aria-label="About reporting dates"');
		expect(html).toMatch(/<button[^>]*aria-expanded="false"[^>]*>.*?Advanced/);
		expect(html).not.toContain("advanced-count");
		expect(html).not.toContain("data-freshness");
		expect(text(html)).toContain("Live money · First touch");
		stubApi();
		const filtered = await render({
			mode: "test",
			touch: "last",
			by: "source",
			filter: "channel:eq:search",
		});
		expect(filtered).toMatch(/data-testid="advanced-count"[^>]*>3</);
		expect(text(filtered)).toContain("Test money · Last touch");
	});
	it("keeps the money context without a stale tracker warning", async () => {
		stubApi({
			totals: () =>
				Response.json({
					...totals(),
					freshness: {
						...FRESH,
						state: "stale",
						last_event_at: "2026-12-06T12:00:00Z",
					},
				}),
		});
		const html = await render();
		expect(html).not.toContain("data-freshness");
		expect(text(html)).not.toMatch(/Stale|Last event|tracker may have stopped/);
	});
	it("asks the three revenue routes, the states and the list once each, with the view in the address, and nothing else", async () => {
		const sent = stubApi();
		await render({
			from: "2026-11-10",
			to: "2026-11-23",
			touch: "last",
			mode: "test",
			by: "campaign",
			revenue_offset: "10",
			after: "abc.def",
			filter: ["channel:eq:search"],
		});
		const asked = sent.filter(
			(call) => call.path !== "/v1/sites?q=shop&limit=100",
		);
		const common = {
			range: { from: "2026-11-10", to: "2026-11-23" },

			filters: [{ dimension: "channel", operator: "eq", value: "search" }],
			touch: "last",
			mode: "test",
		};
		const base = `/v1/sites/${SITE.id}`;
		expect(asked).toHaveLength(5);
		expect(asked).toEqual(
			expect.arrayContaining([
				{
					path: `${base}/revenue/states?mode=test`,
					method: "GET",
					body: undefined,
				},
				{ path: `${base}/query/revenue/totals`, method: "POST", body: common },
				{
					path: `${base}/query/revenue/timeseries`,
					method: "POST",
					body: common,
				},
				{
					path: `${base}/query/revenue/breakdown`,
					method: "POST",
					body: { ...common, dimension: "utm_campaign", limit: 10, offset: 10 },
				},
				{
					path: `${base}/query/revenue/rows`,
					method: "POST",
					body: { ...common, limit: 25, cursor: "abc.def" },
				},
			]),
		);
	});

	it("shows a refund reversal as money returned (#338)", async () => {
		stubApi({
			rows: () =>
				Response.json(
					rows([moneyRow({ type: "refund_reversed", amount_minor: 900 })]),
				),
		});
		const html = await render({ from: "2026-11-10", to: "2026-11-23" });
		expect(text(html)).toContain("Refund reversed");
		expect(text(html)).toContain("USD 9.00");
		expect(text(html)).not.toContain("-USD 9.00");
	});
	it("shows a partial dispute credit without claiming a win", async () => {
		stubApi({
			rows: () =>
				Response.json(
					rows([
						moneyRow({
							id: "00000000-0000-4000-8000-000000000001",
							type: "dispute_reversed",
							amount_minor: 300,
						}),
						moneyRow({
							id: "00000000-0000-4000-8000-000000000002",
							type: "dispute",
							amount_minor: 1200,
						}),
					]),
				),
		});
		const html = await render({ from: "2026-11-10", to: "2026-11-23" });
		expect(text(html)).toContain("Dispute reversed");
		expect(text(html)).toContain("USD 3.00");
		expect(text(html)).not.toContain("-USD 3.00");
		expect(text(html)).toContain("-USD 12.00");
	});
	it("lists recent money newest first, a refund below zero, a stranger's text as text and each payer's timeline as a link", async () => {
		stubApi({
			rows: () =>
				Response.json(
					rows([
						moneyRow({
							id: "00000000-0000-4000-8000-000000000001",
							type: "refund",
							amount_minor: 900,
							credited_to: { channel: "email", source: HOSTILE },
							actor: { type: "user", id: HOSTILE },
						}),
						moneyRow({ id: "00000000-0000-4000-8000-000000000002" }),
						moneyRow({
							id: "00000000-0000-4000-8000-000000000003",
							type: "dispute_reversed",
							amount_minor: 123456,
							currency: "HUF",
							attribution_state: "no_web_session",
							attribution_basis: null,
							credited_to: null,
							actor: null,
						}),
					]),
				),
		});
		const html = await render({ from: "2026-11-10", to: "2026-11-23" });
		expect(html).toContain('data-card="revenue-rows"');
		expect(html).not.toContain("<script>alert");
		const rowsHtml = [
			...html.matchAll(/<tr[^>]*data-slot="money-row"[^>]*>([\s\S]*?)<\/tr>/g),
		].map((m) => m[1] as string);
		expect(rowsHtml).toHaveLength(3);
		const [refund, payment, reversal] = rowsHtml as [string, string, string];
		const cell = (row: string, slot: string) =>
			text(
				row.match(
					new RegExp(`data-slot="${slot}"[^>]*>([\\s\\S]*?)</(?:td|span)>`),
				)?.[1] ?? "",
			);
		expect(cell(refund, "money-value")).toBe("-USD 9.00");
		expect(cell(refund, "money-type")).toBe("Refund");
		expect(text(refund)).toContain(`Email ${HOSTILE}`);
		expect(cell(payment, "money-value")).toBe("USD 49.00");
		expect(text(payment)).toContain("Search google");
		expect(text(payment)).toContain("Visitor 01234567");
		// A dispute reversal gives money back, in its ISO 4217 unit.
		expect(cell(reversal, "money-value")).toBe("HUF 1,234.56");
		expect(cell(reversal, "money-type")).toBe("Dispute reversed");
		expect(text(reversal)).toContain("No web session");
		expect(text(reversal)).toContain("No timeline");
		const hrefs = (row: string) =>
			[...row.matchAll(/href="([^"]+)"/g)].map((m) =>
				(m[1] as string).replaceAll("&amp;", "&"),
			);
		// The actor is a value of the query, encoded, with the range, and never
		// part of the path.
		const [userLink] = hrefs(refund);
		const user = new URL(userLink ?? "", "http://x.test");
		expect(user.pathname).toBe("/s/shop/timeline");
		expect(user.searchParams.get("type")).toBe("user");
		expect(user.searchParams.get("actor")).toBe(HOSTILE);
		expect(user.searchParams.get("from")).toBe("2026-11-10");
		expect(hrefs(payment)).toEqual([
			`/s/shop/timeline?type=visitor&actor=${VISITOR}&from=2026-11-10&to=2026-11-23`,
		]);
		// Money with no payer, or a shared visitor id's, links nowhere.
		expect(hrefs(reversal)).toEqual([]);
	});

	it("pages the list with the API's cursor in the address, and back to the first page", async () => {
		stubApi({ rows: () => Response.json(rows([moneyRow()], "next.cursor")) });
		const html = await render({ touch: "last", after: "this.cursor" });
		const links = [
			...html.matchAll(/href="([^"]+)"[^>]*>(Back to the first page|Next)</g),
		].map((m) => [m[2], (m[1] as string).replaceAll("&amp;", "&")]);
		expect(links).toEqual([
			["Back to the first page", "/s/shop/revenue?touch=last"],
			["Next", "/s/shop/revenue?touch=last&after=next.cursor"],
		]);
	});

	it("says so for a range with no money, a later page with none, and a list that cannot be read", async () => {
		stubApi({ rows: () => Response.json(rows([])) });
		expect(text(await render())).toContain("No money moved in this range.");
		stubApi({ rows: () => Response.json(rows([])) });
		const later = await render({ after: "this.cursor" });
		expect(text(later)).toContain("There is no more money in this list.");
		expect(later).toContain(">Back to the first page<");
		stubApi({ rows: () => new Response("busy", { status: 503 }) });
		const failed = await render();
		expect(failed).toMatch(
			/data-card="revenue-rows"[^>]*data-state="error"|data-state="error"[^>]*data-card="revenue-rows"/,
		);
		expect(failed).toContain('data-testid="total-net-revenue"');
	});

	it("says a cursor the API refuses belongs to an older view, and offers the first page", async () => {
		const refused = () =>
			Response.json(
				{
					error: {
						code: "validation_failed",
						message: "This cursor was not made for this list.",
						request_id: "r",
						fields: ["cursor"],
					},
				},
				{ status: 400 },
			);
		stubApi({ rows: refused });
		const html = await render({ touch: "last", after: "made.up" });
		const page = text(html);
		expect(page).toContain(
			"This page of the list could not be read. It may belong to an older view of the list.",
		);
		expect(page).not.toContain("This could not be read right now.");
		expect(html).toContain(
			'href="/s/shop/revenue?touch=last">Back to the first page<',
		);
		// A 400 on the first page is not a cursor's fault.
		stubApi({ rows: refused });
		expect(text(await render())).toContain("This could not be read right now.");
	});

	it("says amounts are as charged only when a row's totals count a settled amount instead", async () => {
		const settled = /as charged/;
		stubApi({
			rows: () =>
				Response.json(
					rows([
						moneyRow({ settled_in_base_currency: false }),
						moneyRow({
							id: "00000000-0000-4000-8000-000000000009",
							currency: "EUR",
							amount_minor: 10000,
							settled_in_base_currency: true,
						}),
					]),
				),
		});
		const html = text(await render());
		expect(html).toMatch(settled);
		expect(html).toContain("EUR 100.00");
		stubApi();
		expect(text(await render())).not.toMatch(settled);
	});

	it("says why a row has no timeline, and links a row in words true for a user and a visitor id", async () => {
		stubApi();
		const linked = text(await render());
		expect(linked).not.toContain("No timeline means");
		expect(linked).not.toContain("payer");
		expect(linked).toContain("opens that timeline");
		expect(linked).not.toContain("does not show money");
		stubApi({
			rows: () =>
				Response.json(
					rows([
						moneyRow({
							type: "renewal",
							attribution_basis: "customer",
							actor: null,
						}),
					]),
				),
		});
		const unlinked = text(await render());
		expect(unlinked).toContain("No timeline means");
		expect(unlinked).toContain("user id");
		expect(unlinked).not.toContain("does not show money");
		expect(unlinked).toContain("nor does the payment it refunds or disputes");
	});

	it("shows the totals per currency, never added across currencies, and the rates", async () => {
		stubApi();
		const html = await render();
		const page = text(html);
		expect(page).toContain("USD 1,234.50");
		expect(page).toContain("EUR 99.00");
		expect(page).not.toContain("1,333.50");
		expect(html).toMatch(/data-testid="total-purchases"[^>]*>30</);
		expect(html).toMatch(/data-testid="total-new-customers"[^>]*>12</);
		expect(html).toContain(
			"One person can have several visitor IDs, and people can share an ID.",
		);
		expect(html).toMatch(/data-testid="total-visitors"[^>]*>1,200</);
		expect(page).toContain("New customer conversion rate");
		expect(html).toContain('aria-label="About New customer conversion rate"');
		expect(page).toContain("New customers divided by visitors.");
		expect(html).toMatch(/data-testid="total-conversion"[^>]*>1.0%</);
		// Revenue per visitor in each currency, rounded to the currency's digits.
		expect(page).toContain("USD 1.03");
		expect(page).toContain("EUR 0.08");
		// The chart names the currency it leaves out.
		expect(html).toContain('data-testid="chart-currency-note"');
		expect(page).toContain("This chart shows USD only. Money in EUR is in");
	});

	it("shows a dash and no zero for a rate with no visitors", async () => {
		stubApi({
			totals: () =>
				Response.json({
					...totals(),
					visitors: 0,
					conversion_rate: null,
					currencies: [{ ...money("USD", 0), revenue_per_visitor: null }],
				}),
		});
		const html = await render();
		expect(text(html)).toContain("New customer conversion rate");
		expect(html).toMatch(/data-testid="total-conversion"[^>]*>–</);
		expect(html).toMatch(
			/data-testid="total-revenue-per-visitor"[\s\S]*?data-currency="USD"[^>]*>–</,
		);
	});

	it("shows the table of attributed money, a channel in words, no value as None and a stranger's text as text", async () => {
		stubApi({
			breakdown: () =>
				Response.json(
					breakdown([
						row("search", 50000, 9900),
						row(null, 1900),
						row(HOSTILE, 4900),
						row("not_a_channel", 100),
					]),
				),
		});
		const html = await render();
		expect(html).toContain(
			'aria-label="Revenue by channel of the first touch"',
		);
		const rows = html.split('data-slot="revenue-row"').slice(1);
		expect(rows).toHaveLength(4);
		expect(text(rows[0] as string)).toContain(
			"Search 4 2 USD 500.00 EUR 99.00",
		);
		expect(text(rows[1] as string)).toContain("None 4 2 USD 19.00");
		// An EUR of zero in a row is left out, the base currency never.
		expect(text(rows[1] as string)).not.toContain("EUR");
		// The hostile value is escaped text, never an element.
		expect(html).not.toContain("<script>");
		expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
		// A channel the tool has no word for is shown as the text it is.
		expect(text(rows[3] as string)).toContain("not_a_channel");
	});

	it("shows the three kinds of unexplained money with a sentence each, also at zero", async () => {
		stubApi({ breakdown: () => Response.json(breakdown([], false, 0)) });
		const html = await render();
		for (const state of ["before_install", "no_web_session", "unattributed"])
			expect(html).toContain(`data-state="${state}"`);
		const page = text(html);
		expect(page).toContain("Before install");
		expect(page).toContain("No web session");
		expect(page).toContain("Unattributed");
		expect(page).toContain(
			"The customer first paid before this site started sending events",
		);
		expect(
			html.match(/data-slot="unexplained-purchases"[^>]*>0</g),
		).toHaveLength(3);
		// No attributed money in the range is a sentence, not an empty table.
		expect(page).toContain("No money in this range was credited to a visit.");
	});

	it("marks test money above every number, and live money not at all", async () => {
		stubApi({ totals: () => Response.json(totals(false)) });
		const test = await render({ mode: "test" });
		expect(test).toContain('data-testid="test-money"');
		expect(text(test)).toContain(
			"Test money · First touch Every amount on this page comes from",
		);
		expect(test.indexOf('data-testid="test-money"')).toBeLessThan(
			test.indexOf('data-testid="total-net-revenue"'),
		);
		stubApi();
		const live = await render();
		expect(live).not.toContain('data-testid="test-money"');
		// The switch says which one is shown.
		expect(live).toMatch(/aria-current="true"[^>]*>Live money</);
		expect(test).toMatch(/aria-current="true"[^>]*>Test money</);
	});

	it("says a site with no money of the mode has none, and shows no number of money", async () => {
		stubApi({ states: () => Response.json(states(0)) });
		const html = await render();
		expect(html).toContain('data-card="revenue-none"');
		expect(text(html)).toContain(
			"No payment has been reported for this site yet.",
		);
		expect(html).not.toContain('data-testid="total-net-revenue"');
		expect(html).not.toContain('data-slot="unexplained-row"');
		stubApi({ states: () => Response.json(states(0)) });
		expect(text(await render({ mode: "test" }))).toContain(
			"No test money has been reported for this site.",
		);
	});

	it("does not call a site empty when its states cannot be read", async () => {
		stubApi({ states: () => new Response("no", { status: 500 }) });
		const html = await render();
		expect(html).not.toContain('data-card="revenue-none"');
		expect(html).toContain('data-testid="total-net-revenue"');
	});

	it("gives the 409 of a sum too large its own sentence in each card that asked", async () => {
		stubApi({ totals: conflict, timeseries: conflict, breakdown: conflict });
		const html = await render();
		const sentence =
			"A sum of money in this range is too large to show as an exact number. Choose a shorter range.";
		expect(html.split(sentence).length - 1).toBe(6 + 1 + 2);
		expect(text(html)).toContain("New customer conversion rate");
		expect(html).not.toContain('data-testid="total-conversion"');
		expect(html).not.toContain('data-testid="total-net-revenue"');
	});

	it("says which card failed and renders the rest", async () => {
		stubApi({
			timeseries: () => new Response("busy", { status: 503 }),
			breakdown: () => new Response("slow", { status: 504 }),
		});
		const html = await render();
		const page = text(html);
		expect(page).toContain(
			"The server is busy with other queries. Try again in a moment.",
		);
		expect(page).toContain("This took too long to work out.");
		expect(html).toContain('data-testid="total-net-revenue"');
	});

	it("pages the table with links that keep the view", async () => {
		stubApi({
			breakdown: () => Response.json(breakdown([row("search", 100)], true)),
		});
		const html = await render({
			by: "source",
			touch: "last",
			revenue_offset: "10",
		});
		const links = [
			...html.matchAll(/href="([^"]+)"[^>]*>(Previous|More)</g),
		].map((m) => [m[2], (m[1] as string).replaceAll("&amp;", "&")]);
		expect(links).toEqual([
			["Previous", "/s/shop/revenue?by=source&touch=last"],
			["More", "/s/shop/revenue?by=source&touch=last&revenue_offset=20"],
		]);
	});

	it("says under a filter on a label that the unexplained money can be left out, and says nothing without one", async () => {
		stubApi({ breakdown: () => Response.json(breakdown([], false, 0)) });
		const filtered = await render({ filter: "source:eq:Google" });
		expect(filtered).toContain('data-testid="unexplained-filter-note"');
		expect(text(filtered)).toContain(
			"This money has no channel, source, campaign or landing page, so a filter on any of them can leave it out.",
		);
		stubApi();
		expect(await render()).not.toContain("unexplained-filter-note");
		// A filter the routes cannot take asks nothing of them, so it says nothing either.
		stubApi();
		expect(await render({ filter: "page_path:eq:/pricing" })).not.toContain(
			"unexplained-filter-note",
		);
	});

	it("keeps the label tabs when the breakdown fails", async () => {
		stubApi({ breakdown: conflict });
		const html = await render({ by: "source" });
		const tabs = [
			...html.matchAll(
				/href="([^"]+)"[^>]*>(Channel|Source|Campaign|Landing page)</g,
			),
		].map((m) => m[2]);
		expect(tabs).toEqual(["Channel", "Source", "Campaign", "Landing page"]);
		expect(html).toMatch(/aria-current="true"[^>]*>Source</);
	});

	it("never prints a small rate or a small amount per visitor as zero", async () => {
		stubApi({
			totals: () =>
				Response.json({
					...totals(),
					visitors: 2252,
					new_customers: 1,
					conversion_rate: 1 / 2252,
					currencies: [{ ...money("GBP", 90), revenue_per_visitor: 0.04 }],
					base_currency: "GBP",
				}),
		});
		const html = await render();
		const conversion = html.slice(
			html.indexOf('data-testid="total-conversion"'),
		);
		expect(text(conversion.slice(0, conversion.indexOf("</div>")))).toContain(
			"less than 0.1%",
		);
		expect(text(html)).toContain("less than GBP 0.01");
	});

	it("puts the words of a bound on their own line, a loss too", async () => {
		stubApi({
			totals: () =>
				Response.json({
					...totals(),
					base_currency: "GBP",
					currencies: [{ ...money("GBP", -90), revenue_per_visitor: -0.04 }],
				}),
		});
		const html = await render();
		const cell = html.slice(
			html.indexOf('data-testid="total-revenue-per-visitor"'),
		);
		expect(cell).toMatch(
			/<span class="block[^"]*">a loss of less than<\/span> GBP 0.01/,
		);
	});

	it("prints an amount in a currency whose digits Intl gets wrong in its ISO 4217 unit", async () => {
		stubApi({
			totals: () =>
				Response.json({
					...totals(),
					base_currency: "HUF",
					currencies: [{ ...money("HUF", 100000), revenue_per_visitor: 83.3 }],
				}),
		});
		const page = text(await render());
		expect(page).toContain("HUF 1,000.00");
		expect(page).not.toContain("HUF 100,000");
	});

	it("uses the supplied digits for totals, rates, the chart and individual rows even when the code suggests two", async () => {
		const data = series();
		for (const point of data.points)
			for (const m of point.currencies) m.minor_unit_digits = 3;
		stubApi({
			totals: () =>
				Response.json({
					...totals(),
					currencies: [
						{
							...money("USD", 123450),
							minor_unit_digits: 3,
							revenue_per_visitor: 102.875,
						},
					],
				}),
			timeseries: () => Response.json(data),
			rows: () => Response.json(rows([moneyRow({ minor_unit_digits: 3 })])),
		});
		const page = text(await render());
		for (const amount of ["123.450", "0.103", "14.700", "4.900"])
			expect(page).toContain(`USD ${amount}`);
	});

	it("warns even when an affected row is off page, and identifies the reasons on visible rows", async () => {
		stubApi({
			totals: () =>
				Response.json({
					...totals(),
					payment_warnings: [{ issue: "currency_mismatch", rows: 3 }],
				}),
			rows: () =>
				Response.json(
					rows([
						moneyRow({
							type: "refund",
							payment_issues: ["payment_missing", "refunds_exceed_payment"],
						}),
					]),
				),
		});
		const html = await render();
		expect(html).toContain('data-testid="payment-warning"');
		expect(text(html)).toContain("Currency differs from payment (3)");
		expect(text(html)).toContain("Payment missing");
		expect(text(html)).toContain("Refunds exceed payment");
	});
	it("names a filter it cannot use", async () => {
		stubApi();
		const html = await render({ filter: "page_path:eq:/pricing" });
		expect(text(html)).toContain("Unavailable for Page");
	});
	it.each([
		"device:eq:mobile",
		"os:eq:Android",
		"country:eq:SE",
		"browser:eq:Chrome",
		"page_path:eq:/pricing",
		"event_name:eq:signup",
	])("never asks for broader money with %s (#529)", async (filter) => {
		const sent = stubApi();
		const html = await render({
			filter: ["channel:eq:search", filter],
			touch: "last",
			mode: "test",
			after: "stale",
			compare: "1",
		});
		expect(sent.some((req) => req.path.includes("/revenue/"))).toBe(false);
		expect(html).toContain("Remove unsupported filters");
		expect(html).toContain("compare=1");
		expect(html).not.toContain("after=stale");
	});
	it("does not fetch sitewide money for a non-person kind (#529)", async () => {
		const sent = stubApi();
		expect(text(await render({ kinds: "agent" }))).toContain("Traffic kind");
		expect(sent.some((req) => req.path.includes("/revenue/"))).toBe(false);
	});

	it("is a real 404 for a slug that no site has", async () => {
		stubApi();
		await expect(
			RevenuePage({
				params: Promise.resolve({ slug: "nope" }),
				searchParams: Promise.resolve({}),
			}),
		).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
	});
});

it("shows time to first purchase only for unfiltered live money, with missing coverage and distinct empty and error states", async () => {
	const sent = stubApi();
	const report = text(await render({ range: "7d" }));
	expect(report).toContain("Time to first purchase");
	expect(report).toContain("1 hr");
	expect(report).toContain("2 of 3 buyers");
	expect(report).toContain("1 without");
	expect(report).toContain("4 payments");
	expect(sent).toContainEqual({
		path: `/v1/sites/${SITE.id}/query/purchase-time`,
		method: "POST",
		body: { range: { preset: "7d" } },
	});
	const excluded: Record<string, string>[] = [
		{ mode: "test" },
		{ filter: "channel:eq:search" },
	];
	for (const search of excluded) {
		const calls = stubApi();
		expect(await render(search)).not.toContain("Time to first purchase");
		expect(calls.some(({ path }) => path.endsWith("/purchase-time"))).toBe(
			false,
		);
	}
	stubApi({
		purchaseTime: () =>
			Response.json({
				...purchaseTime,
				median_seconds: null,
				eligible: 0,
				without_session: 3,
			}),
	});
	expect(text(await render())).toContain("No earlier visit");
	stubApi({ purchaseTime: () => new Response("busy", { status: 503 }) });
	expect(await render()).toContain(
		'data-card="purchase-time" data-state="error"',
	);
});

it("keeps yesterday’s purchase times out of today’s Revenue during the five-second settlement window at midnight", async () => {
	stubApi({
		totals: () =>
			Response.json({
				...totals(),
				range: { ...RANGE, from_date: "2026-11-24", to_date: "2026-11-24" },
			}),
		purchaseTime: () =>
			Response.json({
				...purchaseTime,
				range: { ...RANGE, from_date: "2026-11-23", to_date: "2026-11-23" },
			}),
	});
	const html = await render({ range: "today" });
	expect(html.includes("Time to first purchase")).toBe(false);
});
