import type { DropReason } from "@folkstats/core";
import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { createSecretBox } from "../auth/secret-box.js";
import type { DropSink } from "../drops.js";
import type { PaymentLink } from "../identify.js";
import type { StoredLinkOutcome } from "../identity-links.js";
import type { RevenueRow } from "../store/revenue-store.js";
import type { SitePatch } from "../store/site-store.js";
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
import { mapPaidInvoice } from "./invoice.js";

/**
 * Subscription money through the webhook with the production handlers
 * (#264), without a database. A subscription checkout moves no money and
 * ties its account id and checkout ids to its subscription. Its invoices
 * are the money, keyed on the invoice, one type each from `billing_reason`.
 * Attribution and links on Postgres, in both orders, are in
 * `attribution.itest.ts`.
 */

const NOW = new Date("2026-12-10T12:00:00.000Z");
const VISITOR = "0123456789abcdef0123456789abcdef";
const SESSION = "01234567-89ab-4cde-8f01-23456789abcd";
const IDS = { mm_visitor_id: VISITOR, mm_session_id: SESSION };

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
	const links: PaymentLink[] = [];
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
				fromPayment: async (input: PaymentLink) => {
					links.push(input);
					return "linked" as StoredLinkOutcome;
				},
			} as never,
			now: () => NOW,
		}),
	);
	const send = async (siteId: string, input: FakeEventInput) => {
		const body = serializeEvent(fakeEvent(input));
		const secret = secretOf.get(siteId);
		if (secret === undefined) throw new Error("no such site");
		const path = `/v1/integrations/stripe/${siteId}`;
		return app.request(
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
	};
	const update = (siteId: string, patch: SitePatch) =>
		sites.update(siteId, patch);
	const readAccountFrom = (
		siteId: string,
		from: "checkout_metadata" | "subscription_metadata" | "client_reference_id",
	) =>
		update(siteId, {
			settings: {
				stripe: {
					account_id_from: from,
					account_id_key: from === "client_reference_id" ? null : "account",
					require_site_tag: false,
					products: [],
				},
			},
		});
	return {
		revenue,
		stripeLinks,
		noted,
		links,
		a,
		b,
		send,
		update,
		readAccountFrom,
	};
}

type Setup = Awaited<ReturnType<typeof setup>>;

async function answer(res: Response) {
	expect(res.status).toBe(200);
	return (await res.json()) as { result: string };
}

const reasonsOf = (t: Setup, siteId: string) =>
	t.noted.filter((n) => n.siteId === siteId).map((n) => n.reason);

/** A subscription's checkout session, with the account id and the ids in its metadata. */
const subscriptionCheckout = (
	subscription: string,
	customer: string,
	metadata: Record<string, unknown> = { account: "acct_7", ...IDS },
) =>
	fakeCheckoutSession({
		mode: "subscription",
		payment_intent: null,
		subscription,
		customer,
		invoice: null,
		metadata,
	});

const checkoutEvent = (session: Record<string, unknown>): FakeEventInput => ({
	type: "checkout.session.completed",
	object: session,
});

const paidEvent = (invoice: Record<string, unknown>): FakeEventInput => ({
	type: "invoice.paid",
	object: invoice,
});

/** The fields of the stored rows that say what the money is and who paid. */
const money = (rows: RevenueRow[]) =>
	rows
		.map((row) => ({
			object: row.providerObjectId,
			type: row.type,
			amount: row.amountMinor,
			currency: row.currency,
			customer: row.customerRef,
			subscription: row.subscriptionRef,
			product: row.productRef,
			user: row.userId,
			ids: row.explicitIds ?? null,
			occurredAt: row.occurredAt.toISOString(),
		}))
		.sort((x, y) => (x.object < y.object ? -1 : 1));

