import { resolve } from "node:path";
import { errorBodySchema } from "@folkstats/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { runMigrations } from "../db/migrate.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgOwnerStore } from "../store/pg-owner-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import type { Site } from "../store/site-store.js";
import {
	captureLogger,
	ownerSession,
	get as plainGet,
	serveApp,
	type TestSession,
	testOptions,
} from "../test-helpers.js";
import { eventsOf } from "../testing/query-fixture.js";
import { insertMoney, VISITS } from "../testing/revenue-fixture.js";
import { useScratchDatabase } from "../testing/scratch.js";

/**
 * The revenue query API (#65) on a real database, against the answers worked
 * out by hand in `testing/revenue-fixture.ts`. Every number below is in the
 * comment of that file with its arithmetic.
 */
const scratch = useScratchDatabase();
let session: TestSession | undefined;
const owners = () => new PgOwnerStore(scratch().pool);
const get: typeof plainGet = (port, path, options = {}) =>
	plainGet(port, path, {
		...options,
		headers: { ...session?.headers, ...options.headers },
	});
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

let r: Site;
let w: Site;
let port = 0;
let close: () => Promise<void> = async () => {};
const { logger } = captureLogger();

beforeAll(async () => {
	const pool = scratch().pool;
	await runMigrations({ pool, directory });
	session = await ownerSession(owners());
	await pool.query(
		`create table events_2026_10 partition of events for values from ('2026-10-01T00:00:00Z') to ('2026-11-01T00:00:00Z')`,
	);
	await pool.query(
		`create table events_2026_11 partition of events for values from ('2026-11-01T00:00:00Z') to ('2026-12-01T00:00:00Z')`,
	);
	const sites = new PgSiteStore(pool);
	const store = new PgEventStore(pool);
	r = await sites.create({
		slug: "r",
		name: "R",
		hostnames: ["r.test"],
		timeZone: "America/New_York",
		baseCurrency: "EUR",
		settings: { analytics_mode: "extended" as const },
	});
	w = await sites.create({
		slug: "w",
		name: "W",
		hostnames: ["w.test"],
		timeZone: "UTC",
		baseCurrency: "EUR",
		settings: { analytics_mode: "extended" as const },
	});
	await store.insertBatch(VISITS.flatMap((visit) => eventsOf(r, visit)));
	await insertMoney(pool, { R: r.id, W: w.id });
	const app = createApp(
		testOptions({
			owners: owners(),
			dashboardOrigin: "http://127.0.0.1:9",
			store,
			sites,
			logger,
			now: () => new Date("2026-12-01T12:00:00Z"),
		}),
	);
	const served = await serveApp(app, logger);
	port = served.port;
	close = served.close;
});
afterAll(async () => {
	await close();
});

interface Reply {
	status: number;
	text: string;
	// biome-ignore lint/suspicious/noExplicitAny: a test reads whatever came back
	json: any;
}

async function post(path: string, body: unknown): Promise<Reply> {
	const payload = JSON.stringify(body);
	const res = await get(port, path, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"content-length": String(Buffer.byteLength(payload)),
		},
		body: payload,
	});
	const text = res.body.toString();
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		json = undefined;
	}
	return { status: res.status, text, json };
}

function ok(res: Reply) {
	expect(res.status, res.text).toBe(200);
	return res.json;
}

function refused(res: Reply, code = "validation_failed", status = 400) {
	expect(res.status, res.text).toBe(status);
	expect(errorBodySchema.safeParse(res.json).success).toBe(true);
	expect(res.json.error.code).toBe(code);
	return res.json.error;
}

const totals = (site: Site, body: unknown) =>
	post(`/v1/sites/${site.id}/query/revenue/totals`, body);
const breakdown = (site: Site, body: unknown) =>
	post(`/v1/sites/${site.id}/query/revenue/breakdown`, body);

const series = (site: Site, body: unknown) =>
	post(`/v1/sites/${site.id}/query/revenue/timeseries`, body);
const OCTOBER = { range: { from: "2026-10-01", to: "2026-10-31" } };
const SEPTEMBER = { range: { from: "2026-09-01", to: "2026-09-30" } };

/** Money in one currency, as a breakdown row holds it. */
const money = (
	currency: string,
	gross: number,
	refunds = 0,
	disputes = 0,
	won = 0,
) => ({
	currency,
	minor_unit_digits: 2,
	gross_revenue: gross,
	refunds,
	disputes,
	refunds_reversed: 0,
	disputes_won: won,
	net_revenue: gross - refunds - disputes + won,
});
const NO_EUR = money("EUR", 0);

