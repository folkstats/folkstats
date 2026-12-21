import { resolve } from "node:path";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { createSecretBox } from "./auth/secret-box.js";
import { runMigrations } from "./db/migrate.js";
import { createDropCounter, type DropCounter } from "./drops.js";
import { PgDropStore } from "./store/pg-drop-store.js";
import { PgEventStore } from "./store/pg-event-store.js";
import { PgKeyStore } from "./store/pg-key-store.js";
import { PgOwnerStore } from "./store/pg-owner-store.js";
import { PgRevenueStore } from "./store/pg-revenue-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import { PgStripeLinkStore } from "./store/pg-stripe-link-store.js";
import { PgStripeSecretStore } from "./store/pg-stripe-secret-store.js";
import type { Site } from "./store/site-store.js";
import { sealStripeSecret } from "./store/stripe-secret-store.js";
import {
	captureLogger,
	get,
	serveApp,
	testEncryptionKey,
	testKey,
	testOptions,
} from "./test-helpers.js";
import {
	deliver,
	type FakeEventInput,
	fakeCheckoutSession,
	fakeDispute,
	fakeEvent,
	fakeInvoice,
	fakeInvoicePayment,
	fakeRefund,
	newSigningSecret,
	serializeEvent,
	signatureHeader,
} from "./testing/fake-stripe.js";
import { useScratchDatabase } from "./testing/scratch.js";

/**
 * The production Stripe mapping of #36 (one-off checkout money) from the fake
 * Stripe, over HTTP on loopback, to the stored rows and counts on a real
 * database. The `stripe` setting is set through the site route and read
 * back from the table, so the webhook reads what the API and `apply` wrote.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../db/migrations");
const NOW = new Date("2026-12-10T12:00:00.000Z");

let port = 0;
let close: () => Promise<void> = async () => {};
let revenue: PgRevenueStore;
let drops: DropCounter;
let dropStore: PgDropStore;
let a: Site;
let b: Site;
let isolated: Site;
let manage: { authorization: string };
let money: { authorization: string };
const encryptionKey = testEncryptionKey();
const box = createSecretBox(encryptionKey);
const aSecret = newSigningSecret();
const bSecret = newSigningSecret();
const isolatedSecret = newSigningSecret();

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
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
	// Recompute visits every row of its site. Keep its two-row fixture
	// independent of the many permutations of other payments in this file.
	isolated = await sites.create({
		...base,
		slug: "isolated",
		name: "Isolated",
		hostnames: ["isolated.test"],
	});
	revenue = new PgRevenueStore(scratch().pool);
	const secrets = new PgStripeSecretStore(scratch().pool);
	dropStore = new PgDropStore(scratch().pool);
	drops = createDropCounter({
		store: dropStore,
		logger: captureLogger().logger,
		now: () => NOW,
	});
	for (const [site, secret] of [
		[a, aSecret],
		[b, bSecret],
		[isolated, isolatedSecret],
	] as const) {
		await secrets.put(
			site.id,
			false,
			sealStripeSecret(box, site.id, false, secret),
			NOW,
		);
	}
	const keys = new PgKeyStore(scratch().pool);
	manage = (await testKey(keys, { scopes: ["manage", "read"] })).headers;
	money = (await testKey(keys, { scopes: ["revenue"] })).headers;
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			owners: new PgOwnerStore(scratch().pool),
			store: new PgEventStore(scratch().pool),
			keys,
			sites,
			encryptionKey,
			revenue,
			lateResolution: revenue,
			drops,
			stripeSecrets: secrets,
			stripeLinks: new PgStripeLinkStore(scratch().pool),
			now: () => NOW,
		}),
	);
	const served = await serveApp(app);
	port = served.port;
	close = served.close;
});
afterAll(async () => {
	await close();
});

/** Sends an event to a site's endpoint as Stripe does, signed now. */
async function send(site: Site, input: FakeEventInput) {
	const body = serializeEvent(fakeEvent(input));
	const secret =
		site.id === a.id ? aSecret : site.id === b.id ? bSecret : isolatedSecret;
	const res = await deliver(
		`http://127.0.0.1:${port}/v1/integrations/stripe/${site.id}`,
		body,
		signatureHeader(body, [secret], { at: NOW }),
	);
	return { status: res.status, body: (await res.json()) as unknown };
}

/** Sets a site's `stripe` setting through the site route, as `apply` does. */
async function setStripe(site: Site, stripe: unknown) {
	const text = JSON.stringify({ settings: { stripe } });
	const res = await get(port, `/v1/sites/${site.id}`, {
		method: "PATCH",
		headers: {
			"content-type": "application/json",
			"content-length": String(Buffer.byteLength(text)),
			...manage,
		},
		body: text,
	});
	return {
		status: res.status,
		body: JSON.parse(res.body.toString()) as {
			settings?: { stripe?: unknown };
			error?: { code: string };
		},
	};
}

async function rowsOf(site: Site) {
	const { rows } = await scratch().pool.query(
		`select provider_object_id, type, amount_minor, currency, livemode,
			customer_ref, user_id, session_id
		from revenue_events where site_id = $1 order by provider_object_id`,
		[site.id],
	);
	return rows;
}

async function dropsOf(site: Site) {
	await drops.flush();
	const rows = await dropStore.listDrops({
		siteId: site.id,
		from: "2026-12-10",
		to: "2026-12-10",
	});
	return Object.fromEntries(rows.map((row) => [row.reason, row.count]));
}

const completed = (object: Record<string, unknown>): FakeEventInput => ({
	type: "checkout.session.completed",
	object,
});

describe("the stripe setting through the site route (#36)", () => {
	it("stores the setting whole, reads it back with its defaults, and refuses what is not built", async () => {
		const set = await setStripe(a, {
			account_id_from: "checkout_metadata",
			account_id_key: "account_id",
		});
		expect(set.status).toBe(200);
		expect(set.body.settings?.stripe).toEqual({
			account_id_from: "checkout_metadata",
			account_id_key: "account_id",
			require_site_tag: false,
			products: [],
		});
		const refused = await setStripe(a, {
			account_id_from: "subscription_metadata",
		});
		expect(refused.status).toBe(400);
		expect(refused.body.error?.code).toBe("validation_failed");
		const keyless = await setStripe(a, {
			account_id_from: "checkout_metadata",
		});
		expect(keyless.status).toBe(400);
		// The refusals changed nothing.
		const { rows } = await scratch().pool.query(
			"select settings -> 'stripe' as stripe from sites where id = $1",
			[a.id],
		);
		expect(rows[0].stripe).toEqual({
			account_id_from: "checkout_metadata",
			account_id_key: "account_id",
			require_site_tag: false,
			products: [],
		});
	});
});

