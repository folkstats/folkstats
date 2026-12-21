import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { buildOpenApiDocument } from "../openapi.js";
import type {
	RevenueBreakdownQuery,
	RevenueQuery,
	RevenueSeriesQuery,
} from "../store/event-store.js";
import { ISO_MINOR_UNITS_NOT_TWO } from "../stripe/money.js";
import {
	fakeKeyStore,
	fakeOwnerStore,
	fakeSiteStore,
	fakeStore,
	get,
	ownerSession,
	serveApp,
	testKey,
	testOptions,
} from "../test-helpers.js";

/**
 * The revenue routes (#65) against a store that records what it is asked. No
 * database. The figures are the integration test's (`revenue-query.itest.ts`,
 * against the hand-worked fixture). This file holds what the route decides
 * before and after the store: the defaults, the local dates, the rates from
 * the store's figures, the refusals, the scope of a key and the document.
 */

const NO_EVENTS = { browser: null, server: null, request: null };

async function boot(codes?: string[]) {
	const digitsMoney = codes?.map((currency) => ({
		currency,
		gross: 1,
		refunds: 0,
		refundsReversed: 0,
		disputes: 0,
		disputesWon: 0,
		net: 1,
	}));
	const store = fakeStore();
	const seen: {
		totals: RevenueQuery[];
		breakdown: RevenueBreakdownQuery[];
		series: RevenueSeriesQuery[];
	} = {
		totals: [],
		breakdown: [],
		series: [],
	};
	store.revenueSeries = async (query) => {
		seen.series.push(query);
		return {
			from: new Date("2026-10-31T04:00:00Z"),
			to: new Date("2026-11-01T05:00:00Z"),
			points: [
				{
					start: new Date("2026-10-31T04:00:00Z"),
					end: new Date("2026-11-01T04:00:00Z"),
					label: "2026-10-31",
					visitors: 4,
					figures: {
						purchases: 2,
						newCustomers: 1,
						money: digitsMoney ?? [
							{
								currency: "EUR",
								gross: 100,
								refunds: 0,
								disputes: 0,
								refundsReversed: 0,
								disputesWon: 0,
								net: 100,
							},
						],
					},
				},
				{
					start: new Date("2026-11-01T04:00:00Z"),
					end: new Date("2026-11-02T05:00:00Z"),
					label: "2026-11-01",
					visitors: 0,
					figures: {
						purchases: 0,
						newCustomers: 0,
						money: digitsMoney ?? [
							{
								currency: "EUR",
								gross: 0,
								refunds: 0,
								disputes: 0,
								refundsReversed: 0,
								disputesWon: 0,
								net: 0,
							},
						],
					},
				},
			],
			paymentWarnings: [{ issue: "currency_mismatch", rows: 2 }],
			lastEventAt: null,
			lastEventAtByKind: NO_EVENTS,
		};
	};
	store.revenueTotals = async (query) => {
		seen.totals.push(query);
		return {
			from: new Date("2026-10-01T04:00:00Z"),
			to: new Date("2026-11-01T04:00:00Z"),
			visitors: 8,
			figures: {
				purchases: 3,
				newCustomers: 2,
				money: digitsMoney ?? [
					{
						currency: "EUR",
						gross: 1000,
						refunds: 100,
						disputes: 50,
						refundsReversed: 0,
						disputesWon: 50,
						net: 900,
					},
					{
						currency: "USD",
						gross: 5,
						refunds: 0,
						disputes: 0,
						refundsReversed: 0,
						disputesWon: 0,
						net: 5,
					},
				],
			},
			paymentWarnings: [{ issue: "currency_mismatch", rows: 2 }],
			lastEventAt: null,
			lastEventAtByKind: NO_EVENTS,
		};
	};
	store.revenueBreakdown = async (query) => {
		seen.breakdown.push(query);
		const figures = { purchases: 0, newCustomers: 0, money: digitsMoney ?? [] };
		return {
			from: new Date("2026-10-01T04:00:00Z"),
			to: new Date("2026-11-01T04:00:00Z"),
			rows: [{ value: "search", visitors: 4, figures }],
			unexplained: [
				{ state: "before_install", figures },
				{ state: "no_web_session", figures },
				{ state: "unattributed", figures },
			],
			hasMore: true,
			paymentWarnings: [{ issue: "currency_mismatch", rows: 2 }],
			lastEventAt: null,
			lastEventAtByKind: NO_EVENTS,
		};
	};
	const sites = fakeSiteStore("extended");
	const site = await sites.create({
		slug: "s",
		name: "S",
		hostnames: ["s.test"],
		timeZone: "America/New_York",
		baseCurrency: "EUR",
		settings: {},
	});
	const other = await sites.create({
		slug: "o",
		name: "O",
		hostnames: ["o.test"],
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: {},
	});
	const owners = fakeOwnerStore();
	const keys = fakeKeyStore();
	const session = await ownerSession(owners);
	const served = await serveApp(
		createApp(
			testOptions({
				dashboardOrigin: "http://127.0.0.1:9",
				store,
				sites,
				owners,
				keys,
				now: () => new Date("2026-12-01T12:00:00Z"),
			}),
		),
	);
	const post = async (
		path: string,
		body: unknown,
		headers: Record<string, string> = session.headers,
	) => {
		const payload = JSON.stringify(body);
		const res = await get(served.port, path, {
			method: "POST",
			headers: {
				...headers,
				"content-type": "application/json",
				"content-length": String(Buffer.byteLength(payload)),
			},
			body: payload,
		});
		return { status: res.status, json: JSON.parse(res.body.toString()) };
	};
	return { site, other, keys, seen, post, close: served.close };
}

