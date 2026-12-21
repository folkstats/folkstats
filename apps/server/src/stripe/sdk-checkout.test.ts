import type { DropReason } from "@folkstats/core";
import { checkoutMetadata } from "@folkstats/node";
import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { createSecretBox } from "../auth/secret-box.js";
import type { DropSink } from "../drops.js";
import type { StoredLinkOutcome } from "../identity-links.js";
import { generateSiteKey } from "../sites/site-key.js";
import { sealStripeSecret } from "../store/stripe-secret-store.js";
import {
	fakeRevenueStore,
	fakeSiteStore,
	fakeStripeLinkStore,
	fakeStripeSecretStore,
	testEncryptionKey,
	testOptions,
} from "../test-helpers.js";
import {
	type FakeEventInput,
	fakeCheckoutSession,
	fakeEvent,
	fakeInvoice,
	newSigningSecret,
	serializeEvent,
	signatureHeader,
} from "../testing/fake-stripe.js";

/**
 * The Node SDK's `checkoutMetadata` (#266) against the Stripe adapter, with
 * the production handlers and no database. Each recipe of
 * `docs/checkout.md` builds its metadata with the helper, puts it where the
 * recipe puts it on a fake Checkout Session or invoice, and sends it through
 * the webhooks of two sites on one Stripe account. What the adapter reads
 * from it is what the helper wrote.
 */

const NOW = new Date("2026-12-10T12:00:00.000Z");
const VISITOR = "0123456789abcdef0123456789abcdef";
const SESSION = "01234567-89ab-4cde-8f01-23456789abcd";
const IDS = { visitorId: VISITOR, sessionId: SESSION };

/** The backend's request, with the ref the page's `ids()` gave in `mm-ids`. */
const pageRequest = (withIds = true) =>
	new Request("https://shop.test/api/checkout", {
		method: "POST",
		headers: withIds ? { "mm-ids": `mm1_${VISITOR}_${SESSION}` } : {},
	});

interface StripeSettings {
	account_id_from?: "none" | "checkout_metadata" | "subscription_metadata";
	account_id_key?: string | null;
	require_site_tag?: boolean;
	products?: string[];
}

async function setup() {
	const sites = fakeSiteStore("extended");
	const secrets = fakeStripeSecretStore();
	const revenue = fakeRevenueStore();
	const stripeLinks = fakeStripeLinkStore();
	const encryptionKey = testEncryptionKey();
	const box = createSecretBox(encryptionKey);
	const noted: { siteId: string | null; reason: DropReason }[] = [];
	const drops: DropSink = {
		note: (siteId, reason) => noted.push({ siteId, reason }),
	};
	const base = { timeZone: "UTC", baseCurrency: "USD", settings: {} };
	const a = await sites.create({
		...base,
		slug: "a",
		name: "A",
		hostnames: ["a.test"],
	});
	const b = await sites.create({
		...base,
		slug: "b",
		name: "B",
		hostnames: ["b.test"],
	});
	const secretOf = new Map<string, string>();
	for (const site of [a, b]) {
		const secret = newSigningSecret();
		secretOf.set(site.id, secret);
		await secrets.put(
			site.id,
			false,
			sealStripeSecret(box, site.id, false, secret),
			NOW,
		);
	}
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			sites,
			encryptionKey,
			revenue,
			stripeLinks,
			drops,
			stripeSecrets: secrets,
			identifier: {
				fromPayment: async () => "linked" as StoredLinkOutcome,
			} as never,
			now: () => NOW,
		}),
	);
	/** A signed delivery of an event to a site's endpoint, and its result. */
	const send = async (siteId: string, input: FakeEventInput) => {
		const body = serializeEvent(fakeEvent(input));
		const secret = secretOf.get(siteId);
		if (secret === undefined) throw new Error("no such site");
		const path = `/v1/integrations/stripe/${siteId}`;
		const res = await app.request(
			path,
			{
				method: "POST",
				headers: {
					host: "127.0.0.1",
					"content-type": "application/json; charset=utf-8",
					"stripe-signature": signatureHeader(body, [secret], { at: NOW }),
				},
				body,
			},
			{
				incoming: { url: path, socket: { remoteAddress: "127.0.0.1" } },
				outgoing: {},
			},
		);
		expect(res.status).toBe(200);
		return ((await res.json()) as { result: string }).result;
	};
	const stripe = (siteId: string, settings: StripeSettings) =>
		sites.update(siteId, {
			settings: {
				stripe: {
					account_id_from: "none",
					account_id_key: null,
					require_site_tag: false,
					products: [],
					...settings,
				},
			},
		});
	// Site b shares the Stripe account and requires the tag, as the docs
	// tell every site but at most one to.
	await stripe(b.id, { require_site_tag: true });
	const reasonsOf = (siteId: string) =>
		noted.filter((n) => n.siteId === siteId).map((n) => n.reason);
	const rows = () =>
		revenue.rows.map((row) => ({
			site: row.siteId,
			type: row.type,
			user: row.userId,
			ids: row.explicitIds ?? null,
		}));
	return { a, b, send, stripe, reasonsOf, rows, stripeLinks };
}

const completed = (session: Record<string, unknown>): FakeEventInput => ({
	type: "checkout.session.completed",
	object: session,
});

const paid = (invoice: Record<string, unknown>): FakeEventInput => ({
	type: "invoice.paid",
	object: invoice,
});