describe("totals, worked by hand", () => {
	it("answers every figure of live October, first touch, to the minor unit", async () => {
		const body = ok(await totals(r, OCTOBER));
		expect(body).toMatchObject({
			site_id: r.id,
			livemode: true,
			touch: "first",
			base_currency: "EUR",
			range: {
				from: "2026-10-01T04:00:00.000Z",
				to: "2026-11-01T04:00:00.000Z",
				from_date: "2026-10-01",
				to_date: "2026-10-31",
				time_zone: "America/New_York",
			},
			visitors: 10,
			purchases: 10,
			new_customers: 7,
			conversion_rate: 0.7,
		});
		expect(body.currencies).toEqual([
			{ ...money("EUR", 31100, 4000, 4600, 4600), revenue_per_visitor: 2710 },
			{ ...money("USD", 7500, 0, 3000, 0), revenue_per_visitor: 450 },
		]);
		expect(body.freshness.state).toBeDefined();
	});

	it("counts a second partial refund once, as its own row", async () => {
		const [eur] = ok(await totals(r, OCTOBER)).currencies;
		// R1 2500 + R2 1500. A running refunded total would add 2500 + 4000.
		expect(eur.refunds).toBe(4000);
	});

	it("leaves net revenue as if a dispute that was won had not happened", async () => {
		const [eur] = ok(await totals(r, OCTOBER)).currencies;
		expect(eur.disputes).toBe(4600);
		expect(eur.disputes_won).toBe(4600);
		expect(eur.net_revenue).toBe(eur.gross_revenue - eur.refunds);
	});

	it("never converts, and uses a settled amount only in the base currency", async () => {
		const codes = ok(await totals(r, OCTOBER)).currencies.map(
			(entry: { currency: string }) => entry.currency,
		);
		// P3, D1 and D1r are USD settled in EUR and count in EUR. P7 is USD
		// settled in GBP and counts in USD. Nothing is in GBP.
		expect(codes).toEqual(["EUR", "USD"]);
	});

	it("shows test money only with the switch, and keeps its customers apart", async () => {
		const body = ok(await totals(r, { ...OCTOBER, mode: "test" }));
		expect(body).toMatchObject({
			livemode: false,
			visitors: 10,
			purchases: 1,
			new_customers: 1,
			conversion_rate: 0.1,
		});
		expect(body.currencies).toEqual([
			{ ...money("EUR", 7000, 1000), revenue_per_visitor: 600 },
		]);
	});

	it("counts a customer who paid in two periods as new in the first only", async () => {
		const body = ok(await totals(r, SEPTEMBER));
		expect(body).toMatchObject({
			visitors: 1,
			purchases: 2,
			new_customers: 2,
			conversion_rate: 2,
		});
		expect(body.currencies).toEqual([
			{ ...money("EUR", 800), revenue_per_visitor: 800 },
			{ ...money("USD", 4000), revenue_per_visitor: 4000 },
		]);
	});

	it("filters money by the touch and visitors by their sessions", async () => {
		const filters = [{ dimension: "channel", operator: "eq", value: "search" }];
		const body = ok(await totals(r, { ...OCTOBER, filters }));
		expect(body).toMatchObject({
			visitors: 4,
			purchases: 2,
			new_customers: 1,
			conversion_rate: 0.25,
		});
		expect(body.currencies).toEqual([
			{ ...money("EUR", 20000, 4000), revenue_per_visitor: 4000 },
		]);
	});

	it("has the Overview's visitors for the same range, filters and zone", async () => {
		for (const filters of [
			[],
			[{ dimension: "channel", operator: "eq", value: "search" }],
			[{ dimension: "source", operator: "neq", value: "Google" }],
		]) {
			const money = ok(await totals(r, { ...OCTOBER, filters }));
			const overview = ok(
				await post(`/v1/sites/${r.id}/query/totals`, {
					...OCTOBER,
					filters,
					metrics: ["visitors", "pageviews", "sessions"],
				}),
			);
			expect(money.visitors).toBe(overview.metrics.visitors);
		}
	});

	it("never reads another site's money", async () => {
		const body = ok(await totals(w, OCTOBER));
		// W1 only. W0 in September makes it no new customer.
		expect(body).toMatchObject({
			visitors: 0,
			purchases: 1,
			new_customers: 0,
			conversion_rate: null,
		});
		expect(body.currencies).toEqual([
			{ ...money("EUR", 50000), revenue_per_visitor: null },
		]);
	});

	it("answers the base currency with zeros for a range with no money", async () => {
		const body = ok(
			await totals(r, { range: { from: "2026-08-01", to: "2026-08-31" } }),
		);
		expect(body).toMatchObject({
			visitors: 0,
			purchases: 0,
			new_customers: 0,
			conversion_rate: null,
		});
		expect(body.currencies).toEqual([{ ...NO_EUR, revenue_per_visitor: null }]);
	});
});