describe("a subscription's first payment (#264)", () => {
	it("stores one row for a subscription checkout and its first invoice, with the checkout's account id and ids", async () => {
		const t = await setup();
		await t.readAccountFrom(t.a.id, "checkout_metadata");
		const invoice = fakeInvoice({ subscription: "sub_1", customer: "cus_1" });
		expect(
			await answer(
				await t.send(
					t.a.id,
					checkoutEvent(subscriptionCheckout("sub_1", "cus_1")),
				),
			),
		).toEqual({ result: "counted" });
		expect(t.revenue.rows).toEqual([]);
		expect(await answer(await t.send(t.a.id, paidEvent(invoice)))).toEqual({
			result: "recorded",
		});
		expect(money(t.revenue.rows)).toEqual([
			{
				object: invoice.id,
				type: "payment",
				// 2400 with 400 of tax.
				amount: 2000,
				currency: "EUR",
				customer: "cus_1",
				subscription: "sub_1",
				product: "price_plan",
				user: "acct_7",
				ids: { visitorId: VISITOR, sessionId: SESSION },
				occurredAt: "2026-12-10T11:59:00.000Z",
			},
		]);
		expect(reasonsOf(t, t.a.id)).toEqual(["stripe_subscription_checkout"]);
	});

	it("fills the first invoice stored before its checkout, and never counts the money twice", async () => {
		const t = await setup();
		await t.readAccountFrom(t.a.id, "checkout_metadata");
		const invoice = fakeInvoice({ subscription: "sub_1", customer: "cus_1" });
		await t.send(t.a.id, paidEvent(invoice));
		expect(t.revenue.rows[0]?.userId).toBeNull();
		expect(
			await answer(
				await t.send(
					t.a.id,
					checkoutEvent(subscriptionCheckout("sub_1", "cus_1")),
				),
			),
		).toEqual({ result: "recorded" });
		expect(t.revenue.rows).toHaveLength(1);
		expect(money(t.revenue.rows)[0]).toMatchObject({
			type: "payment",
			amount: 2000,
			user: "acct_7",
			ids: { visitorId: VISITOR, sessionId: SESSION },
		});
	});

	it("reads the account id and the ids from the subscription's metadata on the invoice when the site says so", async () => {
		const t = await setup();
		await t.readAccountFrom(t.a.id, "subscription_metadata");
		await t.send(
			t.a.id,
			paidEvent(
				fakeInvoice({
					subscription: "sub_1",
					customer: "cus_1",
					metadata: { account: "acct_9", ...IDS },
				}),
			),
		);
		expect(money(t.revenue.rows)[0]).toMatchObject({
			user: "acct_9",
			ids: { visitorId: VISITOR, sessionId: SESSION },
		});
	});

	it("never reads a subscription checkout's client_reference_id as an account id, since a pricing table takes it from the page", async () => {
		const t = await setup();
		await t.readAccountFrom(t.a.id, "client_reference_id");
		await t.send(
			t.a.id,
			checkoutEvent(
				fakeCheckoutSession({
					mode: "subscription",
					payment_intent: null,
					subscription: "sub_1",
					customer: "cus_1",
					client_reference_id: "acct_42",
				}),
			),
		);
		await t.send(
			t.a.id,
			paidEvent(fakeInvoice({ subscription: "sub_1", customer: "cus_1" })),
		);
		expect(t.revenue.rows[0]?.userId).toBeNull();
		expect(reasonsOf(t, t.a.id)).toEqual([
			"stripe_subscription_checkout",
			"stripe_user_id_from_page",
		]);
		// A checkout ref of #54 there is still read as the ids.
		const u = await setup();
		await u.send(
			u.a.id,
			checkoutEvent(
				fakeCheckoutSession({
					mode: "subscription",
					payment_intent: null,
					subscription: "sub_2",
					customer: "cus_2",
					client_reference_id: `mm1_${VISITOR}_${SESSION}`,
				}),
			),
		);
		await u.send(
			u.a.id,
			paidEvent(fakeInvoice({ subscription: "sub_2", customer: "cus_2" })),
		);
		expect(u.revenue.rows[0]?.explicitIds).toEqual({
			visitorId: VISITOR,
			sessionId: SESSION,
		});
	});

	it("fills the first invoice when its checkout's link lands between the invoice's write and its second read", async () => {
		const t = await setup();
		const invoice = fakeInvoice({ subscription: "sub_1", customer: "cus_1" });
		let reads = 0;
		const mapping = await mapPaidInvoice(
			{
				id: "evt_1",
				type: "invoice.paid",
				livemode: false,
				created: NOW.getTime() / 1000,
				apiVersion: "2026-11-18.endive",
				object: invoice,
			},
			{
				site: t.a,
				livemode: false,
				settings: {
					account_id_from: "checkout_metadata",
					account_id_key: "account",
					require_site_tag: false,
					products: [],
				},
				lookbackDays: 30,
				now: NOW,
				links: {
					putSubscriptionCheckout: async () => {},
					deleteSubscriptionCheckout: async () => {},
					deleteSubscriptionCheckoutsBefore: async () => 0,
					putOtherPayment: async () => {},
					isOtherPayment: async () => false,
					deleteOtherPayment: async () => {},
					deleteOtherPaymentsBefore: async () => 0,
					getSubscriptionCheckout: async () =>
						++reads === 1
							? null
							: {
									userId: "acct_7",
									explicitIds: { visitorId: VISITOR, sessionId: SESSION },
								},
				},
				revenue: {
					findSubscriptionPayment: async () => null,
					dropHeld: async () => 0,
					paymentTarget: async (key) => key.paymentObjectId,
					linkPayment: async () => 0,
					paymentStored: async () => false,
				},
			},
		);
		expect(mapping.kind).toBe("rows");
		if (mapping.kind !== "rows") return;
		expect(mapping.rows[0]?.userId).toBeNull();
		const fill = (await mapping.afterWrite?.()) ?? [];
		expect(fill).toHaveLength(1);
		expect(fill[0]).toMatchObject({
			providerObjectId: invoice.id,
			type: "payment",
			amountMinor: 2000,
			userId: "acct_7",
			explicitIds: { visitorId: VISITOR, sessionId: SESSION },
		});
	});
});