const OCTOBER = { range: { from: "2026-10-01", to: "2026-10-31" } };

describe("the revenue totals route", () => {
	it("asks for live money, the first touch and no filter by default, in the site's zone and currency", async () => {
		const t = await boot();
		try {
			const res = await t.post(
				`/v1/sites/${t.site.id}/query/revenue/totals`,
				OCTOBER,
			);
			expect(res.status).toBe(200);
			expect(t.seen.totals).toEqual([
				{
					siteId: t.site.id,
					timeZone: "America/New_York",
					range: { startDate: "2026-10-01", endDate: "2026-11-01" },
					livemode: true,
					touch: "first",
					filters: [],
					baseCurrency: "EUR",
				},
			]);
		} finally {
			await t.close();
		}
	});

	it("works out the rates from the store's figures, and never a figure of money", async () => {
		const t = await boot();
		try {
			const res = await t.post(`/v1/sites/${t.site.id}/query/revenue/totals`, {
				...OCTOBER,
				mode: "test",
				touch: "last",
				filters: [{ dimension: "source", operator: "in", values: ["a", "b"] }],
			});
			expect(res.status).toBe(200);
			expect(t.seen.totals[0]).toMatchObject({
				livemode: false,
				touch: "last",
				filters: [{ dimension: "source", operator: "in", values: ["a", "b"] }],
			});
			expect(res.json).toMatchObject({
				livemode: false,
				touch: "last",
				base_currency: "EUR",
				visitors: 8,
				purchases: 3,
				new_customers: 2,
				conversion_rate: 0.25,
				currencies: [
					{
						currency: "EUR",
						gross_revenue: 1000,
						refunds: 100,
						disputes: 50,
						refunds_reversed: 0,
						disputes_won: 50,
						net_revenue: 900,
						revenue_per_visitor: 112.5,
					},
					{ currency: "USD", net_revenue: 5, revenue_per_visitor: 0.625 },
				],
			});
		} finally {
			await t.close();
		}
	});

	it("refuses what is not a revenue report, naming fields only", async () => {
		const t = await boot();
		try {
			const path = `/v1/sites/${t.site.id}/query/revenue/totals`;
			for (const body of [
				{ ...OCTOBER, mode: "both" },
				{ ...OCTOBER, touch: "middle" },
				{
					...OCTOBER,
					filters: [{ dimension: "referrer_host", operator: "eq", value: "x" }],
				},
				{
					...OCTOBER,
					filters: [{ dimension: "channel", operator: "in", value: "x" }],
				},
				{ ...OCTOBER, metrics: ["visitors"] },
				{ range: { from: "2025-01-01", to: "2026-12-01" } },
			]) {
				const res = await t.post(path, body);
				expect(res.status, JSON.stringify(body)).toBe(400);
				expect(res.json.error.code).toBe("validation_failed");
				expect(JSON.stringify(res.json)).not.toContain("referrer_host");
			}
			expect(t.seen.totals).toEqual([]);
		} finally {
			await t.close();
		}
	});
});

