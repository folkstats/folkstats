import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { runMigrations } from "./db/migrate.js";
import { PgKeyStore } from "./store/pg-key-store.js";
import { PgOwnerStore } from "./store/pg-owner-store.js";
import { PgRevenueStore } from "./store/pg-revenue-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import type { Site } from "./store/site-store.js";
import { get, serveApp, testKey, testOptions } from "./test-helpers.js";
import { useScratchDatabase } from "./testing/scratch.js";

/**
 * Revenue events (#14) from a request to the stored rows, on a real
 * database. Uniqueness on the money object, the live and test split, a
 * refund whose payment is not stored, and the walls between sites. The
 * answers are matched on the outcome and `payment_known`, and the
 * attribution each one carries (#18) is held in `attribution.itest.ts`.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../db/migrations");

let port = 0;
let close: () => Promise<void> = async () => {};
let revenueHeaders: { authorization: string };
let store: PgRevenueStore;
let a: Site;
let b: Site;
const clock = new Date("2026-12-10T12:00:00.000Z");

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	const owners = new PgOwnerStore(scratch().pool);
	const sites = new PgSiteStore(scratch().pool);
	const base = {
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: { analytics_mode: "extended" as const },
	};
	a = await sites.create({
		...base,
		slug: "a",
		name: "A",
		hostnames: ["a.test"],
	});
	b = await sites.create({
		...base,
		slug: "b",
		name: "B",
		hostnames: ["b.test"],
	});
	const keys = new PgKeyStore(scratch().pool);
	revenueHeaders = (await testKey(keys, { scopes: ["revenue"] })).headers;
	store = new PgRevenueStore(scratch().pool);
	const app = createApp(
		testOptions({
			owners,
			keys,
			dashboardOrigin: "http://127.0.0.1:9",
			sites,
			revenue: store,
			now: () => clock,
		}),
	);
	const served = await serveApp(app);
	port = served.port;
	close = served.close;
});
afterAll(async () => {
	await close();
});

async function post(body: unknown) {
	const text = JSON.stringify(body);
	const res = await get(port, "/v1/revenue", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"content-length": String(Buffer.byteLength(text)),
			...revenueHeaders,
		},
		body: text,
	});
	return {
		status: res.status,
		body: JSON.parse(res.body.toString() || "null"),
	};
}

let serial = 0;
/** A payment on a site, with an object id of its own unless one is given. */
const payment = (site: Site, extra: Record<string, unknown> = {}) => ({
	site: site.siteKey,
	provider: "stripe",
	provider_object_id: `in_test_${++serial}`,
	type: "payment",
	occurred_at: "2026-12-01T10:00:00Z",
	amount_minor: 4900,
	currency: "USD",
	livemode: true,
	...extra,
});

async function count(site: Site, objectId: string): Promise<number> {
	const { rows } = await scratch().pool.query(
		"select count(*)::int as n from revenue_events where site_id = $1 and provider_object_id = $2",
		[site.id, objectId],
	);
	return rows[0].n;
}