describe("what the link keeps, and for how long (review of #264)", () => {
	it("deletes the link once the first payment is written with it, in either order, and a replay afterwards changes nothing", async () => {
		for (const order of ["checkout first", "invoice first"] as const) {
			const t = await setup();
			await t.readAccountFrom(t.a.id, "checkout_metadata");
			const checkout = checkoutEvent(subscriptionCheckout("sub_1", "cus_1"));
			const invoice = paidEvent(
				fakeInvoice({ subscription: "sub_1", customer: "cus_1" }),
			);
			const events =
				order === "checkout first" ? [checkout, invoice] : [invoice, checkout];
			for (const input of events) await t.send(t.a.id, input);
			expect(t.stripeLinks.links, order).toEqual([]);
			const before = money(t.revenue.rows);
			expect(before[0], order).toMatchObject({
				user: "acct_7",
				ids: { visitorId: VISITOR, sessionId: SESSION },
			});
			for (const input of [invoice, checkout, invoice, checkout]) {
				expect(
					(await answer(await t.send(t.a.id, input))).result,
					order,
				).not.toBe("conflict");
			}
			expect(money(t.revenue.rows), order).toEqual(before);
			expect(t.stripeLinks.links, order).toEqual([]);
			expect(reasonsOf(t, t.a.id), order).not.toContain("stripe_conflict");
		}
	});

	it("deletes the link when an invoice of its subscription is another site's or another product's", async () => {
		const t = await setup();
		await t.update(t.b.id, {
			settings: {
				stripe: {
					account_id_from: "checkout_metadata",
					account_id_key: "account",
					require_site_tag: false,
					products: ["price_other"],
				},
			},
		});
		await t.send(t.b.id, checkoutEvent(subscriptionCheckout("sub_1", "cus_1")));
		expect(t.stripeLinks.links).toHaveLength(1);
		await t.send(
			t.b.id,
			paidEvent(fakeInvoice({ subscription: "sub_1", customer: "cus_1" })),
		);
		expect(reasonsOf(t, t.b.id)).toContain("stripe_other_product");
		expect(t.stripeLinks.links).toEqual([]);
	});

	it("leaves a lone invoice's own ids off while a checkout could still bring the account, so both orders end the same", async () => {
		const t = await setup();
		await t.readAccountFrom(t.a.id, "checkout_metadata");
		const invoice = fakeInvoice({
			subscription: "sub_1",
			customer: "cus_1",
			metadata: { ...IDS },
		});
		await t.send(t.a.id, paidEvent(invoice));
		expect(money(t.revenue.rows)[0]).toMatchObject({ user: null, ids: null });
		await t.send(t.a.id, checkoutEvent(subscriptionCheckout("sub_1", "cus_1")));
		expect(money(t.revenue.rows)[0]).toMatchObject({
			user: "acct_7",
			ids: { visitorId: VISITOR, sessionId: SESSION },
		});
	});

	it("hands a lone invoice's own ids to the store to hold, and only while it waits for its checkout (#277)", async () => {
		const held = (row: RevenueRow | undefined) =>
			(row as { heldIds?: unknown } | undefined)?.heldIds ?? null;
		const lone = async (
			from: "checkout_metadata" | "subscription_metadata",
			checkoutFirst: boolean,
		) => {
			const t = await setup();
			await t.readAccountFrom(t.a.id, from);
			if (checkoutFirst) {
				await t.send(
					t.a.id,
					checkoutEvent(subscriptionCheckout("sub_1", "cus_1")),
				);
			}
			const invoice = fakeInvoice({
				subscription: "sub_1",
				customer: "cus_1",
				metadata: { ...IDS },
			});
			await t.send(t.a.id, paidEvent(invoice));
			return t.revenue.rows[0];
		};
		// Waiting: the ids are held and not used.
		const waiting = await lone("checkout_metadata", false);
		expect(waiting?.explicitIds ?? null).toBeNull();
		expect(held(waiting)).toEqual({ visitorId: VISITOR, sessionId: SESSION });
		// Not waiting: the ids are used at once, and nothing is held.
		const linked = await lone("checkout_metadata", true);
		expect(linked?.explicitIds).toEqual({
			visitorId: VISITOR,
			sessionId: SESSION,
		});
		expect(held(linked)).toBeNull();
		const own = await lone("subscription_metadata", false);
		expect(own?.explicitIds).toEqual({
			visitorId: VISITOR,
			sessionId: SESSION,
		});
		expect(held(own)).toBeNull();
	});
});

