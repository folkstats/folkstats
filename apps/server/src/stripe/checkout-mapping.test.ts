import { readFileSync } from "node:fs";
import type { DropReason } from "@folkstats/core";
import { describe, expect, it, vi } from "vitest";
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
	fakeDispute,
	fakeEvent,
	fakeInvoice,
	fakeInvoicePayment,
	fakeRefund,
	newSigningSecret,
	serializeEvent,
	signatureHeader,
} from "../testing/fake-stripe.js";
import { STRIPE_HANDLERS, type StripeHandlers } from "./handlers.js";

/**
 * One-off checkout money through the webhook with the production handlers
 * (#36, the first slice), without a database. Every event of a type the
 * table takes becomes a row, changes nothing because the row is stored, or
 * is counted under a reason a person can read. The same on Postgres, with
 * attribution and links, is in `stripe-mapping.itest.ts` and
 * `attribution.itest.ts`.
 */

const NOW = new Date("2026-12-10T12:00:00.000Z");
const VISITOR = "0123456789abcdef0123456789abcdef";
const SESSION = "01234567-89ab-4cde-8f01-23456789abcd";

async function setup(
	options: { handlers?: StripeHandlers; live?: boolean } = {},
) {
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
	// One Stripe account serves both sites, and each has its own endpoint and secret.
	const secretOf = new Map<string, { test: string; live: string }>();
	for (const site of [a, b]) {
		const test = newSigningSecret();
		const live = newSigningSecret();
		secretOf.set(site.id, { test, live });
		await secrets.put(
			site.id,
			false,
			sealStripeSecret(box, site.id, false, test),
			NOW,
		);
		await secrets.put(
			site.id,
			true,
			sealStripeSecret(box, site.id, true, live),
			NOW,
		);
	}
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			sites,
			encryptionKey,
			revenue,
			drops,
			stripeSecrets: secrets,
			stripeLinks,
			...(options.handlers === undefined
				? {}
				: { stripeHandlers: options.handlers }),
			identifier: {
				fromPayment: async (input: PaymentLink) => {
					links.push(input);
					return "linked" as StoredLinkOutcome;
				},
			} as never,
			now: () => NOW,
		}),
	);
	/** A signed delivery of an event to a site's endpoint, as Stripe makes it. */
	const send = async (siteId: string, input: FakeEventInput) => {
		const body = serializeEvent(fakeEvent(input));
		const pair = secretOf.get(siteId);
		if (pair === undefined) throw new Error("no such site");
		const secret = input.livemode === true ? pair.live : pair.test;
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
	return { sites, revenue, stripeLinks, noted, links, a, b, send, update };
}

type Setup = Awaited<ReturnType<typeof setup>>;

const completed = (
	session: Record<string, unknown>,
	extra: Partial<FakeEventInput> = {},
): FakeEventInput => ({
	type: "checkout.session.completed",
	object: session,
	...extra,
});

async function answer(res: Response) {
	expect(res.status).toBe(200);
	return (await res.json()) as { result: string };
}

/** The reasons noted for a site, in order. */
const reasonsOf = (t: Setup, siteId: string) =>
	t.noted.filter((n) => n.siteId === siteId).map((n) => n.reason);

/** The fields of the stored rows that say what the money is. */
const money = (rows: RevenueRow[]) =>
	rows
		.map((row) => ({
			site: row.siteId,
			object: row.providerObjectId,
			type: row.type,
			amount: row.amountMinor,
			withTax: row.amountWithTaxMinor,
			estimated: row.amountEstimated,
			payment: row.paymentObjectId,
			currency: row.currency,
			livemode: row.livemode,
			customer: row.customerRef,
			user: row.userId,
			occurredAt: row.occurredAt.toISOString(),
		}))
		.sort((x, y) =>
			x.object === y.object
				? x.type < y.type
					? -1
					: 1
				: x.object < y.object
					? -1
					: 1,
		);

describe("one-off checkout money (#36)", () => {
	it("stores a paid one-off checkout as one payment keyed on its payment intent, without tax, in capitals", async () => {
		const t = await setup();
		const session = fakeCheckoutSession();
		const res = await t.send(t.a.id, completed(session));
		expect(await answer(res)).toEqual({ result: "recorded" });
		expect(t.revenue.rows).toHaveLength(1);
		expect(t.revenue.rows[0]).toMatchObject({
			siteId: t.a.id,
			provider: "stripe",
			providerObjectId: session.payment_intent,
			type: "payment",
			paymentObjectId: null,
			// 2400 with 400 of tax, and the total kept for its refunds (#265).
			amountMinor: 2000,
			amountWithTaxMinor: 2400,
			amountEstimated: false,
			currency: "EUR",
			livemode: false,
			customerRef: session.customer,
			subscriptionRef: null,
			productRef: null,
			userId: null,
			occurredAt: new Date("2026-12-10T12:00:00Z"),
			receivedAt: NOW,
		});
		expect(reasonsOf(t, t.a.id)).toEqual([]);
	});

	it("stores nothing but the neutral row's fields, so no email or name of the session reaches the store", async () => {
		const t = await setup();
		await t.send(t.a.id, completed(fakeCheckoutSession()));
		const stored = JSON.stringify(t.revenue.rows);
		expect(stored).not.toContain("jenny");
		expect(stored).not.toContain("Jenny");
		expect(stored).not.toContain("cs_test_");
		expect(Object.keys(t.revenue.rows[0] ?? {}).sort()).toEqual(
			[
				"amountEstimated",
				"amountMinor",
				"amountScaled",
				"amountWithTaxMinor",
				"attribution",
				"currency",
				"customerRef",
				"explicitIds",
				"id",
				"livemode",
				"occurredAt",
				"paymentKnown",
				"paymentObjectId",
				"productRef",
				"provider",
				"providerObjectId",
				"receivedAt",
				"sessionId",
				"settledAmountMinor",
				"settledCurrency",
				"siteId",
				"subscriptionRef",
				"type",
				"userId",
			].sort(),
		);
	});

	it("writes a delayed payment only when the money is paid, and once whichever event carries it", async () => {
		const t = await setup();
		const unpaid = fakeCheckoutSession({ payment_status: "unpaid" });
		expect(await answer(await t.send(t.a.id, completed(unpaid)))).toEqual({
			result: "counted",
		});
		expect(t.revenue.rows).toEqual([]);
		expect(reasonsOf(t, t.a.id)).toEqual(["stripe_unpaid"]);
		const paid = { ...unpaid, payment_status: "paid" };
		const later = {
			type: "checkout.session.async_payment_succeeded",
			object: paid,
			created: Date.parse("2026-12-10T11:59:00Z") / 1000,
		};
		expect(await answer(await t.send(t.a.id, later))).toEqual({
			result: "recorded",
		});
		// A retry, and the completed event sent again, change nothing.
		await t.send(t.a.id, later);
		await t.send(t.a.id, completed(unpaid));
		expect(money(t.revenue.rows)).toEqual([
			expect.objectContaining({
				object: unpaid.payment_intent,
				amount: 2000,
				occurredAt: "2026-12-10T11:59:00.000Z",
			}),
		]);
	});

	it("counts a delayed payment that failed and writes nothing", async () => {
		const t = await setup();
		const res = await t.send(t.a.id, {
			type: "checkout.session.async_payment_failed",
			object: fakeCheckoutSession({ payment_status: "unpaid" }),
		});
		expect(await answer(res)).toEqual({ result: "counted" });
		expect(t.revenue.rows).toEqual([]);
		expect(reasonsOf(t, t.a.id)).toEqual(["stripe_payment_failed"]);
	});

	it("never counts a subscription checkout as money, so its first invoice is not counted twice", async () => {
		const t = await setup();
		const res = await t.send(
			t.a.id,
			completed(
				fakeCheckoutSession({
					mode: "subscription",
					payment_intent: null,
					subscription: "sub_1",
					invoice: "in_1",
				}),
			),
		);
		expect(await answer(res)).toEqual({ result: "counted" });
		expect(t.revenue.rows).toEqual([]);
		expect(reasonsOf(t, t.a.id)).toEqual(["stripe_subscription_checkout"]);
	});

	it("counts a setup checkout and a checkout that needed no payment as no money", async () => {
		const t = await setup();
		await t.send(
			t.a.id,
			completed(
				fakeCheckoutSession({
					mode: "setup",
					payment_intent: null,
					payment_status: "no_payment_required",
				}),
			),
		);
		await t.send(
			t.a.id,
			completed(
				fakeCheckoutSession({
					payment_intent: null,
					payment_status: "no_payment_required",
					amount_total: 0,
				}),
			),
		);
		expect(t.revenue.rows).toEqual([]);
		expect(reasonsOf(t, t.a.id)).toEqual([
			"stripe_no_money",
			"stripe_no_money",
		]);
	});

	it("puts a test-mode event on the test side and a live event on the live side", async () => {
		const t = await setup();
		await t.send(t.a.id, completed(fakeCheckoutSession()));
		await t.send(
			t.a.id,
			completed(fakeCheckoutSession({ livemode: true }), { livemode: true }),
		);
		expect(t.revenue.rows.map((row) => row.livemode).sort()).toEqual([
			false,
			true,
		]);
		expect(await t.revenue.list(t.a.id, { livemode: true })).toHaveLength(1);
		expect(await t.revenue.list(t.a.id, { livemode: false })).toHaveLength(1);
	});
});