describe("POST /v1/revenue on Postgres", () => {
	it("stores a payment with its amounts as whole minor units", async () => {
		const body = payment(a, {
			settled_amount_minor: 4512,
			settled_currency: "EUR",
			customer_ref: "cus_one",
			subscription_ref: "sub_one",
			product_ref: "price_one",
			user_id: "acct_one",
		});
		const res = await post(body);
		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({ outcome: "stored" });
		const rows = await store.list(a.id);
		const row = rows.find(
			(r) => r.providerObjectId === body.provider_object_id,
		);
		expect(row).toMatchObject({
			siteId: a.id,
			provider: "stripe",
			type: "payment",
			paymentObjectId: null,
			amountMinor: 4900,
			currency: "USD",
			settledAmountMinor: 4512,
			settledCurrency: "EUR",
			livemode: true,
			customerRef: "cus_one",
			subscriptionRef: "sub_one",
			productRef: "price_one",
			userId: "acct_one",
			paymentKnown: null,
		});
		expect(row?.occurredAt.toISOString()).toBe("2026-12-01T10:00:00.000Z");
		expect(row?.receivedAt.toISOString()).toBe(clock.toISOString());
	});

	it("leaves one row when the same money object is posted twice", async () => {
		const body = payment(a);
		expect((await post(body)).body).toMatchObject({ outcome: "stored" });
		const again = await post(body);
		expect(again.status).toBe(200);
		expect(again.body).toMatchObject({ outcome: "duplicate" });
		expect(await count(a, body.provider_object_id)).toBe(1);
	});

	it("leaves one row for a second event about the same invoice", async () => {
		const first = payment(a, { customer_ref: "cus_second" });
		await post(first);
		// Another event about the same invoice: a later time, other refs, and
		// called a renewal, which is the same movement as a payment.
		const second = {
			...first,
			type: "renewal",
			occurred_at: "2026-12-01T10:05:00Z",
			subscription_ref: "sub_second",
		};
		const res = await post(second);
		expect(res.status).toBe(409);
		expect(res.body.error.code).toBe("conflict");
		const same = { ...first, occurred_at: "2026-12-01T10:05:00Z" };
		expect((await post(same)).body).toMatchObject({ outcome: "duplicate" });
		expect(await count(a, first.provider_object_id)).toBe(1);
	});

	it("refuses a different amount for a stored money object and writes nothing", async () => {
		const first = payment(a);
		await post(first);
		const res = await post({ ...first, amount_minor: 5000 });
		expect(res.status).toBe(409);
		expect(res.body.error.code).toBe("conflict");
		const rows = await store.list(a.id);
		const row = rows.find(
			(r) => r.providerObjectId === first.provider_object_id,
		);
		expect(row?.amountMinor).toBe(4900);
	});

	it("keeps a dispute and its reversal, two movements of one dispute object", async () => {
		const paid = payment(a);
		await post(paid);
		const dispute = {
			...paid,
			provider_object_id: `dp_test_${++serial}`,
			type: "dispute",
			payment_object_id: paid.provider_object_id,
		};
		expect((await post(dispute)).body).toMatchObject({
			outcome: "stored",
			payment_known: true,
		});
		expect(
			(await post({ ...dispute, type: "dispute_reversed" })).body,
		).toMatchObject({ outcome: "stored", payment_known: true });
		expect(await count(a, dispute.provider_object_id)).toBe(2);
	});

	it("stores live and test money apart, and a default read returns live rows only", async () => {
		const live = payment(a, { provider_object_id: "in_both_modes" });
		const test = { ...live, livemode: false, amount_minor: 100 };
		expect((await post(live)).body).toMatchObject({ outcome: "stored" });
		expect((await post(test)).body).toMatchObject({ outcome: "stored" });
		expect(await count(a, "in_both_modes")).toBe(2);
		const byDefault = await store.list(a.id);
		expect(byDefault.length).toBeGreaterThan(0);
		expect(byDefault.every((row) => row.livemode)).toBe(true);
		expect(
			byDefault.filter((r) => r.providerObjectId === "in_both_modes"),
		).toHaveLength(1);
		const testRows = await store.list(a.id, { livemode: false });
		expect(testRows.map((r) => [r.providerObjectId, r.amountMinor])).toEqual([
			["in_both_modes", 100],
		]);
	});

	it("stores and flags a refund that names an unknown payment, and clears the flag when the payment arrives", async () => {
		const refund = {
			...payment(a),
			provider_object_id: `re_test_${++serial}`,
			type: "refund",
			amount_minor: 1000,
			payment_object_id: "in_not_yet",
		};
		const res = await post(refund);
		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({ outcome: "stored", payment_known: false });
		const before = (await store.list(a.id)).find(
			(r) => r.providerObjectId === refund.provider_object_id,
		);
		expect(before).toMatchObject({
			type: "refund",
			paymentObjectId: "in_not_yet",
			paymentKnown: false,
		});
		await post(payment(a, { provider_object_id: "in_not_yet" }));
		const after = (await store.list(a.id)).find(
			(r) => r.providerObjectId === refund.provider_object_id,
		);
		expect(after?.paymentKnown).toBe(true);
	});

	it("never finds a payment of another site or another mode", async () => {
		await post(payment(b, { provider_object_id: "in_on_b" }));
		await post(
			payment(a, { provider_object_id: "in_test_only", livemode: false }),
		);
		const onA = await post({
			...payment(a),
			provider_object_id: `re_test_${++serial}`,
			type: "refund",
			payment_object_id: "in_on_b",
		});
		expect(onA.body).toMatchObject({ outcome: "stored", payment_known: false });
		const live = await post({
			...payment(a),
			provider_object_id: `re_test_${++serial}`,
			type: "refund",
			payment_object_id: "in_test_only",
		});
		expect(live.body).toMatchObject({
			outcome: "stored",
			payment_known: false,
		});
	});

	it("keeps the same money object on two sites as two rows", async () => {
		const onA = payment(a, { provider_object_id: "in_shared_id" });
		expect((await post(onA)).body).toMatchObject({ outcome: "stored" });
		expect(
			(await post({ ...onA, site: b.siteKey, amount_minor: 1 })).body,
		).toMatchObject({ outcome: "stored" });
		expect(await count(a, "in_shared_id")).toBe(1);
		expect(await count(b, "in_shared_id")).toBe(1);
	});

	it("writes the customer once, with the earliest time of its money", async () => {
		await post(
			payment(a, {
				customer_ref: "cus_early",
				occurred_at: "2026-11-15T00:00:00Z",
			}),
		);
		await post(
			payment(a, {
				type: "renewal",
				customer_ref: "cus_early",
				occurred_at: "2026-10-15T00:00:00Z",
			}),
		);
		await post(
			payment(a, {
				type: "renewal",
				customer_ref: "cus_early",
				occurred_at: "2026-12-15T00:00:00Z",
			}),
		);
		const { rows } = await scratch().pool.query(
			"select first_seen_at from customers where site_id = $1 and customer_ref = 'cus_early'",
			[a.id],
		);
		expect(rows).toHaveLength(1);
		expect(rows[0].first_seen_at.toISOString()).toBe(
			"2026-10-15T00:00:00.000Z",
		);
	});

	it("holds the largest whole amount JSON carries exactly", async () => {
		const body = payment(a, { amount_minor: Number.MAX_SAFE_INTEGER });
		expect((await post(body)).body).toMatchObject({ outcome: "stored" });
		const row = (await store.list(a.id)).find(
			(r) => r.providerObjectId === body.provider_object_id,
		);
		expect(row?.amountMinor).toBe(Number.MAX_SAFE_INTEGER);
	});
});