const perVisitor = (entry: ReturnType<typeof money>, rate: number | null) => ({
	...entry,
	revenue_per_visitor: rate,
});
const UNEXPLAINED = [
	{
		state: "before_install",
		visitors: null,
		conversion_rate: null,
		purchases: 1,
		new_customers: 0,
		currencies: [
			perVisitor(NO_EUR, null),
			perVisitor(money("USD", 4000), null),
		],
	},
	{
		state: "no_web_session",
		visitors: null,
		conversion_rate: null,
		purchases: 2,
		new_customers: 1,
		currencies: [perVisitor(money("EUR", 3000), null)],
	},
	{
		state: "unattributed",
		visitors: null,
		conversion_rate: null,
		purchases: 2,
		new_customers: 2,
		currencies: [
			perVisitor(money("EUR", 1500), null),
			perVisitor(money("USD", 500), null),
		],
	},
];

describe("visitors and rates on the money page (#286)", () => {
	it("uses the traffic breakdown of each value, even a null value, with the same filters, local dates and either touch", async () => {
		for (const dimension of [
			"channel",
			"source",
			"utm_campaign",
			"landing_page",
		]) {
			for (const extra of [
				{},
				{ touch: "last" },
				{ mode: "test" },
				{
					filters: [{ dimension: "channel", operator: "neq", value: "direct" }],
				},
				{
					filters: [
						{
							dimension: "source",
							operator: "in",
							values: ["Google", "Reddit"],
						},
					],
				},
				{
					filters: [
						{ dimension: "landing_page", operator: "contains", value: "/" },
					],
				},
			]) {
				const traffic = ok(
					await post(`/v1/sites/${r.id}/query/breakdown`, {
						...OCTOBER,
						dimension,
						metrics: ["visitors"],
						filters: extra.filters,
					}),
				);
				const visitors = new Map<string | null, number>(
					traffic.rows.map(
						(row: { value: string | null; metrics: { visitors: number } }) => [
							row.value,
							row.metrics.visitors,
						],
					),
				);
				const page = ok(
					await breakdown(r, { ...OCTOBER, dimension, ...extra }),
				);
				expect(page.rows.length).toBeGreaterThan(0);
				for (const row of page.rows) {
					const count = visitors.get(row.value) ?? 0;
					expect(
						row.visitors,
						JSON.stringify({ dimension, extra, value: row.value }),
					).toBe(count);
					expect(row.conversion_rate).toBe(
						count === 0 ? null : row.new_customers / count,
					);
					for (const money of row.currencies)
						expect(money.revenue_per_visitor).toBe(
							count === 0 ? null : money.net_revenue / count,
						);
				}
				for (const row of page.unexplained) {
					expect(row.visitors).toBeNull();
					expect(row.conversion_rate).toBeNull();
					for (const money of row.currencies)
						expect(money.revenue_per_visitor).toBeNull();
				}
			}
		}
	});
	it("keeps a payment credited to an older visit even with no traffic in the period", async () => {
		// October 20 is a renewal attributed to search. All search visits were October 5–8.
		const body = ok(
			await breakdown(r, {
				range: { from: "2026-10-20", to: "2026-10-20" },
				dimension: "channel",
			}),
		);
		expect(body.rows).toMatchObject([
			{
				value: "search",
				visitors: 0,
				conversion_rate: null,
				currencies: [{ net_revenue: 10000, revenue_per_visitor: null }],
			},
		]);
	});
	it("finds a page's visitors beyond traffic's first 100 rows, counts distinct ids and allows rates above one", async () => {
		const pool = scratch().pool;
		const site = await new PgSiteStore(pool).create({
			slug: "many",
			name: "Many",
			hostnames: ["many.test"],
			timeZone: "America/New_York",
			baseCurrency: "EUR",
			settings: { analytics_mode: "extended" as const },
		});
		const first = VISITS[0];
		if (!first?.source) throw new Error("Missing visit fixture.");
		const source = first.source;
		// 105 names sort ahead of z. Two sessions share the one visitor to z.
		await new PgEventStore(pool).insertBatch(
			Array.from({ length: 107 }, (_, i) =>
				eventsOf(site, {
					...first,
					n: 1000 + i,
					visitor: Math.min(i + 1, 106),
					source: { ...source, source: i < 105 ? `a${i}` : "z" },
				}),
			).flat(),
		);
		await pool.query(
			`insert into revenue_events (
				site_id, provider, provider_object_id, type, occurred_at, received_at,
				amount_minor, currency, livemode, attribution_state, attribution_basis,
				attributed_at, first_channel, last_channel, first_source, last_source)
			select $1, 'billing', id, 'payment', '2026-10-21', '2026-10-21',
				amount, currency, true, 'attributed', 'user', '2026-10-21',
				'search', 'search', label, label
			from (values ('a','a0',300,'EUR'), ('b','z',123,'EUR'), ('c','z',456,'USD'))
				p(id, label, amount, currency)`,
			[site.id],
		);
		const traffic = ok(
			await post(`/v1/sites/${site.id}/query/breakdown`, {
				...OCTOBER,
				dimension: "source",
				metrics: ["visitors"],
				limit: 100,
				offset: 100,
			}),
		);
		expect(traffic.rows).toContainEqual({
			value: "z",
			metrics: { visitors: 1 },
		});
		const page = ok(
			await breakdown(site, {
				...OCTOBER,
				dimension: "source",
				limit: 1,
				offset: 1,
			}),
		);
		expect(page.rows).toMatchObject([
			{
				value: "z",
				visitors: 1,
				new_customers: 2,
				conversion_rate: 2,
				currencies: [
					{ currency: "EUR", revenue_per_visitor: 123 },
					{ currency: "USD", revenue_per_visitor: 456 },
				],
			},
		]);
	});
});