describe("where the account id is read (#36)", () => {
	it("reads none when the site has not chosen, even when the session holds one", async () => {
		const t = await setup();
		await t.send(
			t.a.id,
			completed(
				fakeCheckoutSession({
					client_reference_id: "acct_42",
					metadata: { account: "acct_43" },
				}),
			),
		);
		expect(t.revenue.rows[0]?.userId).toBeNull();
	});

	it("reads client_reference_id when the site says so", async () => {
		const t = await setup();
		await t.update(t.a.id, {
			settings: {
				stripe: {
					account_id_from: "client_reference_id",
					account_id_key: null,
					require_site_tag: false,
					products: [],
				},
			},
		});
		await t.send(
			t.a.id,
			completed(fakeCheckoutSession({ client_reference_id: "acct_42" })),
		);
		expect(t.revenue.rows[0]?.userId).toBe("acct_42");
	});

	it("never reads an account id from the client_reference_id of a Payment Link, whose URL anyone with the link can set", async () => {
		const t = await setup();
		await t.update(t.a.id, {
			settings: {
				stripe: {
					account_id_from: "client_reference_id",
					account_id_key: null,
					require_site_tag: false,
					products: [],
				},
			},
		});
		const res = await t.send(
			t.a.id,
			completed(
				fakeCheckoutSession({
					client_reference_id: "acct_42",
					payment_link: "plink_1",
				}),
			),
		);
		expect(await answer(res)).toEqual({ result: "recorded" });
		expect(t.revenue.rows[0]?.userId).toBeNull();
		expect(reasonsOf(t, t.a.id)).toEqual(["stripe_user_id_from_link"]);
		// A ref of #54 on a Payment Link is still read as the checkout ids,
		// which count only when they name a stored session (#18).
		await t.send(
			t.a.id,
			completed(
				fakeCheckoutSession({
					client_reference_id: `mm1_${VISITOR}_${SESSION}`,
					payment_link: "plink_1",
				}),
			),
		);
		expect(t.revenue.rows[1]?.explicitIds).toEqual({
			visitorId: VISITOR,
			sessionId: SESSION,
		});
	});

	it("reads a checkout metadata key when the site says so", async () => {
		const t = await setup();
		await t.update(t.a.id, {
			settings: {
				stripe: {
					account_id_from: "checkout_metadata",
					account_id_key: "account",
					require_site_tag: false,
					products: [],
				},
			},
		});
		await t.send(
			t.a.id,
			completed(
				fakeCheckoutSession({
					client_reference_id: "acct_42",
					metadata: { account: "acct_43" },
				}),
			),
		);
		expect(t.revenue.rows[0]?.userId).toBe("acct_43");
	});

	it("reads a checkout ref in client_reference_id as the checkout ids and never as an account", async () => {
		const t = await setup();
		await t.update(t.a.id, {
			settings: {
				stripe: {
					account_id_from: "client_reference_id",
					account_id_key: null,
					require_site_tag: false,
					products: [],
				},
			},
		});
		await t.send(
			t.a.id,
			completed(
				fakeCheckoutSession({
					client_reference_id: `mm1_${VISITOR}_${SESSION}`,
				}),
			),
		);
		expect(t.revenue.rows[0]).toMatchObject({
			userId: null,
			explicitIds: { visitorId: VISITOR, sessionId: SESSION },
		});
	});

	it("reads the checkout ids from metadata, and leaves off and notes ids it cannot use", async () => {
		const t = await setup();
		await t.send(
			t.a.id,
			completed(
				fakeCheckoutSession({
					metadata: { mm_visitor_id: VISITOR, mm_session_id: SESSION },
				}),
			),
		);
		await t.send(
			t.a.id,
			completed(
				fakeCheckoutSession({
					metadata: { mm_visitor_id: "not hex", mm_session_id: SESSION },
				}),
			),
		);
		expect(t.revenue.rows.map((row) => row.explicitIds)).toEqual([
			{ visitorId: VISITOR, sessionId: SESSION },
			null,
		]);
		expect(reasonsOf(t, t.a.id)).toEqual(["stripe_checkout_ids_unusable"]);
	});

	it("never reads a value with the prefix of a checkout ref as an account id, and notes a malformed ref", async () => {
		const t = await setup();
		await t.update(t.a.id, {
			settings: {
				stripe: {
					account_id_from: "client_reference_id",
					account_id_key: null,
					require_site_tag: false,
					products: [],
				},
			},
		});
		const malformed = "mm1_0123456789abcdef0123456789abcdef_not-a-uuid";
		for (const reference of [
			malformed,
			`mm1_${VISITOR}_${SESSION}`,
			"acct_42",
		]) {
			await t.send(
				t.a.id,
				completed(fakeCheckoutSession({ client_reference_id: reference })),
			);
		}
		expect(t.revenue.rows.map((row) => [row.userId, row.explicitIds])).toEqual([
			[null, null],
			[null, { visitorId: VISITOR, sessionId: SESSION }],
			["acct_42", null],
		]);
		expect(reasonsOf(t, t.a.id)).toEqual(["stripe_checkout_ids_unusable"]);
	});

	it("treats a ref in capitals or with spaces around it as a ref, and a ref inside a longer value as an account id", async () => {
		const t = await setup();
		await t.update(t.a.id, {
			settings: {
				stripe: {
					account_id_from: "client_reference_id",
					account_id_key: null,
					require_site_tag: false,
					products: [],
				},
			},
		});
		for (const reference of [
			`MM1_${VISITOR}_${SESSION}`,
			` mm1_${VISITOR}_${SESSION}`,
			// Nothing tells this from a real account id, so it is one.
			`order-7 mm1_${VISITOR}_${SESSION}`,
		]) {
			await t.send(
				t.a.id,
				completed(fakeCheckoutSession({ client_reference_id: reference })),
			);
		}
		expect(t.revenue.rows.map((row) => row.userId)).toEqual([
			null,
			null,
			`order-7 mm1_${VISITOR}_${SESSION}`,
		]);
		expect(reasonsOf(t, t.a.id)).toEqual([
			"stripe_checkout_ids_unusable",
			"stripe_checkout_ids_unusable",
		]);
	});

	it("notes a malformed checkout ref whatever the site reads its account id from", async () => {
		const t = await setup();
		await t.send(
			t.a.id,
			completed(fakeCheckoutSession({ client_reference_id: "mm1_not_a_ref" })),
		);
		expect(t.revenue.rows[0]?.explicitIds).toBeNull();
		expect(reasonsOf(t, t.a.id)).toEqual(["stripe_checkout_ids_unusable"]);
	});

	it("counts a note only beside a delivery that stored or found its row, never beside a conflict", async () => {
		const t = await setup();
		await t.update(t.a.id, {
			settings: {
				stripe: {
					account_id_from: "checkout_metadata",
					account_id_key: "account",
					require_site_tag: false,
					products: [],
				},
			},
		});
		const session = fakeCheckoutSession({ metadata: { account: "a\u0007b" } });
		await t.send(t.a.id, completed(session));
		// The same payment intent with another amount contradicts the stored row.
		await t.send(t.a.id, completed({ ...session, amount_total: 9999 }));
		// A currency the row cannot take stores nothing, so it notes nothing.
		await t.send(
			t.a.id,
			completed({ ...session, payment_intent: "pi_other", currency: "ugx" }),
		);
		expect(t.revenue.rows).toHaveLength(1);
		expect(reasonsOf(t, t.a.id)).toEqual([
			"stripe_user_id_unusable",
			"stripe_conflict",
			"stripe_currency_unclear",
		]);
	});

	it("stores the money without an account id it cannot use, and notes it", async () => {
		const t = await setup();
		await t.update(t.a.id, {
			settings: {
				stripe: {
					account_id_from: "checkout_metadata",
					account_id_key: "account",
					require_site_tag: false,
					products: [],
				},
			},
		});
		const res = await t.send(
			t.a.id,
			completed(fakeCheckoutSession({ metadata: { account: "a\u0007b" } })),
		);
		expect(await answer(res)).toEqual({ result: "recorded" });
		expect(t.revenue.rows).toHaveLength(1);
		expect(t.revenue.rows[0]?.userId).toBeNull();
		expect(reasonsOf(t, t.a.id)).toEqual(["stripe_user_id_unusable"]);
	});
});