describe("one-off checkout money on Postgres (#36)", () => {
	it("stores a paid checkout once for the site it names, reads the account id from where the site said, and counts the rest", async () => {
		await setStripe(a, {
			account_id_from: "checkout_metadata",
			account_id_key: "account_id",
		});
		await setStripe(b, { require_site_tag: true });
		const paid = fakeCheckoutSession({
			payment_intent: "pi_paid_1",
			customer: "cus_paid_1",
			metadata: { mm_site: a.siteKey, account_id: "acct_7" },
		});
		const delayed = fakeCheckoutSession({
			payment_intent: "pi_delayed_1",
			payment_status: "unpaid",
			metadata: { mm_site: a.siteKey },
		});
		const untagged = fakeCheckoutSession({ payment_intent: "pi_untagged_1" });
		const { pool } = scratch();
		await pool.query(
			"update sites set settings=jsonb_set(settings,'{email}',jsonb_build_object('sales','every','sales_test',true,'recipients',jsonb_build_array(gen_random_uuid()))) where id=$1",
			[a.id],
		);
		const stamp = async () =>
			(
				await pool.query(
					"select sale_grant is not null as enabled,sale_staged from revenue_events where site_id=$1 and provider_object_id='pi_delayed_1'",
					[a.id],
				)
			).rows;
		const events: FakeEventInput[] = [
			completed(paid),
			completed(delayed),
			{
				type: "checkout.session.async_payment_succeeded",
				object: { ...delayed, payment_status: "paid" },
			},
			completed(untagged),
			completed(fakeCheckoutSession({ currency: "ugx" })),
		];
		// Both endpoints receive every event of the account, each twice.
		let firstPass = true;
		for (const input of [...events, ...events]) {
			if (
				firstPass &&
				input.type === "checkout.session.async_payment_succeeded"
			) {
				expect(await stamp()).toEqual([]);
				firstPass = false;
			}
			for (const site of [a, b]) {
				expect((await send(site, input)).status).toBe(200);
			}
		}
		expect(await stamp()).toEqual([{ enabled: true, sale_staged: false }]);
		await pool.query("update sites set settings=settings-'email' where id=$1", [
			a.id,
		]);
		expect(await rowsOf(a)).toEqual([
			{
				provider_object_id: "pi_delayed_1",
				type: "payment",
				amount_minor: "2000",
				currency: "EUR",
				livemode: false,
				customer_ref: delayed.customer,
				user_id: null,
				session_id: null,
			},
			{
				provider_object_id: "pi_paid_1",
				type: "payment",
				amount_minor: "2000",
				currency: "EUR",
				livemode: false,
				customer_ref: "cus_paid_1",
				user_id: "acct_7",
				session_id: null,
			},
			{
				provider_object_id: "pi_untagged_1",
				type: "payment",
				amount_minor: "2000",
				currency: "EUR",
				livemode: false,
				customer_ref: untagged.customer,
				user_id: null,
				session_id: null,
			},
		]);
		expect(await rowsOf(b)).toEqual([]);
		expect(await dropsOf(a)).toEqual({
			stripe_unpaid: 2,
			stripe_currency_unclear: 2,
		});
		// Site b requires the tag, so the untagged one is not its money either.
		expect(await dropsOf(b)).toEqual({
			stripe_other_site: 6,
			stripe_untagged: 4,
		});
	});
});