describe("breakdown, worked by hand", () => {
	it("splits live October by the first touch's channel, with the three unexplained rows", async () => {
		const body = ok(await breakdown(r, { ...OCTOBER, dimension: "channel" }));
		expect(body).toMatchObject({
			dimension: "channel",
			touch: "first",
			livemode: true,
			base_currency: "EUR",
			limit: 25,
			offset: 0,
			has_more: false,
		});
		expect(body.rows).toEqual([
			{
				value: "search",
				visitors: 4,
				conversion_rate: 0.25,
				purchases: 2,
				new_customers: 1,
				currencies: [perVisitor(money("EUR", 20000, 4000), 4000)],
			},
			{
				value: "social",
				visitors: 2,
				conversion_rate: 0.5,
				purchases: 1,
				new_customers: 1,
				currencies: [perVisitor(money("EUR", 4600, 0, 4600, 4600), 2300)],
			},
			{
				value: "paid",
				visitors: 0,
				conversion_rate: null,
				purchases: 1,
				new_customers: 1,
				currencies: [perVisitor(money("EUR", 2000), null)],
			},
			{
				value: "direct",
				visitors: 4,
				conversion_rate: 0.25,
				purchases: 1,
				new_customers: 1,
				currencies: [
					perVisitor(NO_EUR, 0),
					perVisitor(money("USD", 3000, 0, 3000), 0),
				],
			},
		]);
		expect(body.unexplained).toEqual(UNEXPLAINED);
	});

	it("adds up to the totals, row by row", async () => {
		const all = ok(await breakdown(r, { ...OCTOBER, dimension: "channel" }));
		const whole = ok(await totals(r, OCTOBER));
		const rows = [...all.rows, ...all.unexplained];
		const sum = (pick: (row: (typeof rows)[number]) => number) =>
			rows.reduce((acc, row) => acc + pick(row), 0);
		expect(sum((row) => row.purchases)).toBe(whole.purchases);
		expect(sum((row) => row.new_customers)).toBe(whole.new_customers);
		for (const entry of whole.currencies) {
			for (const field of [
				"gross_revenue",
				"refunds",
				"refunds_reversed",
				"disputes",
				"disputes_won",
				"net_revenue",
			]) {
				expect(
					sum(
						(row) =>
							row.currencies.find(
								(c: { currency: string }) => c.currency === entry.currency,
							)?.[field] ?? 0,
					),
					`${entry.currency} ${field}`,
				).toBe(entry[field]);
			}
		}
	});

	it("never computes a row as what is left of a total", async () => {
		// One row on a page. A remainder of the total less the page would put
		// the money of social, paid and direct into an unexplained row, and the
		// last attributed row computed as the total less the others would hold
		// the unexplained money.
		const body = ok(
			await breakdown(r, { ...OCTOBER, dimension: "channel", limit: 1 }),
		);
		expect(body.rows).toEqual([
			{
				value: "search",
				visitors: 4,
				conversion_rate: 0.25,
				purchases: 2,
				new_customers: 1,
				currencies: [perVisitor(money("EUR", 20000, 4000), 4000)],
			},
		]);
		expect(body.has_more).toBe(true);
		expect(body.unexplained).toEqual(UNEXPLAINED);
		const next = ok(
			await breakdown(r, {
				...OCTOBER,
				dimension: "channel",
				limit: 1,
				offset: 3,
			}),
		);
		expect(next.rows).toEqual([
			{
				value: "direct",
				visitors: 4,
				conversion_rate: 0.25,
				purchases: 1,
				new_customers: 1,
				currencies: [
					perVisitor(NO_EUR, 0),
					perVisitor(money("USD", 3000, 0, 3000), 0),
				],
			},
		]);
		expect(next.has_more).toBe(false);
		expect(next.unexplained).toEqual(UNEXPLAINED);
	});

	it("answers otherwise for the last touch, on rows built to differ", async () => {
		const body = ok(
			await breakdown(r, { ...OCTOBER, dimension: "channel", touch: "last" }),
		);
		expect(body.touch).toBe("last");
		expect(body.rows).toEqual([
			{
				value: "social",
				visitors: 2,
				conversion_rate: 1,
				purchases: 3,
				new_customers: 2,
				currencies: [perVisitor(money("EUR", 24600, 4000, 4600, 4600), 10300)],
			},
			{
				value: "paid",
				visitors: 0,
				conversion_rate: null,
				purchases: 1,
				new_customers: 1,
				currencies: [perVisitor(money("EUR", 2000), null)],
			},
			{
				value: "search",
				visitors: 4,
				conversion_rate: 0.25,
				purchases: 1,
				new_customers: 1,
				currencies: [
					perVisitor(NO_EUR, 0),
					perVisitor(money("USD", 3000, 0, 3000), 0),
				],
			},
		]);
		expect(body.unexplained).toEqual(UNEXPLAINED);
	});

	it("splits by source, with no source last", async () => {
		const body = ok(await breakdown(r, { ...OCTOBER, dimension: "source" }));
		expect(
			body.rows.map((row: { value: string | null; currencies: unknown[] }) => [
				row.value,
				row.currencies,
			]),
		).toEqual([
			["Google", [perVisitor(money("EUR", 20000, 4000), 4000)]],
			["Reddit", [perVisitor(money("EUR", 4600, 0, 4600, 4600), 2300)]],
			["Ads", [perVisitor(money("EUR", 2000), null)]],
			[
				null,
				[perVisitor(NO_EUR, 0), perVisitor(money("USD", 3000, 0, 3000), 0)],
			],
		]);
	});

	it("keeps the three unexplained rows, at zero, under a filter none of them meets", async () => {
		const body = ok(
			await breakdown(r, {
				...OCTOBER,
				dimension: "landing_page",
				filters: [{ dimension: "channel", operator: "eq", value: "search" }],
			}),
		);
		expect(body.rows).toEqual([
			{
				value: "/pricing",
				visitors: 0,
				conversion_rate: null,
				purchases: 2,
				new_customers: 1,
				currencies: [perVisitor(money("EUR", 20000, 4000), null)],
			},
		]);
		expect(body.unexplained).toEqual(
			["before_install", "no_web_session", "unattributed"].map((state) => ({
				state,
				visitors: null,
				conversion_rate: null,
				purchases: 0,
				new_customers: 0,
				currencies: [perVisitor(NO_EUR, null)],
			})),
		);
	});

	it("shows test money only with the switch", async () => {
		const body = ok(
			await breakdown(r, { ...OCTOBER, dimension: "channel", mode: "test" }),
		);
		expect(body.livemode).toBe(false);
		expect(body.rows).toEqual([
			{
				value: "search",
				visitors: 4,
				conversion_rate: 0.25,
				purchases: 1,
				new_customers: 1,
				currencies: [perVisitor(money("EUR", 7000, 1000), 1500)],
			},
		]);
	});

	it("never reads another site's money", async () => {
		const body = ok(await breakdown(w, { ...OCTOBER, dimension: "channel" }));
		expect(body.rows).toEqual([
			{
				value: "search",
				visitors: 0,
				conversion_rate: null,
				purchases: 1,
				new_customers: 0,
				currencies: [perVisitor(money("EUR", 50000), null)],
			},
		]);
	});
});