describe("refusals of review of #264", () => {
	it("never reads an account id shaped like a checkout ref, from any source", async () => {
		for (const from of [
			"checkout_metadata",
			"subscription_metadata",
		] as const) {
			const t = await setup();
			await t.readAccountFrom(t.a.id, from);
			const value = `mm1_${VISITOR}_${SESSION}`;
			await t.send(
				t.a.id,
				checkoutEvent(
					subscriptionCheckout("sub_1", "cus_1", { account: value }),
				),
			);
			await t.send(
				t.a.id,
				paidEvent(
					fakeInvoice({
						subscription: "sub_1",
						customer: "cus_1",
						metadata: { account: value },
					}),
				),
			);
			expect(t.revenue.rows[0]?.userId, from).toBeNull();
			expect(reasonsOf(t, t.a.id), from).toContain("stripe_user_id_unusable");
		}
	});

	it("counts a subscription's invoice of another billing reason as money it does not map, not as a broken shape", async () => {
		const t = await setup();
		for (const billingReason of [
			"manual",
			"quote_accept",
			"automatic_pending_invoice_item_invoice",
		]) {
			await t.send(
				t.a.id,
				paidEvent(
					fakeInvoice({
						subscription: "sub_1",
						customer: "cus_1",
						billingReason,
					}),
				),
			);
		}
		expect(t.revenue.rows).toEqual([]);
		expect(reasonsOf(t, t.a.id)).toEqual([
			"stripe_unmapped_invoice_reason",
			"stripe_unmapped_invoice_reason",
			"stripe_unmapped_invoice_reason",
		]);
	});
});