describe("two sites on one Stripe account (#36)", () => {
	it("writes a checkout tagged for one site for that site only, and counts it for the other", async () => {
		const t = await setup();
		const session = fakeCheckoutSession({
			metadata: { mm_site: t.a.siteKey },
		});
		// Both endpoints receive every event of the account.
		await t.send(t.a.id, completed(session));
		await t.send(t.b.id, completed(session));
		expect(t.revenue.rows.map((row) => row.siteId)).toEqual([t.a.id]);
		expect(reasonsOf(t, t.b.id)).toEqual(["stripe_other_site"]);
	});

	it("counts an untagged checkout for a site that requires the tag, and stores it for a site that does not", async () => {
		const t = await setup();
		await t.update(t.b.id, {
			settings: {
				stripe: {
					account_id_from: "none",
					account_id_key: null,
					require_site_tag: true,
					products: [],
				},
			},
		});
		const session = fakeCheckoutSession();
		await t.send(t.a.id, completed(session));
		await t.send(t.b.id, completed(session));
		expect(t.revenue.rows.map((row) => row.siteId)).toEqual([t.a.id]);
		expect(reasonsOf(t, t.b.id)).toEqual(["stripe_untagged"]);
	});

	it("reads an empty tag as no tag, as Stripe's metadata does", async () => {
		const t = await setup();
		await t.send(
			t.a.id,
			completed(fakeCheckoutSession({ metadata: { mm_site: "" } })),
		);
		expect(t.revenue.rows.map((row) => row.siteId)).toEqual([t.a.id]);
		expect(reasonsOf(t, t.a.id)).toEqual([]);
	});

	it("never writes for the site a tag names when another site's endpoint received it", async () => {
		const t = await setup();
		// Sent only to b's endpoint, tagged for a. The tag chooses, it never grants.
		await t.send(
			t.b.id,
			completed(fakeCheckoutSession({ metadata: { mm_site: t.a.siteKey } })),
		);
		expect(t.revenue.rows).toEqual([]);
		expect(reasonsOf(t, t.b.id)).toEqual(["stripe_other_site"]);
		expect(reasonsOf(t, t.a.id)).toEqual([]);
	});
});

describe("what Stripe gets back (#36)", () => {
	it("counts a shape the row cannot take and never answers 500", async () => {
		const t = await setup();
		const odd: Record<string, unknown>[] = [
			{ object: "payment_intent" },
			{ metadata: "x" },
			{ mode: "nonsense" },
			{ payment_status: "maybe" },
			{ payment_intent: null },
			{ payment_intent: "pi with spaces" },
			{ payment_intent: { id: "pi_expanded" } },
			{ amount_total: null },
			{ amount_total: -1 },
			{ amount_total: 1.5 },
			{ amount_total: 2 ** 60 },
			{ total_details: null },
			{ total_details: { amount_tax: 5000 } },
			{ currency: "EURO" },
			{ currency: 7 },
			{ customer: "<b>cus</b>" },
			{ customer: { id: "cus_expanded" } },
		];
		for (const change of odd) {
			const res = await t.send(
				t.a.id,
				completed({ ...fakeCheckoutSession(), ...change }),
			);
			expect(res.status).toBe(200);
		}
		expect(t.revenue.rows).toEqual([]);
		expect(reasonsOf(t, t.a.id)).toEqual(odd.map(() => "stripe_unmappable"));
	});

	it("counts a currency whose amount Stripe does not write clearly, and stores the rest in the row's unit", async () => {
		const t = await setup();
		const cases: [string, number, number | null][] = [
			["usd", 1999, 1999],
			["jpy", 500, 500],
			["huf", 104500, 104500],
			// Stripe writes ISK with two decimals that are always 00.
			["isk", 50000, 500],
			["isk", 50050, null],
			// Stripe lists UGX as zero-decimal and also as written with two decimals.
			["ugx", 50000, null],
			// Stripe writes MGA with no decimals, and ISO 4217 gives it two.
			["mga", 5000, null],
			// Stripe documents no three-decimal currencies.
			["kwd", 5000, null],
			["xau", 5000, null],
		];
		for (const [currency, amount] of cases) {
			await t.send(
				t.a.id,
				completed(
					fakeCheckoutSession({
						currency,
						amount_total: amount,
						total_details: { amount_tax: 0 },
					}),
				),
			);
		}
		expect(
			t.revenue.rows.map((row) => [row.currency, row.amountMinor]),
		).toEqual(
			cases
				.filter(([, , stored]) => stored !== null)
				.map(([currency, , stored]) => [currency.toUpperCase(), stored]),
		);
		expect(reasonsOf(t, t.a.id)).toEqual(
			cases
				.filter(([, , stored]) => stored === null)
				.map(() => "stripe_currency_unclear"),
		);
	});

	it("survives any value in any field of a handled event without a 500", async () => {
		const t = await setup();
		const values: unknown[] = [
			null,
			true,
			0,
			-1,
			1e308,
			"",
			"x".repeat(5000),
			"<script>",
			[],
			{},
			{ nested: { deeper: [1, 2] } },
		];
		const types = [
			"checkout.session.completed",
			"checkout.session.async_payment_succeeded",
			"checkout.session.async_payment_failed",
		];
		const fields = Object.keys(fakeCheckoutSession());
		for (const type of types) {
			for (const field of fields) {
				for (const value of values) {
					const res = await t.send(t.a.id, {
						type,
						object: { ...fakeCheckoutSession(), [field]: value },
					});
					expect(res.status).toBe(200);
				}
			}
		}
	});

	it("counts a handler's empty list of rows, so no event goes without an outcome", async () => {
		const t = await setup({
			handlers: { "fake.nothing": () => ({ kind: "rows", rows: [] }) },
		});
		const res = await t.send(t.a.id, { type: "fake.nothing", object: {} });
		expect(await answer(res)).toEqual({ result: "counted" });
		expect(reasonsOf(t, t.a.id)).toEqual(["stripe_unmappable"]);
	});

	it("counts a row the database would refuse before it is written, whatever handler made it", async () => {
		const handlers: StripeHandlers = {
			"fake.bad": () => ({
				kind: "rows",
				rows: [
					{
						providerObjectId: "pi_1",
						type: "payment",
						paymentObjectId: null,
						occurredAt: new Date("2026-12-10T12:00:00Z"),
						amountMinor: 100,
						// Lower case, as Stripe writes it. The table takes capitals only.
						currency: "usd",
						settledAmountMinor: null,
						settledCurrency: null,
						customerRef: null,
						subscriptionRef: null,
						productRef: null,
						userId: null,
					},
				],
			}),
			"fake.later": () => ({
				kind: "rows",
				rows: [
					{
						providerObjectId: "pi_2",
						type: "payment",
						paymentObjectId: null,
						// Further ahead of the clock than a revenue event may be.
						occurredAt: new Date("2026-12-10T13:00:00Z"),
						amountMinor: 100,
						currency: "USD",
						settledAmountMinor: null,
						settledCurrency: null,
						customerRef: null,
						subscriptionRef: null,
						productRef: null,
						userId: null,
					},
				],
			}),
		};
		const t = await setup({ handlers });
		for (const type of ["fake.bad", "fake.later"]) {
			const res = await t.send(t.a.id, { type, object: {} });
			expect(await answer(res)).toEqual({ result: "counted" });
		}
		expect(t.revenue.rows).toEqual([]);
		expect(reasonsOf(t, t.a.id)).toEqual([
			"stripe_unmappable",
			"stripe_unmappable",
		]);
	});
});