describe("refusals", () => {
	it("refuses a dimension that is not in the attribution snapshot", async () => {
		refused(await breakdown(r, { ...OCTOBER, dimension: "referrer_host" }));
		refused(
			await totals(r, {
				...OCTOBER,
				filters: [{ dimension: "exit_page", operator: "eq", value: "/" }],
			}),
		);
	});

	it("refuses a mode and a touch it does not know", async () => {
		refused(await totals(r, { ...OCTOBER, mode: "both" }));
		refused(await totals(r, { ...OCTOBER, touch: "middle" }));
	});

	it("answers 404 for a site that does not exist", async () => {
		refused(
			await post(
				"/v1/sites/00000000-0000-4000-8000-000000000000/query/revenue/totals",
				OCTOBER,
			),
			"not_found",
			404,
		);
	});
});

describe("a sum too large to be an exact number", () => {
	it("answers a fixed 409 on every route, never a 500, and names no value", async () => {
		const pool = scratch().pool;
		const big = await new PgSiteStore(pool).create({
			slug: "big",
			name: "Big",
			hostnames: ["big.test"],
			timeZone: "UTC",
			baseCurrency: "EUR",
			settings: { analytics_mode: "extended" as const },
		});
		// Rows of the largest amount the write schema takes. Two of them sum
		// past 2^53 - 1, the largest whole number JSON carries exactly. Oct 6
		// holds two, so one bucket of a series by day is past it too.
		for (const [object, at] of [
			["big_1", "2026-10-05T12:00:00Z"],
			["big_2", "2026-10-06T12:00:00Z"],
			["big_3", "2026-10-06T13:00:00Z"],
		]) {
			await pool.query(
				`insert into revenue_events (site_id, provider, provider_object_id,
					type, occurred_at, received_at, amount_minor, currency, livemode)
				 values ($1, 'billing', $2, 'payment', $3, $3, $4, 'EUR', true)`,
				[big.id, object, at, Number.MAX_SAFE_INTEGER],
			);
		}
		for (const res of [
			await totals(big, OCTOBER),
			await breakdown(big, { ...OCTOBER, dimension: "channel" }),
			await series(big, OCTOBER),
		]) {
			const error = refused(res, "conflict", 409);
			expect(error.message).toBe(
				"A sum of money in this range is too large to report as an exact number. Ask for a shorter range.",
			);
			expect(res.text).not.toContain(String(Number.MAX_SAFE_INTEGER));
		}
		// One of them alone is still a number, exact.
		const one = ok(
			await totals(big, { range: { from: "2026-10-01", to: "2026-10-05" } }),
		);
		expect(one.currencies[0].gross_revenue).toBe(Number.MAX_SAFE_INTEGER);
		const cut = ok(
			await series(big, { range: { from: "2026-10-01", to: "2026-10-05" } }),
		);
		expect(cut.points[4].currencies[0].gross_revenue).toBe(
			Number.MAX_SAFE_INTEGER,
		);
	});
});