describe("the revenue series route (#285)", () => {
	it("chooses the interval from the range as the Overview's series does, and passes the rest on", async () => {
		const t = await boot();
		try {
			const path = `/v1/sites/${t.site.id}/query/revenue/timeseries`;
			for (const [body, interval] of [
				[{ range: { from: "2026-10-31", to: "2026-11-01" } }, "hour"],
				[{ range: { from: "2026-10-30", to: "2026-11-01" } }, "day"],
				[{ ...OCTOBER, interval: "hour" }, "hour"],
				[
					{ range: { from: "2026-10-31", to: "2026-11-01" }, interval: "day" },
					"day",
				],
			] as const) {
				const res = await t.post(path, body);
				expect(res.status, JSON.stringify(body)).toBe(200);
				expect(res.json.interval).toBe(interval);
				expect(t.seen.series.at(-1)?.interval).toBe(interval);
			}
			expect(t.seen.series[0]).toMatchObject({
				timeZone: "America/New_York",
				range: { startDate: "2026-10-31", endDate: "2026-11-02" },
				livemode: true,
				touch: "first",
				filters: [],
				baseCurrency: "EUR",
			});
		} finally {
			await t.close();
		}
	});

	it("works out each bucket's rates from its own visitors, null with none", async () => {
		const t = await boot();
		try {
			const res = await t.post(
				`/v1/sites/${t.site.id}/query/revenue/timeseries`,
				{ range: { from: "2026-10-31", to: "2026-11-01" }, interval: "day" },
			);
			expect(res.json.points).toEqual([
				{
					start: "2026-10-31T04:00:00.000Z",
					end: "2026-11-01T04:00:00.000Z",
					label: "2026-10-31",
					visitors: 4,
					purchases: 2,
					new_customers: 1,
					conversion_rate: 0.25,
					currencies: [
						{
							currency: "EUR",
							minor_unit_digits: 2,
							gross_revenue: 100,
							refunds: 0,
							disputes: 0,
							refunds_reversed: 0,
							disputes_won: 0,
							net_revenue: 100,
							revenue_per_visitor: 25,
						},
					],
				},
				{
					start: "2026-11-01T04:00:00.000Z",
					end: "2026-11-02T05:00:00.000Z",
					label: "2026-11-01",
					visitors: 0,
					purchases: 0,
					new_customers: 0,
					conversion_rate: null,
					currencies: [
						{
							currency: "EUR",
							minor_unit_digits: 2,
							gross_revenue: 0,
							refunds: 0,
							disputes: 0,
							refunds_reversed: 0,
							disputes_won: 0,
							net_revenue: 0,
							revenue_per_visitor: null,
						},
					],
				},
			]);
		} finally {
			await t.close();
		}
	});

	it("refuses hours past 31 days, an interval it does not know and compare, naming fields only", async () => {
		const t = await boot();
		try {
			const path = `/v1/sites/${t.site.id}/query/revenue/timeseries`;
			for (const body of [
				{ range: { from: "2026-09-01", to: "2026-10-31" }, interval: "hour" },
				{ ...OCTOBER, interval: "week" },
				{ ...OCTOBER, compare: true },
				{ ...OCTOBER, dimension: "channel" },
			]) {
				const res = await t.post(path, body);
				expect(res.status, JSON.stringify(body)).toBe(400);
				expect(res.json.error.code).toBe("validation_failed");
			}
			expect(t.seen.series).toEqual([]);
		} finally {
			await t.close();
		}
	});
});