describe("a repeat of a stored money object (review of #14)", () => {
	async function stored(site: Site, objectId: string) {
		return (await store.list(site.id)).find(
			(r) => r.providerObjectId === objectId,
		);
	}

	it("fills what the stored row lacks, answers updated, and keeps what it holds", async () => {
		const first = payment(a, { occurred_at: "2026-11-20T10:00:00Z" });
		expect((await post(first)).body).toMatchObject({ outcome: "stored" });
		const later = {
			...first,
			// Another time for the same object, which never replaces the stored one.
			occurred_at: "2026-11-01T10:00:00Z",
			settled_amount_minor: 4512,
			settled_currency: "EUR",
			customer_ref: "cus_filled",
			subscription_ref: "sub_filled",
			product_ref: "price_filled",
			user_id: "acct_filled",
		};
		const res = await post(later);
		expect(res.status).toBe(200);
		expect(res.body).toMatchObject({ outcome: "updated" });
		const row = await stored(a, first.provider_object_id);
		expect(row).toMatchObject({
			settledAmountMinor: 4512,
			settledCurrency: "EUR",
			customerRef: "cus_filled",
			subscriptionRef: "sub_filled",
			productRef: "price_filled",
			userId: "acct_filled",
		});
		expect(row?.occurredAt.toISOString()).toBe("2026-11-20T10:00:00.000Z");
		// The customer the repeat named is written with the stored row's time.
		const { rows } = await scratch().pool.query(
			"select first_seen_at from customers where site_id = $1 and customer_ref = 'cus_filled'",
			[a.id],
		);
		expect(rows.map((r) => r.first_seen_at.toISOString())).toEqual([
			"2026-11-20T10:00:00.000Z",
		]);
		// The same repeat again adds nothing.
		expect((await post(later)).body).toMatchObject({ outcome: "duplicate" });
		// A repeat that leaves the filled fields out changes nothing.
		expect((await post(first)).body).toMatchObject({ outcome: "duplicate" });
		expect(await count(a, first.provider_object_id)).toBe(1);
	});

	it("refuses a repeat that would change a held settled pair, user, customer or subscription, and writes nothing", async () => {
		const first = payment(a, {
			settled_amount_minor: 4512,
			settled_currency: "EUR",
			customer_ref: "cus_held",
			subscription_ref: "sub_held",
			user_id: "acct_held",
		});
		await post(first);
		const changes: Record<string, unknown>[] = [
			{ settled_amount_minor: 4600 },
			{ settled_currency: "GBP" },
			{ user_id: "acct_other" },
			{ customer_ref: "cus_other" },
			{ subscription_ref: "sub_other" },
		];
		for (const change of changes) {
			const res = await post({ ...first, ...change, product_ref: "price_x" });
			expect(res.status, JSON.stringify(change)).toBe(409);
			expect(res.body.error.code).toBe("conflict");
		}
		const row = await stored(a, first.provider_object_id);
		expect(row).toMatchObject({
			settledAmountMinor: 4512,
			settledCurrency: "EUR",
			customerRef: "cus_held",
			subscriptionRef: "sub_held",
			userId: "acct_held",
			productRef: null,
		});
		expect(
			(
				await scratch().pool.query(
					"select count(*)::int as n from customers where site_id = $1 and customer_ref = 'cus_other'",
					[a.id],
				)
			).rows[0].n,
		).toBe(0);
	});

	it("keeps a held product ref when a repeat names another, since an invoice can carry several prices", async () => {
		const first = payment(a, { product_ref: "price_one" });
		await post(first);
		const res = await post({ ...first, product_ref: "price_two" });
		expect(res.body).toMatchObject({ outcome: "duplicate" });
		expect((await stored(a, first.provider_object_id))?.productRef).toBe(
			"price_one",
		);
	});

	it("fills a row once under 30 concurrent repeats, and stores a first post once under 30 at once", async () => {
		const first = payment(a);
		await post(first);
		const repeat = {
			...first,
			settled_amount_minor: 4512,
			settled_currency: "EUR",
			customer_ref: "cus_race",
		};
		const answers = await Promise.all(
			Array.from({ length: 30 }, () => post(repeat)),
		);
		const outcomes = answers.map((r) => r.body.outcome ?? r.status).sort();
		expect(outcomes.filter((o) => o === "updated")).toHaveLength(1);
		expect(outcomes.filter((o) => o === "duplicate")).toHaveLength(29);
		expect(await stored(a, first.provider_object_id)).toMatchObject({
			settledAmountMinor: 4512,
			customerRef: "cus_race",
		});

		const fresh = payment(a, { customer_ref: "cus_race_first" });
		const all = await Promise.all(
			Array.from({ length: 30 }, () => post(fresh)),
		);
		const firsts = all.map((r) => r.body.outcome ?? r.status).sort();
		expect(firsts.filter((o) => o === "stored")).toHaveLength(1);
		expect(firsts.filter((o) => o === "duplicate")).toHaveLength(29);
		expect(await count(a, fresh.provider_object_id)).toBe(1);
	});
});

describe("the table's own checks (review of #14)", () => {
	const insert = (amount: string, occurredAt: string) =>
		scratch().pool.query(
			`insert into revenue_events (site_id, provider, provider_object_id, type,
				occurred_at, received_at, amount_minor, currency, livemode)
			 values ($1, 'stripe', $2, 'payment', $3, now(), $4::bigint, 'USD', true)`,
			[a.id, `in_sql_${++serial}`, occurredAt, amount],
		);

	it("refuses an amount past the largest whole number JSON carries, and takes the largest", async () => {
		await expect(
			insert("9007199254740991", "2026-12-01T00:00:00Z"),
		).resolves.toBeDefined();
		await expect(
			insert("9007199254740992", "2026-12-01T00:00:00Z"),
		).rejects.toThrow(/check constraint/);
	});

	it("refuses a time before 2000, and takes 2000-01-01 itself", async () => {
		await expect(insert("1", "2000-01-01T00:00:00Z")).resolves.toBeDefined();
		await expect(insert("1", "1999-12-31T23:59:59Z")).rejects.toThrow(
			/check constraint/,
		);
	});
});