describe("refunds of one-off payments (#265)", () => {
	/** A paid one-off checkout of 2400 with 400 of tax, stored for site A. */
	async function paid(t: Setup, overrides: Record<string, unknown> = {}) {
		const session = fakeCheckoutSession(overrides);
		expect(await answer(await t.send(t.a.id, completed(session)))).toEqual({
			result: "recorded",
		});
		return session.payment_intent as string;
	}

	const created = (refund: Record<string, unknown>): FakeEventInput => ({
		type: "refund.created",
		object: refund,
	});

	const refundsOf = (t: Setup) =>
		t.revenue.rows
			.filter((row) => row.type === "refund")
			.sort((x, y) => x.occurredAt.getTime() - y.occurredAt.getTime());

	it("stores two partial refunds as two rows that sum to the payment without tax", async () => {
		const t = await setup();
		const pi = await paid(t);
		for (const [amount, at] of [
			[1000, "2026-12-10T11:59:10Z"],
			[1400, "2026-12-10T11:59:20Z"],
		] as const) {
			const res = await t.send(
				t.a.id,
				created(fakeRefund({ paymentIntent: pi, amount, created: at })),
			);
			expect(await answer(res)).toEqual({ result: "recorded" });
		}
		const rows = refundsOf(t);
		expect(rows).toHaveLength(2);
		expect(rows.map((row) => row.amountMinor)).toEqual([833, 1167]);
		expect(rows.reduce((sum, row) => sum + row.amountMinor, 0)).toBe(2000);
		expect(rows.map((row) => row.amountWithTaxMinor)).toEqual([1000, 1400]);
		for (const row of rows) {
			expect(row).toMatchObject({
				provider: "stripe",
				type: "refund",
				paymentObjectId: pi,
				currency: "EUR",
				amountScaled: true,
				amountEstimated: true,
				customerRef: null,
				userId: null,
				productRef: null,
			});
		}
		expect(reasonsOf(t, t.a.id)).toEqual([]);
	});

	it("stores a full refund as exactly the payment without tax, not estimated", async () => {
		const t = await setup();
		const pi = await paid(t);
		await t.send(t.a.id, created(fakeRefund({ paymentIntent: pi })));
		expect(refundsOf(t)).toEqual([
			expect.objectContaining({
				amountMinor: 2000,
				amountWithTaxMinor: 2400,
				amountEstimated: false,
				occurredAt: new Date("2026-12-10T12:00:00Z"),
			}),
		]);
	});

	it("gives the same rows when the later refund arrives first", async () => {
		const t = await setup();
		const pi = await paid(t);
		const early = fakeRefund({
			paymentIntent: pi,
			amount: 1000,
			created: "2026-12-10T11:59:10Z",
		});
		const late = fakeRefund({
			paymentIntent: pi,
			amount: 1400,
			created: "2026-12-10T11:59:20Z",
		});
		await t.send(t.a.id, created(late));
		await t.send(t.a.id, created(early));
		expect(
			refundsOf(t).map((row) => [row.providerObjectId, row.amountMinor]),
		).toEqual([
			[early.id, 833],
			[late.id, 1167],
		]);
	});

	it("holds a refund that arrives before its payment, and stores it when the payment comes", async () => {
		const t = await setup();
		const session = fakeCheckoutSession();
		const pi = session.payment_intent as string;
		const refund = fakeRefund({ paymentIntent: pi, amount: 1200 });
		expect(await answer(await t.send(t.a.id, created(refund)))).toEqual({
			result: "held",
		});
		// A repeat while it waits is held again and changes nothing.
		expect(await answer(await t.send(t.a.id, created(refund)))).toEqual({
			result: "held",
		});
		expect(t.revenue.rows).toEqual([]);
		expect(await t.revenue.countHeld(t.a.id, false)).toEqual([
			{ reason: "no_payment", rows: 1, oldestReceivedAt: NOW },
		]);
		await t.send(t.a.id, completed(session));
		expect(await t.revenue.countHeld(t.a.id, false)).toEqual([]);
		expect(refundsOf(t)).toEqual([
			expect.objectContaining({
				providerObjectId: refund.id,
				amountMinor: 1000,
				amountWithTaxMinor: 1200,
				amountEstimated: true,
			}),
		]);
		// The refund stored now is a repeat of nothing, and a replay finds it.
		expect(await answer(await t.send(t.a.id, created(refund)))).toEqual({
			result: "recorded",
		});
		expect(refundsOf(t)).toHaveLength(1);
	});

	it.each(["failed", "canceled"])(
		"holds a %s pair until payment and ignores stale success (#338)",
		async (status) => {
			const t = await setup();
			const session = fakeCheckoutSession();
			const refund = fakeRefund({
				paymentIntent: session.payment_intent as string,
				amount: 1400,
			});
			const failed = { type: "refund.updated", object: { ...refund, status } };
			for (const event of [created(refund), failed, failed, created(refund)]) {
				expect(await answer(await t.send(t.a.id, event))).toEqual({
					result: "held",
				});
			}
			expect(t.revenue.held).toHaveLength(2);
			await t.send(t.a.id, completed(session));
			expect(
				t.revenue.rows
					.filter((row) => row.providerObjectId === refund.id)
					.map((row) => [row.type, row.amountMinor]),
			).toEqual([
				["refund", 1166],
				["refund_reversed", 1166],
			]);
		},
	);

	it("writes nothing for a refund that has not succeeded, and counts it", async () => {
		const t = await setup();
		const pi = await paid(t);
		const refund = fakeRefund({ paymentIntent: pi });
		for (const status of ["pending", "requires_action"]) {
			const res = await t.send(t.a.id, {
				type: "refund.updated",
				object: { ...refund, status },
			});
			expect(await answer(res)).toEqual({ result: "counted" });
		}
		expect(refundsOf(t)).toEqual([]);
		expect(reasonsOf(t, t.a.id)).toEqual([
			"stripe_refund_not_succeeded",
			"stripe_refund_not_succeeded",
		]);
		await t.send(t.a.id, created(refund));
		await t.send(t.a.id, {
			type: "refund.updated",
			object: { ...refund, status: "requires_action" },
		});
		await t.send(t.a.id, { type: "refund.updated", object: refund });
		expect(
			t.revenue.rows.filter((row) => row.providerObjectId === refund.id),
		).toHaveLength(1);
		expect(refundsOf(t)).toHaveLength(1);
	});

	it("counts a failed refund once when a foreign checkout removes its pair (#338)", async () => {
		const t = await setup();
		const session = fakeCheckoutSession({ metadata: { mm_site: t.b.siteKey } });
		const refund = fakeRefund(
			{ paymentIntent: session.payment_intent as string },
			{ status: "failed" },
		);
		await t.send(t.a.id, { type: "refund.failed", object: refund });
		await t.send(t.a.id, completed(session));
		expect(t.revenue.held).toEqual([]);
		expect(reasonsOf(t, t.a.id)).toEqual([
			"stripe_other_site",
			"stripe_refund_other_site",
		]);
	});
	it("ignores and counts a refund of another site's payment on a shared account, in both orders", async () => {
		const t = await setup();
		// Site B's checkout reaches site A's endpoint too.
		const theirs = fakeCheckoutSession({ metadata: { mm_site: t.b.siteKey } });
		const pi = theirs.payment_intent as string;
		await t.send(t.a.id, completed(theirs));
		expect(
			await answer(
				await t.send(t.a.id, created(fakeRefund({ paymentIntent: pi }))),
			),
		).toEqual({ result: "counted" });
		// The other order. The refund waits, and the checkout ends the wait.
		const later = fakeCheckoutSession({ metadata: { mm_site: t.b.siteKey } });
		const refund = fakeRefund({
			paymentIntent: later.payment_intent as string,
		});
		expect(await answer(await t.send(t.a.id, created(refund)))).toEqual({
			result: "held",
		});
		await t.send(t.a.id, completed(later));
		expect(t.revenue.rows).toEqual([]);
		expect(await t.revenue.countHeld(t.a.id, false)).toEqual([]);
		expect(reasonsOf(t, t.a.id)).toEqual([
			"stripe_other_site",
			"stripe_refund_other_site",
			"stripe_other_site",
			"stripe_refund_other_site",
		]);
		// A replay of the refund is counted again, never held again.
		expect(await answer(await t.send(t.a.id, created(refund)))).toEqual({
			result: "counted",
		});
	});

	it("holds a refund in another currency than its payment's, and never converts it", async () => {
		const t = await setup();
		const pi = await paid(t);
		const res = await t.send(
			t.a.id,
			created(fakeRefund({ paymentIntent: pi }, { currency: "usd" })),
		);
		expect(await answer(res)).toEqual({ result: "held" });
		expect(refundsOf(t)).toEqual([]);
		expect(await t.revenue.countHeld(t.a.id, false)).toEqual([
			{ reason: "currency_differs", rows: 1, oldestReceivedAt: NOW },
		]);
	});

	it("counts a refund that names no payment intent, or is not a refund", async () => {
		const t = await setup();
		await t.send(t.a.id, created(fakeRefund({ paymentIntent: null })));
		await t.send(t.a.id, created({ object: "charge", id: "ch_1" }));
		await t.send(
			t.a.id,
			created(fakeRefund({ paymentIntent: "pi_1" }, { amount: -5 })),
		);
		expect(t.revenue.rows).toEqual([]);
		expect(reasonsOf(t, t.a.id)).toEqual([
			"stripe_unmappable",
			"stripe_unmappable",
			"stripe_unmappable",
		]);
	});

	it("stores none of a refund's free text", async () => {
		const t = await setup();
		const pi = await paid(t);
		await t.send(t.a.id, created(fakeRefund({ paymentIntent: pi })));
		const stored = JSON.stringify(t.revenue.rows);
		expect(stored).not.toContain("Jenny");
		expect(stored).not.toContain("requested_by_customer");
		expect(stored).not.toContain("ch_");
	});
});