describe("a link between a customer id and an account id", () => {
	it("counts from the row that makes it onward, and never joins money stored before it", async () => {
		const pool = scratch().pool;
		const site = await new PgSiteStore(pool).create({
			slug: "linked",
			name: "Linked",
			hostnames: ["linked.test"],
			timeZone: "UTC",
			baseCurrency: "EUR",
			settings: { analytics_mode: "extended" as const },
		});
		await pool.query(
			`insert into customers (site_id, provider, livemode, customer_ref, first_seen_at)
			 values ($1, 'billing', true, 'cus_1', '2026-10-02T12:00:00Z')`,
			[site.id],
		);
		// A with the customer id only, C with the account id only, then B with
		// both. B links them, but A and C were reported apart, and stay apart.
		for (const [object, at, customer, user] of [
			["A", "2026-10-02T12:00:00Z", "cus_1", null],
			["C", "2026-10-03T12:00:00Z", null, "u_1"],
			["B", "2026-10-04T12:00:00Z", "cus_1", "u_1"],
		]) {
			await pool.query(
				`insert into revenue_events (site_id, provider, provider_object_id,
					type, occurred_at, received_at, amount_minor, currency, livemode,
					customer_ref, user_id)
				 values ($1, 'billing', $2, 'payment', $3, $3, 100, 'EUR', true, $4, $5)`,
				[site.id, object, at, customer, user],
			);
		}
		const body = ok(await totals(site, OCTOBER));
		expect(body.purchases).toBe(3);
		expect(body.new_customers).toBe(2);
	});
});

/** One day of October as the fixture works it out, money as [gross, refunds, disputes, won]. */
interface Day {
	visitors?: number;
	purchases?: number;
	fresh?: number;
	eur?: [number, number, number, number];
	usd?: [number, number, number, number];
}

/** The days of October with something in them (`testing/revenue-fixture.ts`). */
const OCTOBER_DAYS: Record<string, Day> = {
	"2026-10-01": {},
	"2026-10-02": { purchases: 1, usd: [4000, 0, 0, 0] },
	"2026-10-03": { purchases: 1, fresh: 1, eur: [10000, 0, 0, 0] },
	"2026-10-04": { purchases: 1, fresh: 1, eur: [4600, 0, 0, 0] },
	"2026-10-05": { visitors: 1 },
	"2026-10-06": {
		visitors: 1,
		purchases: 1,
		fresh: 1,
		usd: [3000, 0, 0, 0],
	},
	"2026-10-07": { visitors: 1 },
	"2026-10-08": { visitors: 1 },
	"2026-10-09": {
		visitors: 1,
		purchases: 1,
		fresh: 1,
		eur: [2000, 0, 0, 0],
	},
	"2026-10-10": { visitors: 1, eur: [0, 2500, 0, 0] },
	"2026-10-11": { visitors: 1 },
	"2026-10-12": { visitors: 1, eur: [0, 1500, 0, 0] },
	"2026-10-13": { visitors: 1 },
	"2026-10-14": { visitors: 1, eur: [0, 0, 4600, 0] },
	"2026-10-15": { purchases: 1, fresh: 1, eur: [1500, 0, 0, 0] },
	"2026-10-16": { purchases: 1, fresh: 1, usd: [500, 0, 0, 0] },
	"2026-10-18": { usd: [0, 0, 3000, 0] },
	"2026-10-20": { purchases: 1, eur: [10000, 0, 0, 0] },
	"2026-10-21": { purchases: 1, eur: [1000, 0, 0, 0] },
	"2026-10-25": { eur: [0, 0, 0, 4600] },
	"2026-10-31": { purchases: 1, fresh: 1, eur: [2000, 0, 0, 0] },
};

/** The point of a day as the route answers it. */
function dayPoint(label: string, day: Day) {
	const visitors = day.visitors ?? 0;
	const cell = (currency: string, m = [0, 0, 0, 0]) => {
		const [gross = 0, refunds = 0, disputes = 0, won = 0] = m;
		const net = gross - refunds - disputes + won;
		return {
			...money(currency, gross, refunds, disputes, won),
			revenue_per_visitor: visitors === 0 ? null : net / visitors,
		};
	};
	return {
		label,
		visitors,
		purchases: day.purchases ?? 0,
		new_customers: day.fresh ?? 0,
		conversion_rate: visitors === 0 ? null : (day.fresh ?? 0) / visitors,
		currencies: [cell("EUR", day.eur), cell("USD", day.usd)],
	};
}