describe("one invoice, one type (#264)", () => {
	it("makes the first invoice a payment and every later one a renewal, from billing_reason alone", async () => {
		const t = await setup();
		const reasons = [
			["subscription_create", "payment"],
			["subscription_cycle", "renewal"],
			["subscription_update", "renewal"],
			["subscription_threshold", "renewal"],
			["subscription", "renewal"],
		] as const;
		const invoices = reasons.map(([billingReason]) =>
			fakeInvoice({ subscription: "sub_1", customer: "cus_1", billingReason }),
		);
		for (const invoice of [...invoices, ...invoices]) {
			await t.send(t.a.id, paidEvent(invoice));
		}
		expect(
			invoices.map(
				(invoice) =>
					t.revenue.rows.find((row) => row.providerObjectId === invoice.id)
						?.type,
			),
		).toEqual(reasons.map(([, type]) => type));
		expect(reasonsOf(t, t.a.id)).toEqual([]);
	});

	it("gives a renewal no account id and no checkout ids, so it inherits from the customer", async () => {
		const t = await setup();
		await t.readAccountFrom(t.a.id, "subscription_metadata");
		await t.send(
			t.a.id,
			paidEvent(
				fakeInvoice({
					subscription: "sub_1",
					customer: "cus_1",
					billingReason: "subscription_cycle",
					metadata: { account: "acct_9", ...IDS },
				}),
			),
		);
		expect(money(t.revenue.rows)[0]).toMatchObject({
			type: "renewal",
			user: null,
			ids: null,
			customer: "cus_1",
			subscription: "sub_1",
		});
	});

	it("stores a trial's zero-amount first invoice, and the first charge later as a renewal", async () => {
		const t = await setup();
		const trial = fakeInvoice(
			{ subscription: "sub_1", customer: "cus_1" },
			{ total: 0, total_excluding_tax: 0, subtotal: 0, amount_paid: 0 },
		);
		const charge = fakeInvoice({
			subscription: "sub_1",
			customer: "cus_1",
			billingReason: "subscription_cycle",
			paidAt: "2026-12-10T11:59:30Z",
		});
		await t.send(t.a.id, paidEvent(trial));
		await t.send(t.a.id, paidEvent(charge));
		expect(
			money(t.revenue.rows)
				.map((row) => [row.type, row.amount])
				.sort(),
		).toEqual([
			["payment", 0],
			["renewal", 2000],
		]);
	});
});