describe("refunds of checkout and invoice payments on Postgres (#265, #336)", () => {
	/** Sends a JSON body to a route of the API with a key. */
	async function call(
		method: string,
		path: string,
		headers: Record<string, string>,
		body?: unknown,
	) {
		const text = body === undefined ? undefined : JSON.stringify(body);
		const res = await get(port, path, {
			method,
			headers: {
				...headers,
				...(text === undefined
					? {}
					: {
							"content-type": "application/json",
							"content-length": String(Buffer.byteLength(text)),
						}),
			},
			...(text === undefined ? {} : { body: text }),
		});
		return {
			status: res.status,
			body: JSON.parse(res.body.toString()) as Record<string, unknown>,
		};
	}

	async function refundsOf(site: Site, payment: string) {
		const { rows } = await scratch().pool.query(
			`select provider_object_id, amount_minor::int as amount,
				amount_with_tax_minor::int as with_tax, amount_scaled,
				amount_estimated, attribution_state, attribution_basis
			from revenue_events
			where site_id = $1 and payment_object_id = $2
			order by occurred_at, provider_object_id collate "C"`,
			[site.id, payment],
		);
		return rows as {
			provider_object_id: string;
			amount: number;
			with_tax: number;
			amount_scaled: boolean;
			amount_estimated: boolean;
			attribution_state: string;
			attribution_basis: string | null;
		}[];
	}

	async function heldOf(site: Site) {
		const res = await call(
			"GET",
			`/v1/sites/${site.id}/revenue/states?mode=test`,
			manage,
		);
		expect(res.status).toBe(200);
		return res.body.held;
	}

	const created = (object: Record<string, unknown>): FakeEventInput => ({
		type: "refund.created",
		object,
	});

	/** A one-off payment of 2400 with 400 of tax for site a, and its refunds. */
	function story(seed: string) {
		const session = fakeCheckoutSession({ metadata: { mm_site: a.siteKey } });
		const pi = session.payment_intent as string;
		const refunds = [
			[1000, "2026-12-10T11:59:10Z"],
			[600, "2026-12-10T11:59:20Z"],
			[800, "2026-12-10T11:59:30Z"],
		].map(([amount, at]) =>
			fakeRefund(
				{ paymentIntent: pi, amount: amount as number, created: at as string },
				{ id: `re_${seed}_${at}` },
			),
		);
		return { session, pi, refunds };
	}

	it("stores two partial refunds that sum to the payment without tax, and keeps the amount as sent", async () => {
		await setStripe(a, {});
		const { session, pi, refunds } = story("two");
		await send(a, completed(session));
		const [first, second] = refunds;
		if (first === undefined || second === undefined)
			throw new Error("no refunds");
		for (const refund of [first, { ...second, amount: 1400 }]) {
			expect((await send(a, created(refund))).body).toEqual({
				result: "recorded",
			});
		}
		const rows = await refundsOf(a, pi);
		expect(rows.map((row) => [row.amount, row.with_tax])).toEqual([
			[833, 1000],
			[1167, 1400],
		]);
		expect(rows.every((row) => row.amount_scaled && row.amount_estimated)).toBe(
			true,
		);
		const { rows: payment } = await scratch().pool.query(
			`select amount_minor::int as amount, amount_with_tax_minor::int as with_tax
			from revenue_events where site_id = $1 and provider_object_id = $2`,
			[a.id, pi],
		);
		expect(payment).toEqual([{ amount: 2000, with_tax: 2400 }]);
	});

	it("gives the same rows for a shuffled replay of a payment and its refunds with duplicates", async () => {
		/** A shuffle that the seed decides, so a failure can be run again. */
		function shuffled<T>(items: T[], seed: number): T[] {
			const out = [...items];
			let state = seed;
			for (let i = out.length - 1; i > 0; i--) {
				state = (state * 1103515245 + 12345) % 2 ** 31;
				const j = state % (i + 1);
				[out[i], out[j]] = [out[j] as T, out[i] as T];
			}
			return out;
		}
		const seen: unknown[] = [];
		for (const seed of [1, 2, 3, 4, 5]) {
			const { session, pi, refunds } = story(`shuffle${seed}`);
			const events: FakeEventInput[] = [
				completed(session),
				...refunds.map(created),
				...refunds.map((refund) => ({
					type: "refund.updated",
					object: refund,
				})),
			];
			for (const input of shuffled([...events, ...events], seed)) {
				expect((await send(a, input)).status).toBe(200);
			}
			const rows = await refundsOf(a, pi);
			expect(rows.reduce((sum, row) => sum + row.amount, 0)).toBe(2000);
			seen.push(
				rows.map((row) => [row.amount, row.with_tax, row.amount_estimated]),
			);
		}
		expect(new Set(seen.map((rows) => JSON.stringify(rows))).size).toBe(1);
		expect(await heldOf(a)).toEqual([]);
	});

	const orders = (items: number[]): number[][] =>
		items.length === 0
			? [[]]
			: items.flatMap((item) =>
					orders(items.filter((other) => other !== item)).map((rest) => [
						item,
						...rest,
					]),
				);
	it("replays both dispute movements and a refund in all delivery orders, including duplicate events (#337)", async () => {
		for (const order of orders([0, 1, 2, 3])) {
			const { session, pi, refunds } = story(order.join(""));
			const dispute = fakeDispute({
				paymentIntent: pi,
				amount: 1400,
				created: "2026-10-12T12:00:00Z",
			});
			if (!refunds[0]) throw new Error("missing refund");
			const events = [
				completed(session),
				created(refunds[0]),
				{
					type: "charge.dispute.funds_withdrawn",
					created: Date.parse("2026-11-12T12:00:00Z") / 1000,
					object: dispute,
				},
				{
					type: "charge.dispute.funds_reinstated",
					object: { ...dispute, status: "won" },
				},
			];
			for (const index of order) {
				const event = events[index];
				if (!event) throw new Error("missing event");
				for (let copy = 0; copy < 2; copy++) {
					const result = await send(a, event);
					expect(result.status).toBe(200);
					expect(result.body).toEqual({
						result: expect.stringMatching(/^(recorded|held)$/),
					});
				}
			}
			const { rows } = await scratch().pool.query(
				`select type, occurred_at, amount_minor::int as amount, amount_with_tax_minor::int as gross,
				amount_estimated as estimated from revenue_events
				where site_id=$1 and payment_object_id=$2 order by type`,
				[a.id, pi],
			);
			expect(rows, order.join("")).toEqual([
				{
					type: "dispute",
					occurred_at: new Date("2026-11-12T12:00:00Z"),
					amount: 1166,
					gross: 1400,
					estimated: true,
				},
				{
					type: "dispute_reversed",
					occurred_at: new Date("2026-12-10T12:00:00Z"),
					amount: 1166,
					gross: 1400,
					estimated: true,
				},
				{
					type: "refund",
					occurred_at: new Date("2026-12-10T11:59:10Z"),
					amount: 833,
					gross: 1000,
					estimated: true,
				},
			]);
		}
		expect(await heldOf(a)).toEqual([]);
	});

	it("counts both movements of another site's dispute separately from its refund in both orders (#337)", async () => {
		const before = await dropsOf(b);
		for (const first of [true, false]) {
			const { session, pi, refunds } = story(`other${first}`);
			const dispute = fakeDispute({ paymentIntent: pi });
			if (!refunds[0]) throw new Error("missing refund");
			if (first) await send(b, completed(session));
			for (const event of [
				{ type: "charge.dispute.funds_withdrawn", object: dispute },
				{
					type: "charge.dispute.funds_reinstated",
					object: { ...dispute, status: "won" },
				},
				created(refunds[0]),
			]) {
				expect((await send(b, event)).body).toEqual({
					result: first ? "counted" : "held",
				});
			}
			if (!first) await send(b, completed(session));
			expect(await refundsOf(b, pi)).toEqual([]);
		}
		expect(await heldOf(b)).toEqual([]);
		const after = await dropsOf(b);
		for (const [reason, count] of [
			["stripe_dispute_other_site", 4],
			["stripe_refund_other_site", 2],
		] as const) {
			expect((after[reason] ?? 0) - (before[reason] ?? 0)).toBe(count);
		}
	});

	it("never lets a refund and its payment at once miss each other", async () => {
		for (const round of [1, 2, 3, 4, 5, 6]) {
			const { session, pi, refunds } = story(`race${round}`);
			await Promise.all([
				send(a, completed(session)),
				...refunds.map((refund) => send(a, created(refund))),
			]);
			const rows = await refundsOf(a, pi);
			expect(rows.map((row) => row.amount)).toEqual([833, 500, 667]);
		}
		expect(await heldOf(a)).toEqual([]);
	});

	it("holds a refund before its payment where an operator sees it, then gives it the payment's attribution, and a recompute keeps it there", async () => {
		await setStripe(isolated, {
			account_id_from: "checkout_metadata",
			account_id_key: "account_id",
		});
		const session = fakeCheckoutSession({
			metadata: { mm_site: isolated.siteKey, account_id: "acct_refunded" },
		});
		const pi = session.payment_intent as string;
		const refund = fakeRefund({ paymentIntent: pi, amount: 2400 });
		expect((await send(isolated, created(refund))).body).toEqual({
			result: "held",
		});
		expect(await heldOf(isolated)).toEqual([
			{
				reason: "no_payment",
				rows: 1,
				oldest_received_at: NOW.toISOString(),
			},
		]);
		await send(isolated, completed(session));
		expect(await heldOf(isolated)).toEqual([]);
		const rows = await refundsOf(isolated, pi);
		expect(rows).toEqual([
			expect.objectContaining({
				amount: 2000,
				with_tax: 2400,
				amount_estimated: false,
				attribution_basis: "payment",
			}),
		]);
		const { rows: payment } = await scratch().pool.query(
			"select attribution_state, attribution_basis from revenue_events where site_id = $1 and provider_object_id = $2",
			[isolated.id, pi],
		);
		expect(payment[0].attribution_basis).toBe("user");
		expect(rows[0]?.attribution_state).toBe(payment[0].attribution_state);
		const recompute = await call(
			"POST",
			`/v1/sites/${isolated.id}/revenue/recompute`,
			manage,
			{ confirm: true },
		);
		expect(recompute.status).toBe(200);
		expect(await refundsOf(isolated, pi)).toEqual(rows);
	});

	it("holds a refund of a payment stored without its figures, and stores it when POST /v1/revenue gives them", async () => {
		await setStripe(a, {});
		const pi = `pi_before_${Date.now()}`;
		const payment = {
			site: a.siteKey,
			provider: "stripe",
			provider_object_id: pi,
			type: "payment",
			occurred_at: "2026-12-01T10:00:00Z",
			amount_minor: 1000,
			currency: "EUR",
			livemode: false,
		};
		// As a payment stored before #265 is, with no total with tax.
		expect((await call("POST", "/v1/revenue", money, payment)).status).toBe(
			200,
		);
		const refund = fakeRefund({ paymentIntent: pi, amount: 600 });
		expect((await send(a, created(refund))).body).toEqual({ result: "held" });
		expect(await heldOf(a)).toEqual([
			expect.objectContaining({ reason: "no_figures", rows: 1 }),
		]);
		const below = await call("POST", "/v1/revenue", money, {
			...payment,
			amount_with_tax_minor: 999,
		});
		expect(below.status).toBe(400);
		const filled = await call("POST", "/v1/revenue", money, {
			...payment,
			amount_with_tax_minor: 1200,
		});
		expect(filled.status).toBe(200);
		expect(filled.body.outcome).toBe("updated");
		expect(await heldOf(a)).toEqual([]);
		expect(await refundsOf(a, pi)).toEqual([
			expect.objectContaining({ amount: 500, with_tax: 600 }),
		]);
		// The figures are a fact of the payment, so another value is a conflict.
		const other = await call("POST", "/v1/revenue", money, {
			...payment,
			amount_with_tax_minor: 1300,
		});
		expect(other.status).toBe(409);
	});

	it("holds a refund in another currency than its payment's, and never converts it", async () => {
		const { session, pi } = story("currency");
		await send(a, completed(session));
		const refund = fakeRefund({ paymentIntent: pi }, { currency: "usd" });
		expect((await send(a, created(refund))).body).toEqual({ result: "held" });
		expect(await heldOf(a)).toEqual([
			expect.objectContaining({ reason: "currency_differs", rows: 1 }),
		]);
		expect(await refundsOf(a, pi)).toEqual([]);
		// Dropped by hand for the tests after this one.
		await revenue.dropHeld({
			siteId: a.id,
			provider: "stripe",
			livemode: false,
			paymentObjectId: pi,
		});
	});

	it("stores the refund of a payment the site stores, when the same checkout was counted as untagged after a settings change", async () => {
		await setStripe(a, {});
		const session = fakeCheckoutSession();
		const pi = session.payment_intent as string;
		expect((await send(a, completed(session))).body).toEqual({
			result: "recorded",
		});
		// The owner starts to require the tag, and the checkout comes again.
		await setStripe(a, { require_site_tag: true });
		expect((await send(a, completed(session))).body).toEqual({
			result: "counted",
		});
		const refund = fakeRefund({ paymentIntent: pi });
		expect((await send(a, created(refund))).body).toEqual({
			result: "recorded",
		});
		expect(await refundsOf(a, pi)).toEqual([
			expect.objectContaining({ amount: 2000, with_tax: 2400 }),
		]);
		const { rows } = await scratch().pool.query(
			"select 1 from stripe_other_payments where site_id = $1 and payment_ref = $2",
			[a.id, pi],
		);
		expect(rows).toEqual([]);
		await setStripe(a, {});
	});

	it("stores the refund of a payment counted as untagged first and stored after a settings change", async () => {
		await setStripe(a, { require_site_tag: true });
		const session = fakeCheckoutSession();
		const pi = session.payment_intent as string;
		expect((await send(a, completed(session))).body).toEqual({
			result: "counted",
		});
		// The owner stops requiring the tag, and the checkout comes again.
		await setStripe(a, {});
		expect((await send(a, completed(session))).body).toEqual({
			result: "recorded",
		});
		const { rows } = await scratch().pool.query(
			"select 1 from stripe_other_payments where site_id = $1 and payment_ref = $2",
			[a.id, pi],
		);
		expect(rows).toEqual([]);
		const refund = fakeRefund({ paymentIntent: pi });
		expect((await send(a, created(refund))).body).toEqual({
			result: "recorded",
		});
		expect(await refundsOf(a, pi)).toEqual([
			expect.objectContaining({ amount: 2000, with_tax: 2400 }),
		]);
	});

	it("counts a held refund that leaves the wait because the same refund was stored through POST /v1/revenue", async () => {
		await setStripe(a, {});
		const before = await dropsOf(a);
		const { session, pi } = story("elsewhere");
		const refund = fakeRefund({ paymentIntent: pi, amount: 600 });
		expect((await send(a, created(refund))).body).toEqual({ result: "held" });
		const sent = await call("POST", "/v1/revenue", money, {
			site: a.siteKey,
			provider: "stripe",
			provider_object_id: refund.id,
			type: "refund",
			payment_object_id: pi,
			occurred_at: "2026-12-10T11:59:00Z",
			amount_minor: 500,
			currency: "EUR",
			livemode: false,
		});
		expect(sent.status).toBe(200);
		expect(await heldOf(a)).toEqual([]);
		await send(a, completed(session));
		// The row sent by hand carries the money, and nothing waits.
		expect(await refundsOf(a, pi)).toEqual([
			expect.objectContaining({ amount: 500, amount_scaled: false }),
		]);
		const after = await dropsOf(a);
		expect(
			(after.revenue_held_refund_stored ?? 0) -
				(before.revenue_held_refund_stored ?? 0),
		).toBe(1);
	});

	it("ignores and counts a refund of another site's payment on a shared account, in both orders", async () => {
		await setStripe(b, { require_site_tag: true });
		const before = await dropsOf(b);
		const first = fakeCheckoutSession({ metadata: { mm_site: a.siteKey } });
		await send(b, completed(first));
		expect(
			(
				await send(
					b,
					created(
						fakeRefund({ paymentIntent: first.payment_intent as string }),
					),
				)
			).body,
		).toEqual({ result: "counted" });
		const second = fakeCheckoutSession();
		const refund = fakeRefund({
			paymentIntent: second.payment_intent as string,
		});
		expect((await send(b, created(refund))).body).toEqual({ result: "held" });
		// Untagged, which site b does not take, so not its money either.
		await send(b, completed(second));
		expect(await heldOf(b)).toEqual([]);
		expect(await rowsOf(b)).toEqual([]);
		const after = await dropsOf(b);
		expect(
			(after.stripe_refund_other_site ?? 0) -
				(before.stripe_refund_other_site ?? 0),
		).toBe(2);
	});
	function subscription(tag: string) {
		const invoice = fakeInvoice({
			subscription: "sub_refunds",
			customer: "cus_refunds",
			metadata: { mm_site: tag },
		});
		const id = invoice.id as string;
		const pi = `pi_${id}`;
		const link = {
			type: "invoice_payment.paid",
			object: fakeInvoicePayment({ invoice: id, paymentIntent: pi }),
		};
		const paid = { type: "invoice.paid", object: invoice };
		const refund = created(fakeRefund({ paymentIntent: pi, amount: 1200 }));
		return { id, pi, link, paid, refund };
	}

	it("keeps a subscription refund and reversal paired when an extra link makes the invoice ambiguous (#338)", async () => {
		await setStripe(a, {});
		for (const first of ["refund", "link", "paid"]) {
			const { id, pi, link, paid, refund } = subscription(a.siteKey);
			const failed = {
				type: "refund.failed",
				object: { ...refund.object, status: "failed" },
			};
			const events =
				first === "refund"
					? [refund, failed, link, paid]
					: first === "link"
						? [link, paid, refund, failed]
						: [paid, failed, link, refund];
			for (const event of [...events, failed, refund])
				expect((await send(a, event)).body).not.toEqual({ result: "conflict" });
			expect((await refundsOf(a, id)).map((row) => row.amount)).toEqual([
				1000, 1000,
			]);
			await send(a, {
				type: link.type,
				object: fakeInvoicePayment({
					invoice: "in_ambiguous",
					paymentIntent: pi,
				}),
			});
			expect(await refundsOf(a, id)).toEqual([]);
			expect(await heldOf(a)).toEqual([
				expect.objectContaining({ reason: "several_payments", rows: 2 }),
			]);
			for (const type of ["refund", "refund_reversed"]) {
				const manual = await call("POST", "/v1/revenue", money, {
					site: a.siteKey,
					provider: "stripe",
					provider_object_id: refund.object.id,
					type,
					payment_object_id: id,
					occurred_at: "2026-12-10T11:59:00Z",
					amount_minor: 950,
					currency: "EUR",
					livemode: false,
				});
				expect(manual.status).toBe(409);
			}
			expect((await send(a, failed)).body).toEqual({ result: "held" });
			const checkout = completed(
				fakeCheckoutSession({
					payment_intent: pi,
					metadata: { mm_site: a.siteKey },
				}),
			);
			await send(a, checkout);
			expect(await heldOf(a)).toEqual([]);
			expect((await refundsOf(a, pi)).map((row) => row.amount)).toEqual([
				1000, 1000,
			]);
			expect(await refundsOf(a, id)).toEqual([]);
		}
	});

	it("releases a held subscription dispute and its earlier-delivered reinstatement once against the invoice (#336, #337)", async () => {
		await setStripe(a, {});
		for (const linkFirst of [true, false]) {
			const { id, pi, link, paid } = subscription(a.siteKey);
			const dispute = fakeDispute({ paymentIntent: pi });
			const withdrawal = {
				type: "charge.dispute.funds_withdrawn",
				object: dispute,
			};
			const returned = {
				type: "charge.dispute.funds_reinstated",
				object: { ...dispute, status: "won" },
			};
			await send(a, linkFirst ? link : paid);
			for (const event of [returned, withdrawal, returned]) {
				expect((await send(a, event)).body).toEqual({ result: "held" });
			}
			expect(await heldOf(a)).toEqual([
				{
					reason: "no_payment",
					rows: 2,
					oldest_received_at: NOW.toISOString(),
				},
			]);
			await send(a, linkFirst ? paid : link);
			expect(await heldOf(a)).toEqual([]);
			for (const event of [withdrawal, returned])
				expect((await send(a, event)).body).toEqual({ result: "recorded" });
			const { rows } = await scratch().pool.query(
				`select type, amount_minor::int as amount, linked_payment_ref as intent
				from revenue_events where site_id=$1 and payment_object_id=$2 order by type`,
				[a.id, id],
			);
			expect(rows).toEqual([
				{ type: "dispute", amount: 2000, intent: pi },
				{ type: "dispute_reversed", amount: 2000, intent: pi },
			]);
		}
	});

	it("counts foreign invoice holds by movement, once even if the invoice and link race (#336, #337)", async () => {
		for (const order of ["invoice", "link", "race"]) {
			const before = await dropsOf(a);
			const { id, pi, link, paid, refund } = subscription(b.siteKey);
			const dispute = fakeDispute({ paymentIntent: pi });
			for (const event of [
				refund,
				{
					type: "charge.dispute.funds_reinstated",
					object: { ...dispute, status: "won" },
				},
				{ type: "charge.dispute.funds_withdrawn", object: dispute },
			])
				expect((await send(a, event)).body).toEqual({ result: "held" });
			if (order === "race") await Promise.all([send(a, paid), send(a, link)]);
			else
				for (const event of order === "invoice" ? [paid, link] : [link, paid])
					await send(a, event);
			expect(await heldOf(a)).toEqual([]);
			expect(await refundsOf(a, id)).toEqual([]);
			const after = await dropsOf(a);
			for (const [reason, count] of [
				["stripe_dispute_other_site", 2],
				["stripe_refund_other_site", 1],
			] as const)
				expect((after[reason] ?? 0) - (before[reason] ?? 0), order).toBe(count);
		}
	});

	it("counts subscription refunds once in all orders with retries and other sites (#336)", async () => {
		await setStripe(a, {});
		for (const tag of [a.siteKey, b.siteKey]) {
			for (const [x, y, z] of [
				[0, 1, 2],
				[0, 2, 1],
				[1, 0, 2],
				[1, 2, 0],
				[2, 0, 1],
				[2, 1, 0],
			] as const) {
				const { id, paid, link, refund } = subscription(tag);
				const events = [paid, link, refund] as const;
				for (const i of [x, y, z, z, y, x])
					expect((await send(a, events[i])).status).toBe(200);
				expect(await heldOf(a)).toEqual([]);
				expect(await refundsOf(a, id)).toEqual(
					tag === a.siteKey
						? [
								expect.objectContaining({
									amount: 1000,
									with_tax: 1200,
									amount_scaled: true,
								}),
							]
						: [],
				);
			}
		}
	});
	it("locks the intent before waiting for the invoice on a link (#336)", async () => {
		const { id, pi, link } = subscription(a.siteKey);
		const client = await scratch().pool.connect();
		const key = (ref: string) => JSON.stringify([a.id, "stripe", false, ref]);
		// Block the link at the invoice. The intent must already be locked
		// by that same write, or a refund can miss the link and its release.
		try {
			await client.query("begin");
			await client.query(
				"select pg_advisory_xact_lock(hashtextextended($1,265))",
				[key(id)],
			);
			const sending = send(a, link);
			try {
				await expect
					.poll(
						async () =>
							(
								await client.query(
									"select exists(select 1 from pg_stat_activity where pg_backend_pid() = any(pg_blocking_pids(pid))) as blocked",
								)
							).rows[0].blocked,
					)
					.toBe(true);
				const result = await client.query(
					"select pg_try_advisory_xact_lock(hashtextextended($1,265)) as available",
					[key(pi)],
				);
				expect(result.rows[0].available).toBe(false);
			} finally {
				await client.query("rollback");
				expect((await sending).status).toBe(200);
			}
		} finally {
			client.release();
		}
	});
	it("serializes concurrent invoice, link and refund writes and isolates site, provider and mode (#336)", async () => {
		for (let i = 0; i < 10; i++) {
			const { id, pi, link, paid, refund } = subscription(a.siteKey);
			const second = created(fakeRefund({ paymentIntent: pi, amount: 1200 }));
			const replies = await Promise.all(
				[link, paid, refund, link, second, refund].map((e) => send(a, e)),
			);
			expect(replies.map((r) => r.status)).toEqual(Array(6).fill(200));
			expect((await refundsOf(a, id)).map((r) => r.amount)).toEqual([
				1000, 1000,
			]);
			expect(await heldOf(a)).toEqual([]);
			for (const [site, provider, live] of [
				[b, "stripe", false],
				[a, "other", false],
				[a, "stripe", true],
			] as const) {
				expect(
					await revenue.paymentTarget({
						siteId: site.id,
						provider,
						livemode: live,
						paymentObjectId: pi,
					}),
				).toBe(pi);
			}
		}
	});
	it("a second link, even while the first is releasing refunds, returns them to holds and a manual row stays (#336)", async () => {
		for (let i = 0; i < 6; i++) {
			const { id, pi, paid, link, refund } = subscription(a.siteKey);
			const second = {
				type: "invoice_payment.paid",
				object: fakeInvoicePayment({ invoice: "in_other", paymentIntent: pi }),
			};
			await send(a, link);
			await send(a, refund);
			if (i === 0) {
				await send(a, paid);
				expect(await refundsOf(a, id)).toHaveLength(1);
			}
			const result = await Promise.all(
				[paid, second, refund, link].map((e) => send(a, e)),
			);
			expect(result.map((r) => r.status)).toEqual(Array(4).fill(200));
			expect(await refundsOf(a, id)).toEqual([]);
			expect(await heldOf(a)).toEqual([
				{
					reason: "several_payments",
					rows: 1,
					oldest_received_at: NOW.toISOString(),
				},
			]);
			expect(
				(
					await call("POST", "/v1/revenue", money, {
						site: a.siteKey,
						provider: "stripe",
						provider_object_id: refund.object.id,
						type: "refund",
						payment_object_id: id,
						occurred_at: "2026-12-10T11:59:00Z",
						amount_minor: 950,
						currency: "EUR",
						livemode: false,
					})
				).status,
			).toBe(200);
			for (const event of [second, link, refund]) await send(a, event);
			expect(await heldOf(a)).toEqual([]);
			expect(await refundsOf(a, id)).toEqual([
				expect.objectContaining({ amount: 950, amount_scaled: false }),
			]);
		}
	});
	it("stores the invoice attribution on release and keeps an earlier payment's own refund when a late direct payment supersedes the link (#336)", async () => {
		await setStripe(a, {
			account_id_from: "subscription_metadata",
			account_id_key: "account_id",
		});
		const { id, pi, link, paid, refund } = subscription(a.siteKey);
		const invoice = fakeInvoice(
			{
				subscription: "sub_account",
				customer: "cus_account",
				metadata: { mm_site: a.siteKey, account_id: "acct_invoice" },
			},
			{ id },
		);
		paid.object = invoice;
		const second = `${pi}b`;
		const other = created(
			fakeRefund({
				paymentIntent: second,
				amount: 1400,
				created: "2026-12-10T11:59:50Z",
			}),
		);
		refund.object.amount = 1000;
		refund.object.created = Date.parse("2026-12-10T11:59:10Z") / 1000;
		for (const input of [
			paid,
			refund,
			link,
			other,
			{
				type: link.type,
				object: fakeInvoicePayment({ invoice: id, paymentIntent: second }),
			},
		]) {
			expect((await send(a, input)).status).toBe(200);
		}
		const rows = await refundsOf(a, id);
		expect(rows.map((r) => [r.amount, r.attribution_basis])).toEqual([
			[833, "payment"],
			[1167, "payment"],
		]);
		// A repeat naming another intent on the same invoice is a conflict.
		expect(
			(await send(a, created({ ...refund.object, payment_intent: second })))
				.body,
		).toEqual({ result: "conflict" });
		const checkout = completed(
			fakeCheckoutSession({
				payment_intent: pi,
				metadata: { mm_site: a.siteKey },
			}),
		);
		for (const input of [checkout, link, paid, refund])
			expect((await send(a, input)).body).not.toEqual({ result: "conflict" });
		expect((await refundsOf(a, pi)).map((r) => r.amount)).toEqual([833]);
		expect((await refundsOf(a, id)).map((r) => r.amount)).toEqual([1166]);
		expect(await heldOf(a)).toEqual([]);
		await setStripe(a, {});
	});

	it("keeps a linked refund waiting on the invoice's actual figures until a fill (#336)", async () => {
		const { id, paid, link, refund } = subscription(a.siteKey);
		paid.object.total = null;
		for (const event of [paid, link, refund, refund])
			expect((await send(a, event)).status).toBe(200);
		expect(await heldOf(a)).toEqual([
			expect.objectContaining({ reason: "no_figures", rows: 1 }),
		]);
		paid.object.total = 2400;
		expect((await send(a, paid)).body).toEqual({ result: "recorded" });
		expect(await heldOf(a)).toEqual([]);
		expect(await refundsOf(a, id)).toEqual([
			expect.objectContaining({ amount: 1000 }),
		]);
	});

	function resolveMovement(id: unknown, type: string, invoice: string) {
		return call("POST", "/v1/revenue", money, {
			site: a.siteKey,
			provider: "stripe",
			provider_object_id: id,
			type,
			payment_object_id: invoice,
			occurred_at: "2026-12-10T11:59:00Z",
			amount_minor: 950,
			currency: "EUR",
			livemode: false,
		});
	}

	const blockedWriters = async (client: PoolClient) =>
		(
			await client.query(
				`select count(distinct pid)::int as n from pg_locks
						where not granted and pid in (
							select pid from pg_locks where database = (
								select oid from pg_database where datname = current_database()
							)
						)`,
			)
		).rows[0].n;
	it.each(["refund", "refund_reversed"])(
		"keeps a reversal pair intact when a manual %s names the second invoice during rehold (#338)",
		async (type) => {
			const { id, pi, link, paid, refund } = subscription(a.siteKey);
			const failed = {
				type: "refund.failed",
				object: { ...refund.object, status: "failed" },
			};
			// A different intent remains on the original invoice, so rescaling
			// must lock it after the first pair has moved back onto hold.
			const remaining = fakeRefund({ paymentIntent: `${pi}r`, amount: 600 });
			const remainingLink = {
				type: link.type,
				object: fakeInvoicePayment({ invoice: id, paymentIntent: `${pi}r` }),
			};
			for (const input of [
				link,
				paid,
				failed,
				remainingLink,
				created(remaining),
			])
				expect((await send(a, input)).status).toBe(200);
			expect(await refundsOf(a, id)).toHaveLength(3);
			const second = `in_second_${type}`;
			const client = await scratch().pool.connect();
			try {
				await client.query("begin");
				await client.query(
					"select 1 from revenue_events where site_id=$1 and provider_object_id=$2 for update",
					[a.id, remaining.id],
				);
				const reholding = send(a, {
					type: link.type,
					object: fakeInvoicePayment({ invoice: second, paymentIntent: pi }),
				});
				await expect
					.poll(() => blockedWriters(client), { timeout: 5000 })
					.toBe(1);
				const manual = resolveMovement(refund.object.id, type, second);
				await expect
					.poll(() => blockedWriters(client), { timeout: 5000 })
					.toBe(2);
				await client.query("commit");
				expect((await reholding).status).toBe(200);
				expect((await manual).status).toBe(409);
			} finally {
				await client.query("rollback");
				client.release();
			}
			expect(await refundsOf(a, second)).toEqual([]);
			expect(await heldOf(a)).toEqual([
				expect.objectContaining({ reason: "several_payments", rows: 2 }),
			]);
			await send(
				a,
				completed(
					fakeCheckoutSession({
						payment_intent: pi,
						metadata: { mm_site: a.siteKey },
					}),
				),
			);
			expect((await refundsOf(a, pi)).map((row) => row.amount)).toEqual([
				1000, 1000,
			]);
			expect(await heldOf(a)).toEqual([]);
		},
	);
	it.each(["refund", "dispute", "dispute_reversed"] as const)(
		"never recreates a hold when a %s retry overlaps manual resolution (#336)",
		async (type) => {
			const { id, pi, link, paid, refund } = subscription(a.siteKey);
			const dispute = fakeDispute({ paymentIntent: pi });
			const event =
				type === "refund"
					? refund
					: type === "dispute"
						? { type: "charge.dispute.funds_withdrawn", object: dispute }
						: {
								type: "charge.dispute.funds_reinstated",
								object: { ...dispute, status: "won" },
							};
			const other = {
				type: "invoice_payment.paid",
				object: fakeInvoicePayment({
					invoice: "in_ambiguous",
					paymentIntent: pi,
				}),
			};
			for (const input of [link, other, paid]) await send(a, input);
			expect((await send(a, event)).body).toEqual({ result: "held" });
			const before = await dropsOf(a);
			// Stop the manual write just before its delete. Without a common
			// movement lock the retry sees no committed money, waits on that
			// same hold, then recreates it as soon as the delete commits.
			const client = await scratch().pool.connect();
			try {
				await client.query("begin");
				await client.query(
					"select 1 from revenue_held_refunds where site_id=$1 and provider_object_id=$2 for update",
					[a.id, event.object.id],
				);
				const manual = resolveMovement(event.object.id, type, id);
				await expect
					.poll(() => blockedWriters(client), { timeout: 5000 })
					.toBe(1);
				const retry = send(a, event);
				await expect
					.poll(() => blockedWriters(client), { timeout: 5000 })
					.toBe(2);
				await client.query("commit");
				expect((await manual).status).toBe(200);
				expect((await retry).body).toEqual({ result: "conflict" });
			} finally {
				await client.query("rollback");
				client.release();
			}
			expect(await heldOf(a)).toEqual([]);
			expect(await refundsOf(a, id)).toEqual([
				expect.objectContaining({ amount: 950, amount_scaled: false }),
			]);
			const after = await dropsOf(a);
			expect(
				(after.revenue_held_refund_stored ?? 0) -
					(before.revenue_held_refund_stored ?? 0),
			).toBe(1);
		},
	);

	it("counts a stale hold removed by a link beside manually stored money once (#336)", async () => {
		const { id, pi, link, paid, refund } = subscription(a.siteKey);
		await send(a, paid);
		expect((await resolveMovement(refund.object.id, "refund", id)).status).toBe(
			200,
		);
		// Model a pre-existing collision left by overlapping deliveries.
		await scratch().pool.query(
			`insert into revenue_held_refunds(site_id,provider,livemode,provider_object_id,type,payment_object_id,occurred_at,received_at,amount_with_tax_minor,currency)
			values ($1,'stripe',false,$2,'refund',$3,$4,$4,1200,'EUR')`,
			[a.id, refund.object.id, pi, NOW],
		);
		const before = await dropsOf(a);
		// Stop the release at the hold. It must own the same movement
		// lock as a manual write before it locks this row.
		const client = await scratch().pool.connect();
		try {
			await client.query("begin");
			await client.query(
				"select 1 from revenue_held_refunds where site_id=$1 and provider_object_id=$2 for update",
				[a.id, refund.object.id],
			);
			const releasing = send(a, link);
			try {
				await expect
					.poll(
						async () =>
							(
								await client.query(
									"select exists(select 1 from pg_locks where not granted and pg_backend_pid()=any(pg_blocking_pids(pid))) as blocked",
								)
							).rows[0].blocked,
						{ timeout: 5000 },
					)
					.toBe(true);
				const result = await client.query(
					"select pg_try_advisory_xact_lock(hashtextextended($1,338)) as available",
					[JSON.stringify([a.id, "stripe", false, refund.object.id])],
				);
				expect(result.rows[0].available).toBe(false);
			} finally {
				await client.query("rollback");
				expect((await releasing).body).toEqual({ result: "counted" });
			}
		} finally {
			client.release();
		}
		expect((await send(a, link)).body).toEqual({ result: "counted" });
		const after = await dropsOf(a);
		expect(
			(after.revenue_held_refund_stored ?? 0) -
				(before.revenue_held_refund_stored ?? 0),
		).toBe(1);
		expect(await refundsOf(a, id)).toEqual([
			expect.objectContaining({ amount: 950, amount_scaled: false }),
		]);
	});

	it("keeps an ambiguous hold if a second link arrives between the foreign check and deletion (#336)", async () => {
		const { id, pi, link, refund } = subscription(a.siteKey);
		await send(a, link);
		await send(a, refund);
		await send(a, {
			type: "invoice_payment.paid",
			object: fakeInvoicePayment({ invoice: "in_another", paymentIntent: pi }),
		});
		const dropped = await revenue.dropHeld({
			siteId: a.id,
			provider: "stripe",
			livemode: false,
			paymentObjectId: pi,
		});
		expect(dropped).toBe(0);
		expect((await resolveMovement(refund.object.id, "refund", id)).status).toBe(
			200,
		);
		expect(await heldOf(a)).toEqual([]);
	});

	it.each([false, true])(
		"locks releases before touching the customer (fill=%s, #336)",
		async (fill) => {
			const { pi, refund } = subscription(a.siteKey);
			const payment = {
				site: a.siteKey,
				provider: "stripe",
				provider_object_id: pi,
				type: "payment",
				occurred_at: "2026-12-10T11:58:00Z",
				amount_minor: 2000,
				currency: "EUR",
				livemode: false,
			};
			if (fill)
				expect((await call("POST", "/v1/revenue", money, payment)).status).toBe(
					200,
				);
			expect((await send(a, refund)).body).toEqual({ result: "held" });
			const client = await scratch().pool.connect();
			try {
				await client.query("begin");
				await client.query(
					"select pg_advisory_xact_lock(hashtextextended($1,338))",
					[JSON.stringify([a.id, "stripe", false, refund.object.id])],
				);
				const writing = call("POST", "/v1/revenue", money, {
					...payment,
					amount_with_tax_minor: 2400,
					customer_ref: "cus_shared",
				});
				try {
					// A manual write can own the movement and need this same
					// customer next. The payment must not already hold it.
					const probe = async () =>
						(
							await client.query(
								`select exists(select 1 from pg_locks c where c.pid=w.pid
						and c.relation='customers'::regclass and c.mode='RowExclusiveLock') as touched
						from pg_locks w where not w.granted and pg_backend_pid()=any(pg_blocking_pids(w.pid))`,
							)
						).rows[0]?.touched;
					await expect.poll(probe, { timeout: 5000 }).toBeDefined();
					expect(await probe()).toBe(false);
				} finally {
					await client.query("rollback");
					expect((await writing).status).toBe(200);
				}
			} finally {
				client.release();
			}
			expect(await heldOf(a)).toEqual([]);
		},
	);
	it.each(orders([0, 1, 2, 3]).map((order) => ({ order })))(
		"replays failed refunds in order $order with duplicates and a late rounding change (#338)",
		async ({ order }) => {
			const { session, pi, refunds } = story(`failed${order.join("")}`);
			if (!refunds[0] || !refunds[1]) throw new Error("missing refund");
			const refund = { ...refunds[1], amount: 1400 };
			const events = [
				completed(session),
				created(refunds[0]),
				created(refund),
				{ type: "refund.failed", object: { ...refund, status: "failed" } },
			];
			for (const index of order) {
				const event = events[index];
				if (!event) throw new Error("missing event");
				for (let copy = 0; copy < 2; copy++) {
					expect((await send(a, event)).body).toEqual({
						result: expect.stringMatching(/^(recorded|held)$/),
					});
				}
			}
			const { rows } = await scratch().pool.query(
				`select type, occurred_at, provider_object_id, amount_minor::int as amount,
					amount_with_tax_minor::int as gross, amount_estimated as estimated
				from revenue_events where site_id = $1 and payment_object_id = $2 order by occurred_at, type`,
				[a.id, pi],
			);
			const pair = {
				occurred_at: new Date("2026-12-10T11:59:20Z"),
				provider_object_id: refunds[1].id,
				amount: 1167,
				gross: 1400,
				estimated: true,
			};
			expect(rows, order.join("")).toEqual([
				expect.objectContaining({ type: "refund", amount: 833 }),
				{ ...pair, type: "refund" },
				{ ...pair, type: "refund_reversed" },
			]);
			expect(await heldOf(a)).toEqual([]);
		},
	);

	it.each(["failed", "canceled"])(
		"reports a %s refund without a success as two movements and no net change (#338)",
		async (status) => {
			const date = status === "failed" ? "2026-09-10" : "2026-09-11";
			const { session, pi } = story(status);
			const refund = fakeRefund({
				paymentIntent: pi,
				amount: 1200,
				created: `${date}T08:00:00Z`,
			});
			const event = {
				type: status === "failed" ? "refund.failed" : "refund.updated",
				object: { ...refund, status },
			};
			const replies = await Promise.all([
				send(a, event),
				send(a, event),
				send(a, {
					...completed(session),
					created: Date.parse("2026-09-09T12:00:00Z") / 1000,
				}),
			]);
			expect(replies.map((r) => r.status)).toEqual([200, 200, 200]);
			const currency = expect.objectContaining({
				currency: "EUR",
				gross_revenue: 0,
				refunds: 1000,
				refunds_reversed: 1000,
				net_revenue: 0,
			});
			for (const route of ["totals", "timeseries", "breakdown"]) {
				const res = await call(
					"POST",
					`/v1/sites/${a.id}/query/revenue/${route}`,
					manage,
					{
						mode: "test",
						range: { from: date, to: date },
						...(route === "breakdown" ? { dimension: "channel" } : {}),
					},
				);
				expect(res.status).toBe(200);
				if (route === "totals")
					expect(res.body.currencies).toContainEqual(currency);
				else
					expect(
						route === "timeseries" ? res.body.points : res.body.unexplained,
					).toContainEqual(
						expect.objectContaining({
							currencies: expect.arrayContaining([currency]),
						}),
					);
			}
		},
	);

	it.each(["refund", "refund_reversed"])(
		"rolls back both movements on a manual %s conflict and protects held pairs (#338)",
		async (type) => {
			for (const manualFirst of [true, false]) {
				const { session, pi } = story("manual");
				const refund = fakeRefund({ paymentIntent: pi, amount: 600 });
				const failed = {
					type: "refund.updated",
					object: { ...refund, status: "failed" },
				};
				const manual = () =>
					call("POST", "/v1/revenue", money, {
						site: a.siteKey,
						provider: "stripe",
						provider_object_id: refund.id,
						type,
						payment_object_id: pi,
						occurred_at: "2026-12-10T11:59:00Z",
						amount_minor: 401,
						currency: "EUR",
						livemode: false,
					});
				if (manualFirst) expect((await manual()).status).toBe(200);
				for (let i = 0; i < 2; i++)
					expect((await send(a, failed)).body).toEqual({
						result: manualFirst ? "conflict" : "held",
					});
				if (!manualFirst) expect((await manual()).status).toBe(409);
				await send(a, completed(session));
				expect((await send(a, failed)).body).toEqual({
					result: manualFirst ? "conflict" : "recorded",
				});
				const rows = await refundsOf(a, pi);
				expect(rows.map((row) => [row.amount, row.amount_scaled])).toEqual(
					manualFirst
						? [[401, false]]
						: [
								[500, true],
								[500, true],
							],
				);
				expect(await heldOf(a)).toEqual([]);
			}
		},
	);

	it.each([true, false])(
		"rejects a changed creation date instead of splitting the pair across periods (held = %s, #338)",
		async (held) => {
			const { session, pi } = story("date");
			const refund = fakeRefund({ paymentIntent: pi });
			if (!held) await send(a, completed(session));
			await send(a, created(refund));
			const failed = {
				type: "refund.failed",
				object: {
					...refund,
					status: "failed",
					created: Number(refund.created) - 86400,
				},
			};
			expect((await send(a, failed)).body).toEqual({ result: "conflict" });
			if (held) await send(a, completed(session));
			expect(await refundsOf(a, pi)).toHaveLength(1);
		},
	);

	it("a foreign payment drops the full pair when the reversal is committing (#338)", async () => {
		const { pi } = story("foreignRace");
		const refund = fakeRefund({ paymentIntent: pi });
		expect((await send(a, created(refund))).body).toEqual({ result: "held" });
		const client = await scratch().pool.connect();
		try {
			await client.query("begin");
			// Pause a terminal write after it has found the earlier debit. A
			// DELETE that waits on only the row sees a pre-reversal snapshot.
			await client.query(
				"select pg_advisory_xact_lock(hashtextextended($1,265))",
				[JSON.stringify([a.id, "stripe", false, pi])],
			);
			await client.query(
				"select 1 from revenue_held_refunds where site_id=$1 and provider_object_id=$2 for update",
				[a.id, refund.id],
			);
			const dropping = revenue.dropHeld({
				siteId: a.id,
				provider: "stripe",
				livemode: false,
				paymentObjectId: pi,
				types: ["refund", "refund_reversed"],
			});
			await expect
				.poll(
					async () =>
						(
							await client.query(
								"select exists(select 1 from pg_stat_activity where pg_backend_pid()=any(pg_blocking_pids(pid))) as blocked",
							)
						).rows[0].blocked,
				)
				.toBe(true);
			await client.query(
				`insert into revenue_held_refunds
            (site_id,provider,livemode,provider_object_id,type,payment_object_id,occurred_at,received_at,amount_with_tax_minor,currency)
            select site_id,provider,livemode,provider_object_id,'refund_reversed',payment_object_id,occurred_at,received_at,amount_with_tax_minor,currency
            from revenue_held_refunds where site_id=$1 and provider_object_id=$2`,
				[a.id, refund.id],
			);
			await client.query("commit");
			expect(await dropping).toBe(1);
		} finally {
			await client.query("rollback");
			client.release();
		}
		expect(await heldOf(a)).toEqual([]);
	});

	it("drops both held movements on another site's checkout (#338)", async () => {
		const before = await dropsOf(b);
		const { session, pi } = story("shared");
		const failed = {
			type: "refund.failed",
			object: { ...fakeRefund({ paymentIntent: pi }), status: "failed" },
		};
		expect((await send(b, failed)).body).toEqual({ result: "held" });
		await send(b, completed(session));
		expect(await heldOf(b)).toEqual([]);
		const after = await dropsOf(b);
		expect(
			(after.stripe_refund_other_site ?? 0) -
				(before.stripe_refund_other_site ?? 0),
		).toBe(1);
		expect((await send(b, failed)).body).toEqual({ result: "counted" });
		expect(await refundsOf(b, pi)).toEqual([]);
	});
});