const FIGURES = [
	"gross_revenue",
	"refunds",
	"refunds_reversed",
	"disputes",
	"disputes_won",
	"net_revenue",
] as const;

describe("time series, worked by hand", () => {
	it("answers every day of October with its own money, zeros for a day with none", async () => {
		const body = ok(await series(r, OCTOBER));
		expect(body).toMatchObject({
			site_id: r.id,
			interval: "day",
			livemode: true,
			touch: "first",
			base_currency: "EUR",
		});
		expect(body.points).toHaveLength(31);
		for (const point of body.points) {
			const { start, end, ...rest } = point;
			expect(rest, point.label).toEqual(
				dayPoint(point.label, OCTOBER_DAYS[point.label] ?? {}),
			);
		}
		// The first and the last bucket are cut where the range is.
		expect(body.points[0].start).toBe("2026-10-01T04:00:00.000Z");
		expect(body.points[30].end).toBe("2026-11-01T04:00:00.000Z");
	});

	it("adds up to the totals, for every figure of every currency, purchases and new customers", async () => {
		for (const body of [
			OCTOBER,
			SEPTEMBER,
			{ ...OCTOBER, mode: "test" },
			{ ...OCTOBER, touch: "last" },
			{
				...OCTOBER,
				filters: [{ dimension: "channel", operator: "eq", value: "search" }],
			},
			{ range: { from: "2026-10-31", to: "2026-11-01" }, interval: "hour" },
			{ range: { from: "2026-09-01", to: "2026-11-30" } },
		]) {
			const whole = ok(await totals(r, { ...body, interval: undefined }));
			const cut = ok(await series(r, body));
			const sum = (pick: (point: (typeof cut.points)[number]) => number) =>
				cut.points.reduce(
					(n: number, point: unknown) => n + pick(point as never),
					0,
				);
			expect(
				sum((p) => p.purchases),
				JSON.stringify(body),
			).toBe(whole.purchases);
			expect(
				sum((p) => p.new_customers),
				JSON.stringify(body),
			).toBe(whole.new_customers);
			for (const entry of whole.currencies) {
				for (const field of FIGURES) {
					expect(
						sum(
							(p) =>
								p.currencies.find(
									(c: { currency: string }) => c.currency === entry.currency,
								)[field],
						),
						`${JSON.stringify(body)} ${entry.currency} ${field}`,
					).toBe(entry[field]);
				}
			}
			// Every currency of the totals is in every bucket, in the same order.
			for (const point of cut.points) {
				expect(
					point.currencies.map((c: { currency: string }) => c.currency),
				).toEqual(
					whole.currencies.map((c: { currency: string }) => c.currency),
				);
			}
		}
	});

	it("cuts the day of 25 hours into the Overview's 25 buckets, and puts the repeated hour's money in each pass", async () => {
		const body = {
			range: { from: "2026-10-31", to: "2026-11-01" },
			interval: "hour",
		};
		const cut = ok(await series(r, body));
		const overview = ok(
			await post(`/v1/sites/${r.id}/query/timeseries`, {
				...body,
				metrics: ["visitors"],
			}),
		);
		expect(cut.points).toHaveLength(49);
		expect(
			cut.points.map((p: { start: string; end: string; label: string }) => [
				p.start,
				p.end,
				p.label,
			]),
		).toEqual(
			overview.points.map(
				(p: { start: string; end: string; label: string }) => [
					p.start,
					p.end,
					p.label,
				],
			),
		);
		expect(cut.points.map((p: { visitors: number }) => p.visitors)).toEqual(
			overview.points.map(
				(p: { metrics: { visitors: number } }) => p.metrics.visitors,
			),
		);
		const at = (start: string) =>
			cut.points.find((p: { start: string }) => p.start === start);
		expect(at("2026-11-01T03:00:00.000Z")).toMatchObject({
			label: "2026-10-31T23:00",
			purchases: 1,
			new_customers: 1,
			currencies: [
				{ currency: "EUR", gross_revenue: 2000 },
				{ currency: "USD" },
			],
		});
		expect(at("2026-11-01T04:00:00.000Z")).toMatchObject({
			label: "2026-11-01T00:00",
			new_customers: 1,
			currencies: [
				{ currency: "EUR", gross_revenue: 9999 },
				{ currency: "USD" },
			],
		});
		expect(at("2026-11-01T05:00:00.000Z")).toMatchObject({
			label: "2026-11-01T01:00",
			visitors: 0,
			new_customers: 1,
			currencies: [
				{ currency: "EUR", gross_revenue: 300 },
				{ currency: "USD", gross_revenue: 0 },
			],
		});
		expect(at("2026-11-01T06:00:00.000Z")).toMatchObject({
			label: "2026-11-01T01:00",
			visitors: 1,
			purchases: 1,
			new_customers: 0,
			conversion_rate: 0,
			currencies: [
				{ currency: "EUR", gross_revenue: 0 },
				{ currency: "USD", gross_revenue: 200, revenue_per_visitor: 200 },
			],
		});
		const whole = ok(await totals(r, { range: body.range }));
		expect(whole).toMatchObject({
			visitors: 1,
			purchases: 4,
			new_customers: 3,
		});
		expect(
			whole.currencies.map((c: { gross_revenue: number }) => c.gross_revenue),
		).toEqual([12299, 200]);
	});

	it("has the Overview's buckets and visitors by day on the same range and filters", async () => {
		for (const filters of [
			[],
			[{ dimension: "channel", operator: "eq", value: "search" }],
		]) {
			const cut = ok(
				await series(r, {
					range: { from: "2026-09-25", to: "2026-11-05" },
					filters,
				}),
			);
			const overview = ok(
				await post(`/v1/sites/${r.id}/query/timeseries`, {
					range: { from: "2026-09-25", to: "2026-11-05" },
					filters,
					metrics: ["visitors", "pageviews"],
				}),
			);
			expect(cut.interval).toBe(overview.interval);
			expect(
				cut.points.map((p: { start: string; visitors: number }) => [
					p.start,
					p.visitors,
				]),
			).toEqual(
				overview.points.map(
					(p: { start: string; metrics: { visitors: number } }) => [
						p.start,
						p.metrics.visitors,
					],
				),
			);
		}
	});

	it("chooses hours for two days or fewer, as the Overview does, and refuses hours past 31 days", async () => {
		expect(
			ok(await series(r, { range: { from: "2026-10-31", to: "2026-11-01" } }))
				.interval,
		).toBe("hour");
		refused(
			await series(r, {
				range: { from: "2026-09-01", to: "2026-10-31" },
				interval: "hour",
			}),
		);
	});

	it("never reads another site's money, and shows test money only with the switch", async () => {
		const wall = ok(await series(w, OCTOBER));
		const sum = wall.points.reduce(
			(n: number, p: { currencies: { gross_revenue: number }[] }) =>
				n + (p.currencies[0]?.gross_revenue ?? 0),
			0,
		);
		expect(sum).toBe(50000);
		const test = ok(await series(r, { ...OCTOBER, mode: "test" }));
		expect(test.livemode).toBe(false);
		const day = (label: string) =>
			test.points.find((p: { label: string }) => p.label === label);
		expect(day("2026-10-05").currencies[0]).toMatchObject({
			gross_revenue: 7000,
		});
		expect(day("2026-10-06").currencies[0]).toMatchObject({ refunds: 1000 });
		expect(day("2026-10-03").currencies[0]).toMatchObject({
			gross_revenue: 0,
		});
	});
});