describe("refunds of subscription payments (#336)", () => {
	/** A first invoice of 2400 with 400 of tax for site A, its link and a refund of 1200. */
	function story(options: { tag?: string } = {}) {
		const invoice = fakeInvoice({
			subscription: "sub_paid",
			customer: "cus_sub",
			...(options.tag === undefined
				? {}
				: { metadata: { mm_site: options.tag } }),
		});
		const pi = `pi_${(invoice.id as string).slice(3)}`;
		const refund = fakeRefund({ paymentIntent: pi, amount: 1200 });
		return {
			invoice,
			pi,
			refund,
			paid: { type: "invoice.paid", object: invoice } as FakeEventInput,
			link: {
				type: "invoice_payment.paid",
				object: fakeInvoicePayment({
					invoice: invoice.id as string,
					paymentIntent: pi,
				}),
			} as FakeEventInput,
			refunded: { type: "refund.created", object: refund } as FakeEventInput,
		};
	}

	/** Every order of a list. */
	function orders<T>(items: T[]): T[][] {
		if (items.length <= 1) return [items];
		return items.flatMap((item, i) =>
			orders([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [
				item,
				...rest,
			]),
		);
	}

	const refundsOf = (t: Setup) =>
		t.revenue.rows.filter((row) => row.type === "refund");

	it("nets a failed subscription refund on one invoice in all orders with stale success (#338)", async () => {
		for (const order of orders([0, 1, 2, 3])) {
			const t = await setup();
			const { paid, link, refunded, refund, invoice } = story();
			const failure = {
				type: "refund.failed",
				object: { ...refund, status: "failed" },
			};
			const events = [paid, link, refunded, failure];
			for (const index of [...order, 3, 2]) {
				const event = events[index];
				if (!event) throw new Error("missing event");
				expect(await answer(await t.send(t.a.id, event))).not.toEqual({
					result: "conflict",
				});
			}
			expect(t.revenue.held).toEqual([]);
			expect(
				t.revenue.rows
					.filter((row) => row.providerObjectId === refund.id)
					.map((row) => [row.type, row.paymentObjectId, row.amountMinor]),
			).toEqual([
				["refund", invoice.id, 1000],
				["refund_reversed", invoice.id, 1000],
			]);
		}
	});

	it("maps invoice_payment.paid with the production table, and never answers it ignored", async () => {
		const t = await setup();
		const { link } = story();
		expect(await answer(await t.send(t.a.id, link))).toEqual({
			result: "counted",
		});
		expect(reasonsOf(t, t.a.id)).toEqual(["stripe_invoice_payment"]);
	});

	it("stores a refund of a subscription payment once on its invoice, scaled by the invoice's figures, in every order with duplicates", async () => {
		for (const order of orders(["paid", "link", "refunded"] as const)) {
			const t = await setup();
			const s = story();
			for (const name of [...order, ...order]) {
				expect((await t.send(t.a.id, s[name])).status).toBe(200);
			}
			expect(await t.revenue.countHeld(t.a.id, false), order.join()).toEqual(
				[],
			);
			expect(refundsOf(t), order.join()).toEqual([
				expect.objectContaining({
					providerObjectId: s.refund.id,
					paymentObjectId: s.invoice.id,
					amountMinor: 1000,
					amountWithTaxMinor: 1200,
					amountScaled: true,
					amountEstimated: true,
				}),
			]);
			expect(t.revenue.rows).toHaveLength(2);
		}
	});

	it("holds a refund whose link has not come as no_payment, where an operator sees it, and the link releases it", async () => {
		const t = await setup();
		const s = story();
		expect(await answer(await t.send(t.a.id, s.paid))).toEqual({
			result: "recorded",
		});
		expect(await answer(await t.send(t.a.id, s.refunded))).toEqual({
			result: "held",
		});
		expect(await t.revenue.countHeld(t.a.id, false)).toEqual([
			{ reason: "no_payment", rows: 1, oldestReceivedAt: NOW },
		]);
		expect(await answer(await t.send(t.a.id, s.link))).toEqual({
			result: "counted",
		});
		expect(await t.revenue.countHeld(t.a.id, false)).toEqual([]);
		expect(refundsOf(t)).toEqual([
			expect.objectContaining({
				paymentObjectId: s.invoice.id,
				amountMinor: 1000,
			}),
		]);
		// A repeat of the refund now finds its row on the invoice.
		expect(await answer(await t.send(t.a.id, s.refunded))).toEqual({
			result: "recorded",
		});
		expect(refundsOf(t)).toHaveLength(1);
	});

	it("puts the refunds of two payments of one invoice on the invoice's row, and they sum to its amount without tax", async () => {
		const t = await setup();
		const s = story();
		const second = `${s.pi}b`;
		await t.send(t.a.id, s.paid);
		for (const [pi, amount] of [
			[s.pi, 1000],
			[second, 1400],
		] as const) {
			await t.send(t.a.id, {
				type: "invoice_payment.paid",
				object: fakeInvoicePayment(
					{ invoice: s.invoice.id as string, paymentIntent: pi, amount },
					{ is_default: pi === s.pi },
				),
			});
		}
		for (const [pi, amount, at] of [
			[second, 1400, "2026-12-10T12:00:20Z"],
			[s.pi, 1000, "2026-12-10T12:00:10Z"],
		] as const) {
			await t.send(t.a.id, {
				type: "refund.created",
				object: fakeRefund({ paymentIntent: pi, amount, created: at }),
			});
		}
		const rows = refundsOf(t).sort(
			(x, y) => x.occurredAt.getTime() - y.occurredAt.getTime(),
		);
		expect(rows.map((row) => [row.paymentObjectId, row.amountMinor])).toEqual([
			[s.invoice.id, 833],
			[s.invoice.id, 1167],
		]);
		expect(rows.every((row) => row.amountEstimated)).toBe(true);
	});

	it("holds a refund of a payment intent that paid two invoices, and never puts it on one", async () => {
		const t = await setup();
		const s = story();
		const other = story();
		await t.send(t.a.id, s.paid);
		await t.send(t.a.id, other.paid);
		for (const invoice of [s.invoice, other.invoice]) {
			await t.send(t.a.id, {
				type: "invoice_payment.paid",
				object: fakeInvoicePayment({
					invoice: invoice.id as string,
					paymentIntent: s.pi,
					amount: 1200,
				}),
			});
		}
		expect(await answer(await t.send(t.a.id, s.refunded))).toEqual({
			result: "held",
		});
		expect(refundsOf(t)).toEqual([]);
		expect(await t.revenue.countHeld(t.a.id, false)).toEqual([
			{ reason: "several_payments", rows: 1, oldestReceivedAt: NOW },
		]);
	});

	it("returns a released refund to a hold if a second invoice is linked later", async () => {
		for (const order of orders(["paid", "link", "refunded"] as const)) {
			const t = await setup();
			const s = story();
			for (const name of order) await t.send(t.a.id, s[name]);
			expect(refundsOf(t)).toHaveLength(1);
			const second = {
				type: "invoice_payment.paid",
				object: fakeInvoicePayment({
					invoice: "in_second",
					paymentIntent: s.pi,
				}),
			};
			for (const event of [second, s.refunded, s.paid, s.link, second])
				await t.send(t.a.id, event);
			expect(refundsOf(t)).toEqual([]);
			expect(await t.revenue.countHeld(t.a.id, false)).toEqual([
				{ reason: "several_payments", rows: 1, oldestReceivedAt: NOW },
			]);
		}
	});
	it("ignores and counts a refund of another site's subscription payment on a shared account, in every order", async () => {
		for (const order of orders(["paid", "link", "refunded"] as const)) {
			const t = await setup();
			const s = story({ tag: t.b.siteKey });
			for (const pass of [1, 2]) {
				for (const name of order)
					expect((await t.send(t.a.id, s[name])).status).toBe(200);
				expect(t.revenue.rows, order.join()).toEqual([]);
				expect(await t.revenue.countHeld(t.a.id, false), order.join()).toEqual(
					[],
				);
				expect(
					reasonsOf(t, t.a.id).filter((r) => r === "stripe_refund_other_site"),
					order.join(),
				).toHaveLength(pass);
			}
			// A replay of the refund is counted again, never held again.
			expect(await answer(await t.send(t.a.id, s.refunded))).toEqual({
				result: "counted",
			});
		}
	});

	it("keeps a one-off payment's refund on its payment intent when a link names an invoice that is not stored", async () => {
		for (const order of orders(["checkout", "link", "refunded"] as const)) {
			const t = await setup();
			const session = fakeCheckoutSession();
			const pi = session.payment_intent as string;
			const refund = fakeRefund({ paymentIntent: pi, amount: 1200 });
			const events = {
				checkout: completed(session),
				// The invoice a one-off checkout with invoice creation makes,
				// which is counted and never stored.
				link: {
					type: "invoice_payment.paid",
					object: fakeInvoicePayment({
						invoice: "in_oneoff",
						paymentIntent: pi,
					}),
				},
				refunded: { type: "refund.created", object: refund },
			};
			for (const name of order) await t.send(t.a.id, events[name]);
			expect(await t.revenue.countHeld(t.a.id, false), order.join()).toEqual(
				[],
			);
			expect(refundsOf(t), order.join()).toEqual([
				expect.objectContaining({ paymentObjectId: pi, amountMinor: 1000 }),
			]);
		}
	});

	it("clears untagged and other-product invoices and respects a later settings change (#336)", async () => {
		for (const setting of [
			{ require_site_tag: true },
			{ products: ["other"] },
		]) {
			const t = await setup();
			const s = story();
			await t.update(t.a.id, {
				settings: { stripe: { ...t.a.settings.stripe, ...setting } },
			});
			for (const input of [s.refunded, s.link, s.paid])
				await t.send(t.a.id, input);
			expect(await t.revenue.countHeld(t.a.id, false)).toEqual([]);
			expect(reasonsOf(t, t.a.id)).toContain("stripe_refund_other_site");
			await t.update(t.a.id, { settings: { stripe: t.b.settings.stripe } });
			for (const input of [s.paid, s.refunded]) await t.send(t.a.id, input);
			expect(refundsOf(t)).toHaveLength(1);
		}
	});
	it("counts an InvoicePayment that is not paid, not by a payment intent, or not one at all, and links nothing", async () => {
		const t = await setup();
		const s = story();
		const link = s.link.object;
		await t.send(t.a.id, s.paid);
		await t.send(t.a.id, s.refunded);
		for (const object of [
			{ ...link, status: "open" },
			{ ...link, payment: { type: "charge", charge: "ch_1" } },
			{
				...link,
				payment: { type: "payment_record", payment_record: "pr_1" },
			},
			{ ...link, payment: { type: "payment_intent", payment_intent: null } },
			{ ...link, invoice: null },
			{ ...link, invoice: s.pi },
			{ ...link, invoice: { id: s.invoice.id } },
			{ ...link, object: "invoice" },
			{ ...link, payment: "pi_1" },
		]) {
			expect(
				await answer(
					await t.send(t.a.id, { type: "invoice_payment.paid", object }),
				),
			).toEqual({ result: "counted" });
		}
		expect(reasonsOf(t, t.a.id)).toEqual(Array(9).fill("stripe_unmappable"));
		expect(await t.revenue.countHeld(t.a.id, false)).toEqual([
			{ reason: "no_payment", rows: 1, oldestReceivedAt: NOW },
		]);
	});
});

describe("disputes (#337)", () => {
	/** A paid one-off checkout of 2400 with 400 of tax, stored for site A. */
	async function paid(t: Setup, overrides: Record<string, unknown> = {}) {
		const session = fakeCheckoutSession(overrides);
		expect(await answer(await t.send(t.a.id, completed(session)))).toEqual({
			result: "recorded",
		});
		return session.payment_intent as string;
	}

	const withdrawn = (dispute: Record<string, unknown>): FakeEventInput => ({
		type: "charge.dispute.funds_withdrawn",
		object: dispute,
	});
	const reinstated = (dispute: Record<string, unknown>): FakeEventInput => ({
		type: "charge.dispute.funds_reinstated",
		object: { ...dispute, status: "won" },
	});

	const disputesOf = (t: Setup) =>
		t.revenue.rows
			.filter(
				(row) => row.type === "dispute" || row.type === "dispute_reversed",
			)
			.sort((x, y) => (x.type < y.type ? -1 : 1));

	/** Money taken back less money returned, of one payment's rows. */
	const netOf = (t: Setup, payment: string) =>
		t.revenue.rows
			.filter((row) => row.paymentObjectId === payment)
			.reduce(
				(sum, row) =>
					row.type === "dispute_reversed"
						? sum - row.amountMinor
						: sum + row.amountMinor,
				0,
			);

	it("takes the two funds events and none of the dispute events that move no money", () => {
		expect(Object.keys(STRIPE_HANDLERS)).toEqual(
			expect.arrayContaining([
				"charge.dispute.funds_withdrawn",
				"charge.dispute.funds_reinstated",
			]),
		);
		for (const type of [
			"charge.dispute.created",
			"charge.dispute.updated",
			"charge.dispute.closed",
		]) {
			expect(Object.keys(STRIPE_HANDLERS)).not.toContain(type);
		}
	});

	it("leaves a net of exactly zero for a dispute whose funds are withdrawn and then reinstated, in either order", async () => {
		for (const order of ["in order", "reinstated first"]) {
			const t = await setup();
			const pi = await paid(t);
			// A refund first, so the dispute is a part and its rounding matters.
			await t.send(t.a.id, {
				type: "refund.created",
				object: fakeRefund({
					paymentIntent: pi,
					amount: 1000,
					created: "2026-12-10T11:59:10Z",
				}),
			});
			const dispute = fakeDispute({
				paymentIntent: pi,
				amount: 1400,
				created: "2026-12-10T11:59:30Z",
			});
			const events = [withdrawn(dispute), reinstated(dispute)];
			if (order === "reinstated first") events.reverse();
			for (const input of events) {
				expect(await answer(await t.send(t.a.id, input))).toEqual({
					result: "recorded",
				});
			}
			const rows = disputesOf(t);
			expect(rows.map((row) => [row.type, row.amountMinor])).toEqual([
				["dispute", 1167],
				["dispute_reversed", 1167],
			]);
			for (const row of rows) {
				expect(row).toMatchObject({
					providerObjectId: dispute.id,
					paymentObjectId: pi,
					amountWithTaxMinor: 1400,
					amountScaled: true,
					amountEstimated: true,
					currency: "EUR",
					occurredAt: new Date("2026-12-10T12:00:00Z"),
					customerRef: null,
					userId: null,
					productRef: null,
				});
			}
			// Only the refund is left, as if the dispute had never been.
			expect(netOf(t, pi)).toBe(833);
			expect(reasonsOf(t, t.a.id)).toEqual([]);
		}
	});

	it("moves nothing for an inquiry that closes, in every order of its events", async () => {
		const t = await setup();
		const pi = await paid(t);
		const inquiry = fakeDispute(
			{ paymentIntent: pi },
			{ status: "warning_needs_response" },
		);
		const events: FakeEventInput[] = [
			{ type: "charge.dispute.created", object: inquiry },
			{
				type: "charge.dispute.updated",
				object: { ...inquiry, status: "warning_under_review" },
			},
			{
				type: "charge.dispute.closed",
				object: { ...inquiry, status: "warning_closed" },
			},
			// Not expected for an inquiry, and counted if one comes.
			withdrawn({ ...inquiry, status: "warning_under_review" }),
			{
				type: "charge.dispute.funds_reinstated",
				object: { ...inquiry, status: "warning_closed" },
			},
		];
		const orders = (items: FakeEventInput[]): FakeEventInput[][] =>
			items.length <= 1
				? [items]
				: items.flatMap((item, i) =>
						orders([...items.slice(0, i), ...items.slice(i + 1)]).map(
							(rest) => [item, ...rest],
						),
					);
		for (const order of orders(events)) {
			for (const input of order) await t.send(t.a.id, input);
		}
		expect(disputesOf(t)).toEqual([]);
		expect(await t.revenue.countHeld(t.a.id, false)).toEqual([]);
		const reasons = reasonsOf(t, t.a.id);
		expect(new Set(reasons)).toEqual(
			new Set(["stripe_ignored", "stripe_dispute_inquiry"]),
		);
		expect(reasons.filter((r) => r === "stripe_dispute_inquiry")).toHaveLength(
			240,
		);
	});

	it("uses one clear dispute reversal in the dispute currency for a partial credit after a loss", async () => {
		const t = await setup();
		const pi = await paid(t);
		const dispute = fakeDispute({ paymentIntent: pi });
		const credit = {
			object: "balance_transaction",
			reporting_category: "dispute_reversal",
			amount: 600,
			currency: "eur",
			fee: 0,
			net: 600,
			exchange_rate: null,
		};
		const debit = {
			...credit,
			amount: -2400,
			net: -2400,
			reporting_category: "dispute",
		};
		const send = (balance: unknown[]) =>
			t.send(t.a.id, {
				type: "charge.dispute.funds_reinstated",
				object: { ...dispute, status: "lost", balance_transactions: balance },
			});
		await t.send(t.a.id, withdrawn(dispute));
		for (const unclear of [
			[credit, credit],
			[credit, { ...credit, currency: "usd" }],
			[null, credit],
			[{ ...credit, fee: 10, net: 590 }],
			[{ ...credit, net: 599 }],
			[{ ...credit, exchange_rate: 1 }],
			[{ ...credit, currency: "usd" }],
			[{ ...credit, reporting_category: "fee" }],
			[{ ...credit, object: "charge" }],
		]) {
			expect(await answer(await send(unclear))).toEqual({ result: "counted" });
		}
		expect(disputesOf(t)).toHaveLength(1);
		expect(await answer(await send([debit, credit]))).toEqual({
			result: "recorded",
		});
		expect(disputesOf(t)[1]).toMatchObject({
			type: "dispute_reversed",
			amountWithTaxMinor: 600,
			amountMinor: 500,
			amountEstimated: true,
		});
	});

	it("counts an unclear reinstatement while the dispute is not won, and writes nothing", async () => {
		const t = await setup();
		const pi = await paid(t);
		const dispute = fakeDispute({ paymentIntent: pi });
		await t.send(t.a.id, withdrawn(dispute));
		for (const status of ["lost", "under_review", "prevented"]) {
			const res = await t.send(t.a.id, {
				type: "charge.dispute.funds_reinstated",
				object: { ...dispute, status },
			});
			expect(await answer(res)).toEqual({ result: "counted" });
		}
		expect(disputesOf(t).map((row) => row.type)).toEqual(["dispute"]);
		expect(reasonsOf(t, t.a.id)).toEqual([
			"stripe_dispute_reinstated_unclear",
			"stripe_dispute_reinstated_unclear",
			"stripe_dispute_reinstated_unclear",
		]);
	});

	it("stores a reinstated amount that differs from the withdrawn one as sent, and never makes it match", async () => {
		const t = await setup();
		const pi = await paid(t);
		const dispute = fakeDispute({ paymentIntent: pi });
		await t.send(t.a.id, withdrawn(dispute));
		await t.send(t.a.id, reinstated({ ...dispute, amount: 1200 }));
		expect(
			disputesOf(t).map((row) => [
				row.type,
				row.amountMinor,
				row.amountWithTaxMinor,
				row.amountEstimated,
			]),
		).toEqual([
			["dispute", 2000, 2400, false],
			["dispute_reversed", 1000, 1200, true],
		]);
		expect(netOf(t, pi)).toBe(1000);
	});

	it("scales a dispute for more than its payment by the same rule, uncapped and estimated", async () => {
		const t = await setup();
		const pi = await paid(t);
		await t.send(
			t.a.id,
			withdrawn(fakeDispute({ paymentIntent: pi, amount: 2600 })),
		);
		expect(disputesOf(t)).toEqual([
			expect.objectContaining({
				amountMinor: 2166,
				amountWithTaxMinor: 2600,
				amountEstimated: true,
			}),
		]);
	});

	it("holds a dispute before its payment, and one in another currency, where an operator sees them", async () => {
		const t = await setup();
		const session = fakeCheckoutSession();
		const pi = session.payment_intent as string;
		const dispute = fakeDispute({ paymentIntent: pi });
		for (const input of [withdrawn(dispute), reinstated(dispute)]) {
			expect(await answer(await t.send(t.a.id, input))).toEqual({
				result: "held",
			});
		}
		expect(await t.revenue.countHeld(t.a.id, false)).toEqual([
			{ reason: "no_payment", rows: 2, oldestReceivedAt: NOW },
		]);
		await t.send(t.a.id, completed(session));
		expect(await t.revenue.countHeld(t.a.id, false)).toEqual([]);
		expect(disputesOf(t).map((row) => [row.type, row.amountMinor])).toEqual([
			["dispute", 2000],
			["dispute_reversed", 2000],
		]);
		const other = await paid(t);
		expect(
			await answer(
				await t.send(
					t.a.id,
					withdrawn(fakeDispute({ paymentIntent: other }, { currency: "usd" })),
				),
			),
		).toEqual({ result: "held" });
		expect(await t.revenue.countHeld(t.a.id, false)).toEqual([
			{ reason: "currency_differs", rows: 1, oldestReceivedAt: NOW },
		]);
	});

	it("holds a dispute of a subscription's payment, whose payment intent no stored row is keyed on, until #336 links it", async () => {
		const t = await setup();
		await t.send(t.a.id, {
			type: "invoice.paid",
			object: fakeInvoice({
				subscription: "sub_disputed",
				customer: "cus_disputed",
			}),
		});
		expect(t.revenue.rows.map((row) => row.type)).toEqual(["payment"]);
		// The invoice's payment intent, which only `invoice_payment.paid` links.
		const res = await t.send(
			t.a.id,
			withdrawn(fakeDispute({ paymentIntent: "pi_of_an_invoice" })),
		);
		expect(await answer(res)).toEqual({ result: "held" });
		expect(disputesOf(t)).toEqual([]);
		expect(await t.revenue.countHeld(t.a.id, false)).toEqual([
			{ reason: "no_payment", rows: 1, oldestReceivedAt: NOW },
		]);
	});

	it.each(["refund", "dispute", "dispute_reversed"] as const)(
		"counts a held %s once when the foreign checkout deletes it before the second lookup",
		async (type) => {
			const t = await setup();
			const checkout = fakeCheckoutSession({
				metadata: { mm_site: t.b.siteKey },
			});
			const paymentIntent = checkout.payment_intent as string;
			const dispute = fakeDispute({ paymentIntent });
			const event =
				type === "refund"
					? { type: "refund.created", object: fakeRefund({ paymentIntent }) }
					: type === "dispute"
						? withdrawn(dispute)
						: reinstated(dispute);
			// Pause the funds handler after the hold commits. Let the checkout
			// finish its own cleanup and count the drop before afterHold runs.
			const record = t.revenue.record;
			vi.spyOn(t.revenue, "record").mockImplementationOnce(async (...args) => {
				const result = await record(...args);
				expect(result.outcome).toBe("held");
				expect(await answer(await t.send(t.a.id, completed(checkout)))).toEqual(
					{ result: "counted" },
				);
				expect(t.revenue.held).toEqual([]);
				return result;
			});
			expect(await answer(await t.send(t.a.id, event))).toEqual({
				result: "counted",
			});
			expect(reasonsOf(t, t.a.id)).toEqual([
				"stripe_other_site",
				type === "refund"
					? "stripe_refund_other_site"
					: "stripe_dispute_other_site",
			]);
			expect(t.revenue.rows).toEqual([]);
		},
	);

	it("drops a dispute when the checkout was identified as another site's while it was being held", async () => {
		const t = await setup();
		const dispute = fakeDispute({ paymentIntent: "pi_between" });
		vi.spyOn(t.stripeLinks, "isOtherPayment")
			.mockResolvedValueOnce(false)
			.mockResolvedValueOnce(true);
		expect(await answer(await t.send(t.a.id, withdrawn(dispute)))).toEqual({
			result: "counted",
		});
		expect(await t.revenue.countHeld(t.a.id, false)).toEqual([]);
		expect(reasonsOf(t, t.a.id)).toEqual(["stripe_dispute_other_site"]);
	});

	it("ignores and counts a dispute of another site's payment on a shared account, in both orders", async () => {
		const t = await setup();
		const theirs = fakeCheckoutSession({ metadata: { mm_site: t.b.siteKey } });
		await t.send(t.a.id, completed(theirs));
		const record = vi.spyOn(t.revenue, "record");
		expect(
			await answer(
				await t.send(
					t.a.id,
					withdrawn(
						fakeDispute({ paymentIntent: theirs.payment_intent as string }),
					),
				),
			),
		).toEqual({ result: "counted" });
		expect(record).not.toHaveBeenCalled();
		// The other order. The dispute waits beside a refund, and the checkout
		// ends both waits and counts each under its own reason.
		const later = fakeCheckoutSession({ metadata: { mm_site: t.b.siteKey } });
		const pi = later.payment_intent as string;
		const dispute = fakeDispute({ paymentIntent: pi, amount: 1000 });
		for (const input of [
			withdrawn(dispute),
			{
				type: "refund.created",
				object: fakeRefund({ paymentIntent: pi, amount: 1400 }),
			},
		]) {
			expect(await answer(await t.send(t.a.id, input))).toEqual({
				result: "held",
			});
		}
		await t.send(t.a.id, completed(later));
		expect(t.revenue.rows).toEqual([]);
		expect(await t.revenue.countHeld(t.a.id, false)).toEqual([]);
		expect([...reasonsOf(t, t.a.id)].sort()).toEqual(
			[
				"stripe_other_site",
				"stripe_dispute_other_site",
				"stripe_other_site",
				"stripe_refund_other_site",
				"stripe_dispute_other_site",
			].sort(),
		);
	});

	it("counts a dispute that names no payment intent, or is not a dispute", async () => {
		const t = await setup();
		await t.send(t.a.id, withdrawn(fakeDispute({ paymentIntent: null })));
		await t.send(t.a.id, withdrawn({ object: "charge", id: "ch_1" }));
		await t.send(
			t.a.id,
			withdrawn(fakeDispute({ paymentIntent: "pi_1" }, { amount: -5 })),
		);
		await t.send(
			t.a.id,
			withdrawn(fakeDispute({ paymentIntent: "pi_1" }, { status: 7 })),
		);
		expect(t.revenue.rows).toEqual([]);
		expect(reasonsOf(t, t.a.id)).toEqual([
			"stripe_unmappable",
			"stripe_unmappable",
			"stripe_unmappable",
			"stripe_unmappable",
		]);
	});

	it("stores none of a dispute's free text, and never reads its balance transactions", async () => {
		const t = await setup();
		const pi = await paid(t);
		await t.send(t.a.id, withdrawn(fakeDispute({ paymentIntent: pi })));
		const stored = JSON.stringify(t.revenue.rows);
		for (const text of [
			"Jenny",
			"product_not_received",
			"ch_",
			"txn_",
			"USD",
		]) {
			expect(stored).not.toContain(text);
		}
		expect(disputesOf(t)).toEqual([
			expect.objectContaining({ amountMinor: 2000, amountWithTaxMinor: 2400 }),
		]);
	});
});

describe("replays, order and the count of every event (#36)", () => {
	/** A small mixed history of one site, as Stripe might send it. */
	function history(t: Setup) {
		const cardPaid = fakeCheckoutSession();
		const delayed = fakeCheckoutSession({ payment_status: "unpaid" });
		const failed = fakeCheckoutSession({ payment_status: "unpaid" });
		const other = fakeCheckoutSession({ metadata: { mm_site: t.b.siteKey } });
		// Two partial refunds of the card payment that add up to all of it, a
		// refund still pending, and a refund of another site's payment (#265).
		const first = fakeRefund({
			paymentIntent: cardPaid.payment_intent as string,
			amount: 1000,
			created: "2026-12-10T11:59:10Z",
		});
		const second = fakeRefund({
			paymentIntent: cardPaid.payment_intent as string,
			amount: 1400,
			created: "2026-12-10T11:59:20Z",
		});
		const pending = fakeRefund(
			{ paymentIntent: delayed.payment_intent as string, amount: 100 },
			{ status: "pending" },
		);
		const dispute = fakeDispute({
			paymentIntent: cardPaid.payment_intent as string,
			amount: 1400,
			created: "2026-12-10T11:59:15Z",
		});
		const foreign = fakeRefund({
			paymentIntent: other.payment_intent as string,
		});
		// A subscription's first invoice and its link, with a refund of half of
		// it, and another site's subscription invoice with its link and a
		// refund (#336). A refund of an invoice names only its payment intent.
		const invoice = fakeInvoice({
			subscription: "sub_ours",
			customer: "cus_s",
		});
		const theirs = fakeInvoice({
			subscription: "sub_theirs",
			customer: "cus_t",
			metadata: { mm_site: "elsewhere" },
		});
		const invoiceRefund = fakeRefund({
			paymentIntent: "pi_of_invoice",
			amount: 1200,
			created: "2026-12-10T12:01:00Z",
		});
		const theirRefund = fakeRefund({ paymentIntent: "pi_of_theirs" });
		return [
			{ type: "refund.created", object: invoiceRefund },
			{ type: "refund.updated", object: invoiceRefund },
			{ type: "refund.created", object: theirRefund },
			{ type: "refund.created", object: second },
			{ type: "refund.updated", object: second },
			{ type: "refund.created", object: first },
			{ type: "refund.created", object: pending },
			{ type: "refund.created", object: foreign },
			{ type: "charge.dispute.funds_withdrawn", object: dispute },
			{
				type: "charge.dispute.funds_reinstated",
				object: { ...dispute, status: "won" },
			},
			completed(cardPaid),
			completed(delayed),
			{
				type: "checkout.session.async_payment_succeeded",
				object: { ...delayed, payment_status: "paid" },
			},
			completed(failed),
			{ type: "checkout.session.async_payment_failed", object: failed },
			completed(
				fakeCheckoutSession({ mode: "subscription", payment_intent: null }),
			),
			completed(other),
			completed(fakeCheckoutSession({ currency: "ugx" })),
			{ type: "customer.created", object: { id: "cus_1" } },
			{ type: "invoice.paid", object: invoice },
			{ type: "invoice.paid", object: theirs },
			{
				type: "invoice_payment.paid",
				object: fakeInvoicePayment({
					invoice: invoice.id as string,
					paymentIntent: "pi_of_invoice",
				}),
			},
			{
				type: "invoice_payment.paid",
				object: fakeInvoicePayment({
					invoice: theirs.id as string,
					paymentIntent: "pi_of_theirs",
				}),
			},
		];
	}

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

	it("accounts for every event as a new row, an unchanged row or a counted reason", async () => {
		const t = await setup();
		const events = history(t);
		// Every event twice, as Stripe may deliver it.
		const deliveries = [...events, ...events];
		const results: string[] = [];
		for (const input of deliveries) {
			results.push((await answer(await t.send(t.a.id, input))).result);
		}
		const recorded = results.filter((r) => r === "recorded").length;
		const counted = results.filter((r) => r === "counted").length;
		const ignored = results.filter((r) => r === "ignored").length;
		const held = results.filter((r) => r === "held").length;
		expect(recorded + counted + ignored + held).toBe(deliveries.length);
		// The refunds come first in this history, so they wait for their
		// payment (#265), and are stored when it comes.
		expect(held).toBeGreaterThan(0);
		// Three payments, three refunds and both funds movements of the dispute.
		expect(t.revenue.rows).toHaveLength(8);
		expect(t.revenue.rows.filter((row) => row.type === "refund")).toHaveLength(
			3,
		);
		expect(
			t.revenue.rows.find(
				(row) => row.providerObjectId === events[0]?.object.id,
			)?.paymentObjectId,
		).toBe(events.find((e) => e.type === "invoice.paid")?.object.id);
		// Every counted or ignored answer is one counted reason. The refunds
		// of the other site's one-off payment and of its subscription's
		// invoice were held before what says so came, and the checkout and the
		// link counted each beside its own reason (#265, #336).
		expect(reasonsOf(t, t.a.id)).toHaveLength(counted + ignored + 2);
	});

	it("gives the same rows for a shuffled replay with duplicates as for one delivery in order", async () => {
		const ordered = await setup();
		const events = history(ordered);
		for (const input of events) await ordered.send(ordered.a.id, input);
		const expected = money(ordered.revenue.rows).map((row) => ({
			...row,
			site: "a",
		}));
		// The two refunds sum exactly to the payment without tax (#265).
		const refunds = expected.filter((row) => row.type === "refund");
		expect(refunds.map((row) => row.amount)).toEqual(
			expect.arrayContaining([833, 1167]),
		);
		for (const seed of [1, 2, 3]) {
			const replay = await setup();
			// The same events, remade with this setup's site keys.
			const again = events.map((input) =>
				input.type === "checkout.session.completed" &&
				(input.object.metadata as Record<string, unknown>)?.mm_site !==
					undefined
					? {
							...input,
							object: {
								...input.object,
								metadata: { mm_site: replay.b.siteKey },
							},
						}
					: input,
			);
			for (const input of shuffled([...again, ...again, ...again], seed)) {
				await replay.send(replay.a.id, input);
			}
			// Nothing is left waiting, and the other site's refunds were counted.
			expect(await replay.revenue.countHeld(replay.a.id, false)).toEqual([]);
			expect(reasonsOf(replay, replay.a.id)).toContain(
				"stripe_refund_other_site",
			);
			expect(
				money(replay.revenue.rows).map((row) => ({ ...row, site: "a" })),
			).toEqual(expected);
		}
	});
});

describe("one definition of the checkout's keys (#36, #54)", () => {
	it("reads the checkout ids and the site tag through packages/core and never a copy", () => {
		const source = readFileSync(
			new URL("./checkout-session.ts", import.meta.url),
			"utf8",
		);
		for (const copy of [
			'"mm_visitor_id"',
			'"mm_session_id"',
			'"mm_site"',
			"mm1_",
		]) {
			expect(source, copy).not.toContain(copy);
		}
		expect(source).toContain("decodeCheckoutRef");
	});
});