describe("what is not a subscription's money (#264)", () => {
	it("counts a one-off Checkout payment's invoice and stores the payment once, keyed on the payment intent", async () => {
		const t = await setup();
		const session = fakeCheckoutSession({ invoice: "in_oneoff" });
		const invoice = fakeInvoice(
			{ subscription: "sub_x", customer: String(session.customer) },
			{ id: "in_oneoff", billing_reason: "manual", parent: null },
		);
		for (const input of [
			checkoutEvent(session),
			paidEvent(invoice),
			paidEvent(invoice),
			checkoutEvent(session),
		]) {
			await t.send(t.a.id, input);
		}
		expect(money(t.revenue.rows).map((row) => row.object)).toEqual([
			session.payment_intent,
		]);
		expect(reasonsOf(t, t.a.id)).toEqual([
			"stripe_not_subscription_invoice",
			"stripe_not_subscription_invoice",
		]);
	});

	it("counts an invoice whose shape the row cannot take and never answers 500", async () => {
		const t = await setup();
		const odd: Record<string, unknown>[] = [
			{ object: "charge" },
			{ status: "open" },
			{ billing_reason: "upcoming" },
			{ billing_reason: 7 },
			{ status_transitions: { paid_at: null } },
			{ total_excluding_tax: null },
			{ total_excluding_tax: -100 },
			{ currency: "EURO" },
			{ customer: "<b>cus</b>" },
			{ id: "in with spaces" },
			{
				parent: {
					type: "subscription_details",
					subscription_details: { subscription: null, metadata: {} },
				},
			},
			{
				parent: {
					type: "subscription_details",
					subscription_details: { subscription: "sub_1", metadata: "x" },
				},
			},
		];
		for (const change of odd) {
			const res = await t.send(
				t.a.id,
				paidEvent({
					...fakeInvoice({ subscription: "sub_1", customer: "cus_1" }),
					...change,
				}),
			);
			expect(res.status).toBe(200);
		}
		expect(t.revenue.rows).toEqual([]);
		expect(reasonsOf(t, t.a.id)).toEqual(odd.map(() => "stripe_unmappable"));
	});

	it("survives any value in any field of an invoice or a subscription checkout without a 500", async () => {
		const t = await setup();
		const values: unknown[] = [null, true, -1, 1e308, "", "<x>", [], {}];
		const invoice = fakeInvoice({ subscription: "sub_1", customer: "cus_1" });
		for (const field of Object.keys(invoice)) {
			for (const value of values) {
				const res = await t.send(
					t.a.id,
					paidEvent({ ...invoice, [field]: value }),
				);
				expect(res.status).toBe(200);
			}
		}
		const session = subscriptionCheckout("sub_1", "cus_1");
		for (const field of Object.keys(session)) {
			for (const value of values) {
				const res = await t.send(
					t.a.id,
					checkoutEvent({ ...session, [field]: value }),
				);
				expect(res.status).toBe(200);
			}
		}
	});
});

describe("two sites on one Stripe account (#264)", () => {
	it("stores an invoice tagged for one site on that site only, and counts it for the other", async () => {
		const t = await setup();
		const invoice = fakeInvoice({
			subscription: "sub_1",
			customer: "cus_1",
			metadata: { mm_site: t.a.siteKey },
		});
		await t.send(t.a.id, paidEvent(invoice));
		await t.send(t.b.id, paidEvent(invoice));
		expect(t.revenue.rows.map((row) => row.siteId)).toEqual([t.a.id]);
		expect(reasonsOf(t, t.b.id)).toEqual(["stripe_other_site"]);
	});

	it("stores an untagged invoice for the site whose products it holds, and counts it for the other", async () => {
		const t = await setup();
		for (const [site, products] of [
			[t.a, ["prod_plan"]],
			[t.b, ["price_other"]],
		] as const) {
			await t.update(site.id, {
				settings: {
					stripe: {
						account_id_from: "none",
						account_id_key: null,
						require_site_tag: false,
						products: [...products],
					},
				},
			});
		}
		const invoice = fakeInvoice({ subscription: "sub_1", customer: "cus_1" });
		await t.send(t.a.id, paidEvent(invoice));
		await t.send(t.b.id, paidEvent(invoice));
		expect(t.revenue.rows.map((row) => row.siteId)).toEqual([t.a.id]);
		expect(reasonsOf(t, t.b.id)).toEqual(["stripe_other_product"]);
	});

	it("never takes an untagged invoice on a site that requires the tag, whatever products it holds", async () => {
		const t = await setup();
		// The schema refuses this combination. A value stored some other way
		// still never lets untagged money in.
		await t.update(t.a.id, {
			settings: {
				stripe: {
					account_id_from: "none",
					account_id_key: null,
					require_site_tag: true,
					products: ["prod_plan"],
				},
			},
		});
		await t.send(
			t.a.id,
			paidEvent(fakeInvoice({ subscription: "sub_1", customer: "cus_1" })),
		);
		expect(t.revenue.rows).toEqual([]);
		expect(reasonsOf(t, t.a.id)).toEqual(["stripe_untagged"]);
	});

	it("counts a subscription checkout tagged for another site, and keeps no link for it", async () => {
		const t = await setup();
		await t.readAccountFrom(t.b.id, "checkout_metadata");
		await t.send(
			t.b.id,
			checkoutEvent(
				subscriptionCheckout("sub_1", "cus_1", {
					account: "acct_7",
					mm_site: t.a.siteKey,
				}),
			),
		);
		expect(reasonsOf(t, t.b.id)).toEqual(["stripe_other_site"]);
		expect(t.stripeLinks.links).toEqual([]);
	});
});

