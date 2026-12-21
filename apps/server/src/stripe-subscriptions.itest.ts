import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { createSecretBox } from "./auth/secret-box.js";
import { runMigrations } from "./db/migrate.js";
import { createDropCounter, type DropCounter } from "./drops.js";
import { stripeLinkJobs } from "./jobs/schedules.js";
import { PgDropStore } from "./store/pg-drop-store.js";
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
	fakeEvent,
	fakeInvoice,
	newSigningSecret,
	serializeEvent,
	signatureHeader,
} from "./testing/fake-stripe.js";
import { useScratchDatabase } from "./testing/scratch.js";

/**
 * Subscription money of #264 from the fake Stripe, over HTTP on loopback, to
 * the stored rows, links and counts on a real database. The `stripe` setting
 * is set through the site route, so the webhook reads what the API and
 * `apply` wrote. Attribution in both orders is in `attribution.itest.ts`.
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
let manage: { authorization: string };
const encryptionKey = testEncryptionKey();
const box = createSecretBox(encryptionKey);
const aSecret = newSigningSecret();
const bSecret = newSigningSecret();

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
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			owners: new PgOwnerStore(scratch().pool),
			keys,
			sites,
			encryptionKey,
			revenue,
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
	const secret = site.id === a.id ? aSecret : bSecret;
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

const paid = (object: Record<string, unknown>): FakeEventInput => ({
	type: "invoice.paid",
	object,
});

describe("the stripe setting for subscriptions through the site route (#264)", () => {
	it("takes subscription metadata with a key and a list of products, and reads them back", async () => {
		const set = await setStripe(a, {
			account_id_from: "subscription_metadata",
			account_id_key: "account",
			products: ["prod_plan", "price_gold"],
		});
		expect(set.status).toBe(200);
		expect(set.body.settings?.stripe).toEqual({
			account_id_from: "subscription_metadata",
			account_id_key: "account",
			require_site_tag: false,
			products: ["prod_plan", "price_gold"],
		});
		const refused = await setStripe(a, {
			products: ["<b>"],
		});
		expect(refused.status).toBe(400);
	});
});

describe("subscription money on Postgres (#264)", () => {
	it("stores each invoice once for the site its product names, one type each, and deletes the link once it is used", async () => {
		await setStripe(a, {
			account_id_from: "checkout_metadata",
			account_id_key: "account",
			products: ["prod_plan"],
		});
		await setStripe(b, { products: ["prod_other"] });
		const checkout = fakeCheckoutSession({
			mode: "subscription",
			payment_intent: null,
			subscription: "sub_pg_1",
			customer: "cus_pg_1",
			metadata: { account: "acct_1" },
		});
		const first = fakeInvoice(
			{ subscription: "sub_pg_1", customer: "cus_pg_1" },
			{ id: "in_pg_first" },
		);
		const renewal = fakeInvoice(
			{
				subscription: "sub_pg_1",
				customer: "cus_pg_1",
				billingReason: "subscription_cycle",
			},
			{ id: "in_pg_renewal" },
		);
		const oneOff = fakeCheckoutSession({
			payment_intent: "pi_pg_oneoff",
			invoice: "in_pg_oneoff",
			metadata: { mm_site: a.siteKey },
		});
		const oneOffInvoice = fakeInvoice(
			{ subscription: "sub_none", customer: "cus_pg_2" },
			{ id: "in_pg_oneoff", billing_reason: "manual", parent: null },
		);
		// The invoice first, then its checkout, everything twice, to both sites.
		const events = [
			paid(first),
			completed(checkout),
			paid(renewal),
			completed(oneOff),
			paid(oneOffInvoice),
		];
		for (const input of [...events, ...events]) {
			for (const site of [a, b]) {
				expect((await send(site, input)).status).toBe(200);
			}
		}
		const { rows } = await scratch().pool.query(
			`select provider_object_id, type, amount_minor, subscription_ref, user_id
			from revenue_events where site_id = $1 order by provider_object_id`,
			[a.id],
		);
		expect(rows).toEqual([
			{
				provider_object_id: "in_pg_first",
				type: "payment",
				amount_minor: "2000",
				subscription_ref: "sub_pg_1",
				user_id: "acct_1",
			},
			{
				provider_object_id: "in_pg_renewal",
				type: "renewal",
				amount_minor: "2000",
				subscription_ref: "sub_pg_1",
				user_id: null,
			},
			{
				provider_object_id: "pi_pg_oneoff",
				type: "payment",
				amount_minor: "2000",
				subscription_ref: null,
				user_id: null,
			},
		]);
		expect(await rowsOf(b)).toEqual([]);
		const links = await scratch().pool.query(
			"select site_id, subscription_ref, user_id, visitor_id, session_id from stripe_subscription_checkouts",
		);
		// Site a's link was deleted once its first payment held it, and site
		// b's checkout said nothing to keep.
		expect(links.rows).toEqual([]);
		// The invoice came first, so the checkout filled it and counted nothing.
		expect(await dropsOf(a)).toEqual({
			stripe_not_subscription_invoice: 2,
		});
		expect(await dropsOf(b)).toEqual({
			stripe_other_product: 4,
			stripe_other_site: 2,
			stripe_not_subscription_invoice: 2,
			stripe_subscription_checkout: 2,
		});
	});
});

describe("the links of subscriptions on Postgres (review of #264)", () => {
	it("keeps the first link, and the expiry deletes only the links older than its bound", async () => {
		const links = new PgStripeLinkStore(scratch().pool);
		// 30 days before NOW, past the 21 days of the expiry.
		const old = new Date("2026-11-10T00:00:00Z");
		await links.putSubscriptionCheckout(
			a.id,
			false,
			"sub_old",
			{ userId: "acct_old", explicitIds: null },
			old,
		);
		await links.putSubscriptionCheckout(
			a.id,
			false,
			"sub_new",
			{ userId: "acct_new", explicitIds: null },
			NOW,
		);
		// A second link for one subscription changes nothing.
		await links.putSubscriptionCheckout(
			a.id,
			false,
			"sub_new",
			{ userId: "acct_other", explicitIds: null },
			NOW,
		);
		expect(await links.getSubscriptionCheckout(a.id, false, "sub_new")).toEqual(
			{
				userId: "acct_new",
				explicitIds: null,
			},
		);
		const [job] = stripeLinkJobs({ links });
		await job?.run({ now: NOW });
		await job?.run({ now: NOW });
		expect(
			await links.getSubscriptionCheckout(a.id, false, "sub_old"),
		).toBeNull();
		expect(
			await links.getSubscriptionCheckout(a.id, false, "sub_new"),
		).not.toBeNull();
		await links.deleteSubscriptionCheckout(a.id, false, "sub_new");
		expect(
			await links.getSubscriptionCheckout(a.id, false, "sub_new"),
		).toBeNull();
	});
});