describe("the one-off recipe with checkoutMetadata (#266)", () => {
	it("stores the checkout on the site it names, with its ids, and the other site counts it", async () => {
		const t = await setup();
		// A site that names its products takes a one-off checkout only when
		// it is tagged, since a checkout carries no lines.
		await t.stripe(t.a.id, { products: ["prod_plan"] });
		const metadata = checkoutMetadata(pageRequest(), { site: t.a.siteKey });
		const session = fakeCheckoutSession({ metadata });
		expect(await t.send(t.a.id, completed(session))).toBe("recorded");
		expect(await t.send(t.b.id, completed(session))).toBe("counted");
		expect(t.rows()).toEqual([
			{ site: t.a.id, type: "payment", user: null, ids: IDS },
		]);
		expect(t.reasonsOf(t.b.id)).toEqual(["stripe_other_site"]);
	});

	it("stores the tagged checkout with no ids when the page sent none", async () => {
		const t = await setup();
		const metadata = checkoutMetadata(pageRequest(false), {
			site: t.b.siteKey,
		});
		expect(metadata).toEqual({ mm_site: t.b.siteKey });
		const session = fakeCheckoutSession({ metadata });
		expect(await t.send(t.b.id, completed(session))).toBe("recorded");
		expect(t.rows()).toEqual([
			{ site: t.b.id, type: "payment", user: null, ids: null },
		]);
	});

	it("without a site key leaves the checkout untagged, which a site that requires the tag counts", async () => {
		const t = await setup();
		const metadata = checkoutMetadata(pageRequest(), { site: "" });
		const session = fakeCheckoutSession({ metadata });
		expect(await t.send(t.b.id, completed(session))).toBe("counted");
		expect(t.reasonsOf(t.b.id)).toEqual(["stripe_untagged"]);
		// The site at the default takes it as its own, with its ids.
		expect(await t.send(t.a.id, completed(session))).toBe("recorded");
		expect(t.rows()).toEqual([
			{ site: t.a.id, type: "payment", user: null, ids: IDS },
		]);
	});
});

describe("the subscription recipe with checkoutMetadata (#266)", () => {
	/** The recipe's metadata, the helper's with the site's own account id. */
	const recipe = (site: string, withIds = true) => ({
		...checkoutMetadata(pageRequest(withIds), { site }),
		account: "acct_7",
	});
	const checkout = (metadata: Record<string, string>) =>
		fakeCheckoutSession({
			mode: "subscription",
			payment_intent: null,
			subscription: "sub_1",
			customer: "cus_1",
			metadata,
		});
	// `subscription_data.metadata` becomes the subscription's metadata, which
	// each invoice carries as `parent.subscription_details.metadata`.
	const invoice = (metadata: Record<string, string>) =>
		fakeInvoice({ subscription: "sub_1", customer: "cus_1", metadata });

	it("reads the account id and the ids from the invoice alone with subscription_metadata", async () => {
		const t = await setup();
		await t.stripe(t.a.id, {
			account_id_from: "subscription_metadata",
			account_id_key: "account",
		});
		await t.stripe(t.b.id, {
			account_id_from: "subscription_metadata",
			account_id_key: "account",
			require_site_tag: true,
		});
		const first = invoice(recipe(t.a.siteKey));
		expect(await t.send(t.a.id, paid(first))).toBe("recorded");
		expect(await t.send(t.b.id, paid(first))).toBe("counted");
		expect(t.rows()).toEqual([
			{ site: t.a.id, type: "payment", user: "acct_7", ids: IDS },
		]);
		expect(t.reasonsOf(t.b.id)).toEqual(["stripe_other_site"]);
	});

	it("reads the account id from the checkout with checkout_metadata, and the other site keeps no link", async () => {
		const t = await setup();
		await t.stripe(t.a.id, {
			account_id_from: "checkout_metadata",
			account_id_key: "account",
		});
		const metadata = recipe(t.a.siteKey);
		const session = checkout(metadata);
		const first = invoice(metadata);
		expect(await t.send(t.a.id, completed(session))).toBe("counted");
		expect(await t.send(t.b.id, completed(session))).toBe("counted");
		expect(await t.send(t.a.id, paid(first))).toBe("recorded");
		expect(await t.send(t.b.id, paid(first))).toBe("counted");
		expect(t.rows()).toEqual([
			{ site: t.a.id, type: "payment", user: "acct_7", ids: IDS },
		]);
		expect(t.reasonsOf(t.a.id)).toEqual(["stripe_subscription_checkout"]);
		expect(t.reasonsOf(t.b.id)).toEqual([
			"stripe_other_site",
			"stripe_other_site",
		]);
		expect(t.stripeLinks.links).toEqual([]);
	});

	it("stores the first payment with the account id and no ids when the page sent none", async () => {
		const t = await setup();
		await t.stripe(t.b.id, {
			account_id_from: "subscription_metadata",
			account_id_key: "account",
			require_site_tag: true,
		});
		const metadata = recipe(t.b.siteKey, false);
		expect(metadata).toEqual({ mm_site: t.b.siteKey, account: "acct_7" });
		expect(await t.send(t.b.id, paid(invoice(metadata)))).toBe("recorded");
		expect(t.rows()).toEqual([
			{ site: t.b.id, type: "payment", user: "acct_7", ids: null },
		]);
	});
});

describe("the SDK's copy of the site key's form (#266)", () => {
	it("tags with every site key the server makes, exactly as it is", () => {
		for (let i = 0; i < 200; i++) {
			const site = generateSiteKey();
			expect(checkoutMetadata("", { site })).toEqual({ mm_site: site });
		}
	});
});