describe("the revenue breakdown route", () => {
	it("passes the dimension and the page on, and answers the three unexplained rows", async () => {
		const t = await boot();
		try {
			const res = await t.post(
				`/v1/sites/${t.site.id}/query/revenue/breakdown`,
				{ ...OCTOBER, dimension: "landing_page", limit: 10, offset: 20 },
			);
			expect(res.status).toBe(200);
			expect(t.seen.breakdown[0]).toMatchObject({
				dimension: "landing_page",
				limit: 10,
				offset: 20,
				livemode: true,
				touch: "first",
			});
			expect(res.json).toMatchObject({
				dimension: "landing_page",
				limit: 10,
				offset: 20,
				has_more: true,
				rows: [
					{
						value: "search",
						visitors: 4,
						conversion_rate: 0,
						purchases: 0,
						new_customers: 0,
					},
				],
			});
			expect(
				res.json.unexplained.map((row: { state: string }) => row.state),
			).toEqual(["before_install", "no_web_session", "unattributed"]);
		} finally {
			await t.close();
		}
	});

	it("refuses a dimension outside the snapshot and a page past the row limit", async () => {
		const t = await boot();
		try {
			const path = `/v1/sites/${t.site.id}/query/revenue/breakdown`;
			for (const body of [
				{ ...OCTOBER, dimension: "exit_page" },
				{ ...OCTOBER, dimension: "page_path" },
				{ ...OCTOBER, dimension: "channel", limit: 100, offset: 950 },
				{ ...OCTOBER, dimension: "channel", compare: true },
			]) {
				const res = await t.post(path, body);
				expect(res.status, JSON.stringify(body)).toBe(400);
				expect(res.json.error.code).toBe("validation_failed");
			}
			expect(t.seen.breakdown).toEqual([]);
		} finally {
			await t.close();
		}
	});

	it("names a refused compare and an unknown key in a filter by where they are, never by the key (#305)", async () => {
		const t = await boot();
		try {
			// Built at runtime, so no literal in the file looks like a key.
			const planted = ["rk", "live", "0123456789abcdef"].join("_");
			const filter = { dimension: "channel", operator: "eq", value: "x" };
			for (const [kind, extra] of [
				["totals", {}],
				["timeseries", {}],
				["breakdown", { dimension: "channel" }],
			] as const) {
				const path = `/v1/sites/${t.site.id}/query/revenue/${kind}`;
				for (const [body, fields] of [
					[{ ...OCTOBER, ...extra, compare: true }, ["(unknown)"]],
					[
						{ ...OCTOBER, ...extra, filters: [{ ...filter, [planted]: 1 }] },
						["filters[].(unknown)"],
					],
					[
						{ range: { ...OCTOBER.range, [planted]: 1 }, ...extra },
						["range.(unknown)"],
					],
				] as const) {
					const res = await t.post(path, body);
					const label = `${kind} ${JSON.stringify(fields)}`;
					expect(res.status, label).toBe(400);
					expect(res.json.error.code, label).toBe("validation_failed");
					expect(res.json.error.fields, label).toEqual(fields);
					expect(JSON.stringify(res.json), label).not.toContain(planted);
					expect(JSON.stringify(res.json), label).not.toContain("compare");
				}
			}
			expect(t.seen.totals).toEqual([]);
			expect(t.seen.series).toEqual([]);
			expect(t.seen.breakdown).toEqual([]);
		} finally {
			await t.close();
		}
	});
});

describe("keys", () => {
	it("lets a `read` key read all three, and refuses a key without it or for another site", async () => {
		const t = await boot();
		try {
			const read = await testKey(t.keys, { scopes: ["read"] });
			const revenue = await testKey(t.keys, { scopes: ["revenue", "ingest"] });
			const elsewhere = await testKey(t.keys, {
				scopes: ["read"],
				siteId: t.other.id,
			});
			for (const [path, body] of [
				[`/v1/sites/${t.site.id}/query/revenue/totals`, OCTOBER],
				[
					`/v1/sites/${t.site.id}/query/revenue/breakdown`,
					{ ...OCTOBER, dimension: "channel" },
				],
				[`/v1/sites/${t.site.id}/query/revenue/timeseries`, OCTOBER],
			] as const) {
				expect((await t.post(path, body, read.headers)).status).toBe(200);
				expect((await t.post(path, body, revenue.headers)).status).toBe(403);
				expect((await t.post(path, body, elsewhere.headers)).status).toBe(404);
			}
		} finally {
			await t.close();
		}
	});
});