describe("a subscription's whole life in any order (#264)", () => {
	/** Checkout, a trial, the first charge, two renewals and an update. */
	function life(t: Setup) {
		const checkout = subscriptionCheckout("sub_1", "cus_1");
		const invoices = [
			fakeInvoice(
				{
					subscription: "sub_1",
					customer: "cus_1",
					paidAt: "2026-12-10T10:00:00Z",
				},
				{ total: 0, total_excluding_tax: 0 },
			),
			fakeInvoice({
				subscription: "sub_1",
				customer: "cus_1",
				billingReason: "subscription_cycle",
				paidAt: "2026-12-10T10:30:00Z",
			}),
			fakeInvoice({
				subscription: "sub_1",
				customer: "cus_1",
				billingReason: "subscription_cycle",
				paidAt: "2026-12-10T11:00:00Z",
			}),
			fakeInvoice({
				subscription: "sub_1",
				customer: "cus_1",
				billingReason: "subscription_update",
				paidAt: "2026-12-10T11:30:00Z",
			}),
		];
		void t;
		return [
			checkoutEvent(checkout),
			...invoices.map(paidEvent),
			{ type: "invoice.payment_succeeded", object: invoices[1] ?? {} },
			{
				type: "checkout.session.completed",
				object: fakeCheckoutSession({ invoice: "in_x" }),
			},
		];
	}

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

	it("gives the same rows for every order with duplicates as for one delivery in order", async () => {
		const ordered = await setup();
		await ordered.readAccountFrom(ordered.a.id, "checkout_metadata");
		const events = life(ordered);
		for (const input of events) await ordered.send(ordered.a.id, input);
		const expected = money(ordered.revenue.rows);
		expect(expected.map((row) => row.type).sort()).toEqual([
			"payment",
			"payment",
			"renewal",
			"renewal",
			"renewal",
		]);
		for (const seed of [1, 2, 3, 4, 5]) {
			const replay = await setup();
			await replay.readAccountFrom(replay.a.id, "checkout_metadata");
			for (const input of shuffled([...events, ...events, ...events], seed)) {
				await replay.send(replay.a.id, input);
			}
			expect(money(replay.revenue.rows), `seed ${seed}`).toEqual(expected);
			// A shuffle never makes a conflict.
			expect(reasonsOf(replay, replay.a.id)).not.toContain("stripe_conflict");
		}
	});

	it("accounts for every delivery as a new row, an unchanged row or a counted reason", async () => {
		const t = await setup();
		await t.readAccountFrom(t.a.id, "checkout_metadata");
		const events = life(t);
		const deliveries = [...events, ...events];
		const results: string[] = [];
		for (const input of deliveries) {
			results.push((await answer(await t.send(t.a.id, input))).result);
		}
		const recorded = results.filter((r) => r === "recorded").length;
		const counted = results.filter((r) => r === "counted").length;
		const ignored = results.filter((r) => r === "ignored").length;
		expect(recorded + counted + ignored).toBe(deliveries.length);
		expect(t.revenue.rows).toHaveLength(5);
		// Every counted or ignored answer is one counted reason, and nothing else is.
		expect(reasonsOf(t, t.a.id)).toHaveLength(counted + ignored);
	});
});