it("reconciles one site's Stripe mode over [since, until), including deletion and the opposite direction", async () => {
	const path = `/v1/sites/${r.id}/query/revenue/reconcile`;
	const since = "2026-11-28T15:00:00.000Z",
		until = "2026-11-28T16:00:00.000Z";
	const row = {
		provider_object_id: "pi_test",
		type: "payment",
		amount_minor: 204,
		currency: "EUR",
		occurred_at: since,
		payment_object_id: null,
	};
	const statement = {
		source: "statement",
		mode: "test",
		site_id: r.id,
		since,
		until,
		complete: true,
		movements: [row],
	};
	const pool = scratch().pool;
	try {
		await pool.query(
			`insert into revenue_events(site_id,provider,provider_object_id,type,occurred_at,received_at,amount_minor,currency,livemode)
 select site,'stripe',obj,'payment',at_time,at_time,204,'EUR',live from (values
 ($1::uuid,'pi_test',$3::timestamptz,false),($1::uuid,'pi_live',$3,true),($2::uuid,'pi_other',$3,false),
 ($1::uuid,'pi_end',$4::timestamptz,false),($1::uuid,'pi_early',$3::timestamptz-interval '1 ms',false)) v(site,obj,at_time,live)`,
			[r.id, w.id, since, until],
		);
		expect(ok(await post(path, statement)).status).toBe("match");
		expect(
			ok(await post(path, { ...statement, mode: "live", movements: [] }))
				.missing_upstream,
		).toEqual([{ ...row, provider_object_id: "pi_live" }]);
		await pool.query(
			"delete from revenue_events where site_id=$1 and provider='stripe' and provider_object_id='pi_test'",
			[r.id],
		);
		expect(ok(await post(path, statement))).toMatchObject({
			status: "difference",
			missing_locally: [row],
			currencies: [{ currency: "EUR", difference_minor: 204 }],
		});
	} finally {
		await pool.query(
			"delete from revenue_events where site_id=any($1::uuid[]) and provider='stripe'",
			[[r.id, w.id]],
		);
	}
});