describe("the OpenAPI document", () => {
	it("holds the three routes with their schemas", () => {
		const doc = buildOpenApiDocument() as {
			paths: Record<string, Record<string, unknown>>;
			components: { schemas: Record<string, unknown> };
		};
		expect(
			doc.paths["/v1/sites/{id}/query/revenue/totals"]?.post,
		).toBeDefined();
		expect(
			doc.paths["/v1/sites/{id}/query/revenue/breakdown"]?.post,
		).toBeDefined();
		// A sum past what JSON carries exactly is a documented 409 on each.
		for (const path of [
			"/v1/sites/{id}/query/revenue/totals",
			"/v1/sites/{id}/query/revenue/breakdown",
			"/v1/sites/{id}/query/revenue/timeseries",
		]) {
			const post = doc.paths[path]?.post as { responses: object };
			expect(Object.keys(post.responses)).toContain("409");
		}
		const entry = {
			properties: {
				minor_unit_digits: { type: "integer", minimum: 0, maximum: 4 },
			},
			required: expect.arrayContaining(["minor_unit_digits"]),
		};
		expect(doc.components.schemas.RevenueMoney).toMatchObject(entry);
		expect(doc.components.schemas.RevenueMoney).toMatchObject({
			required: expect.arrayContaining(["revenue_per_visitor"]),
		});
		for (const key of ["rows", "unexplained"])
			expect(doc.components.schemas.RevenueBreakdown).toMatchObject({
				properties: {
					[key]: {
						items: {
							required: expect.arrayContaining(["visitors", "conversion_rate"]),
							properties: {
								currencies: {
									items: { $ref: "#/components/schemas/RevenueMoney" },
								},
							},
						},
					},
				},
			});
		for (const id of ["RevenueTotals", "RevenuePoint"])
			expect(doc.components.schemas[id]).toMatchObject({
				properties: {
					currencies: { items: { $ref: "#/components/schemas/RevenueMoney" } },
				},
			});
		for (const id of [
			"RevenueTotalsQuery",
			"RevenueTotals",
			"RevenueBreakdownQuery",
			"RevenueBreakdown",
			"RevenueMoney",
			"RevenueFilter",
			"RevenueSeriesQuery",
			"RevenueSeries",
			"RevenuePoint",
		]) {
			expect(doc.components.schemas[id], id).toBeDefined();
		}
	});
});

it("answers the stored unit in every currency entry, including unexplained money", async () => {
	const two = [
		"EUR",
		"HUF",
		"IDR",
		"COP",
		"ALL",
		"LBP",
		"YER",
		"MMK",
		"IRR",
		"LAK",
		"SOS",
		"SYP",
		"AFN",
		"KPW",
		"SLL",
		"ZZZ",
	];
	const expected = [
		...two.map((currency) => ({ currency, minor_unit_digits: 2 })),
		...Object.entries(ISO_MINOR_UNITS_NOT_TWO).map(([currency, digits]) => ({
			currency,
			minor_unit_digits: digits ?? 0,
		})),
	];
	const t = await boot(expected.map((entry) => entry.currency));
	try {
		const path = `/v1/sites/${t.site.id}/query/revenue`;
		const totals = await t.post(`${path}/totals`, OCTOBER);
		const series = await t.post(`${path}/timeseries`, {
			...OCTOBER,
			interval: "day",
		});
		const breakdown = await t.post(`${path}/breakdown`, {
			...OCTOBER,
			dimension: "channel",
		});
		for (const res of [totals, series, breakdown])
			expect(res.json.payment_warnings).toEqual([
				{ issue: "currency_mismatch", rows: 2 },
			]);
		expect(totals.json.currencies).toMatchObject(expected);
		expect(totals.json.currencies).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ currency: "JPY", minor_unit_digits: 0 }),
				expect.objectContaining({ currency: "IQD", minor_unit_digits: 3 }),
				expect.objectContaining({ currency: "KWD", minor_unit_digits: 3 }),
				expect.objectContaining({ currency: "CLF", minor_unit_digits: 4 }),
				expect.objectContaining({ currency: "XAU", minor_unit_digits: 0 }),
			]),
		);
		for (const row of [
			...series.json.points,
			...breakdown.json.rows,
			...breakdown.json.unexplained,
		])
			expect(row.currencies).toMatchObject(expected);
	} finally {
		await t.close();
	}
});
