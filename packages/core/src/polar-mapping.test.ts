import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	mapPolarOrder,
	mapPolarRefund,
	mapPolarWebhook,
	POLAR_API_VERSION,
	type PolarContext,
	polarWebhookReader,
} from "./polar-mapping.js";
import { revenueEventSchema } from "./revenue.js";

// Independent snapshots shared with the webhook and API fakes. Only fields
// used by the mapper, plus private decoys. See docs/polar-notes.md.
const fixture = (kind: "order" | "refund") =>
	JSON.parse(
		readFileSync(
			new URL(`./testing/polar-${kind}.json`, import.meta.url),
			"utf8",
		),
	);
const original = fixture("order");
const credit = fixture("refund");
const subscription = "60000000-0000-4000-8000-000000000006";
const foreign = "70000000-0000-4000-8000-000000000007";
const ctx: PolarContext = {
	site: "site_demo",
	livemode: false,
	settings: {
		organization_id: original.customer.organization_id,
		product_ids: [],
		require_site_tag: false,
		trust_external_customer_id: false,
	},
};
const settings = (overrides: Partial<PolarContext["settings"]>) => ({
	...ctx,
	settings: { ...ctx.settings, ...overrides },
});
const order = (overrides: Record<string, unknown> = {}) => ({
	...original,
	...overrides,
});
const refund = (overrides: Record<string, unknown> = {}) => ({
	...credit,
	...overrides,
});
const envelope = (type: string, data: unknown) => ({
	type,
	data,
	timestamp: "2026-12-12T10:27:00Z",
	api_version: "2026-10",
});
const sale = {
	site: ctx.site,
	livemode: false,
	provider: "polar",
	type: "payment",
	provider_object_id: original.id,
	customer_ref: original.customer_id,
	product_ref: original.product_id,
	occurred_at: "2026-12-10T12:00:00.123Z",
	amount_minor: 2000,
	amount_with_tax_minor: 2400,
	currency: "EUR",
};
const returned = {
	site: ctx.site,
	livemode: false,
	provider: "polar",
	type: "refund",
	provider_object_id: credit.id,
	payment_object_id: original.id,
	customer_ref: original.customer_id,
	occurred_at: "2026-12-11T13:00:00.123Z",
	amount_minor: 500,
	amount_with_tax_minor: 600,
	currency: "EUR",
};
const ignored = { kind: "ignored" },
	unsupported = { kind: "unsupported" },
	other = { kind: "foreign" };

describe("Polar snapshots (#453)", () => {
	const readCurrent = (payload: unknown) =>
		mapPolarWebhook(payload, ctx, "2026-10");
	it("binds money to the caller's site and mode, never the delivery clock or untrusted fields", () => {
		expect(POLAR_API_VERSION).toBe("2026-10");
		const input = order({
			livemode: true,
			site: "wrong",
			modified_at: "2026-12-12T00:00:00Z",
		});
		expect(readCurrent(envelope("order.paid", input))).toEqual({
			kind: "order",
			event: sale,
		});
		expect(mapPolarOrder(input, { ...ctx, livemode: true })).toEqual({
			kind: "order",
			event: { ...sale, livemode: true },
		});
		for (const event of [sale, returned])
			expect(revenueEventSchema.parse(event)).toEqual(event);
	});
	it("keeps the original sale when API reads report a partial or full refund", () => {
		for (const status of ["paid", "partially_refunded", "refunded"]) {
			const data = order({
				status,
				refunded_amount:
					status === "paid" ? 0 : status === "refunded" ? 2000 : 500,
			});
			expect(mapPolarOrder(data, ctx)).toEqual({ kind: "order", event: sale });
			expect(readCurrent(envelope("order.refunded", data))).toEqual(ignored);
		}
	});
	it.each([
		["subscription_create", "payment"],
		["subscription_cycle", "renewal"],
		["subscription_update", "renewal"],
		["subscription_meter_cycle", "renewal"],
	])("maps %s as %s", (billing_reason, type) => {
		const data = order({
			billing_reason,
			subscription_id: subscription,
			subscription: { id: subscription, customer_id: original.customer_id },
		});
		expect(readCurrent(envelope("order.paid", data))).toEqual({
			kind: "order",
			event: { ...sale, type, subscription_ref: subscription },
		});
	});
	it("rejects conflicting subscription identity and unknown billing reasons", () => {
		for (const fields of [
			{ billing_reason: "subscription_create" },
			{ billing_reason: "other" },
			{ subscription_id: subscription },
			{ subscription: { id: subscription } },
			{
				billing_reason: "subscription_cycle",
				subscription_id: subscription,
				subscription: { id: foreign },
			},
			{
				billing_reason: "subscription_cycle",
				subscription_id: subscription,
				subscription: { id: subscription, customer_id: foreign },
			},
		])
			expect(mapPolarOrder(order(fields), ctx)).toEqual(unsupported);
	});
	it("distinguishes known unpaid orders from contradictory or unknown status", () => {
		for (const status of ["draft", "pending", "void"]) {
			expect(mapPolarOrder(order({ status, paid: false }), ctx)).toEqual(
				ignored,
			);
			expect(mapPolarOrder(order({ status }), ctx)).toEqual(unsupported);
		}
		expect(mapPolarOrder(order({ paid: false }), ctx)).toEqual(unsupported);
		expect(mapPolarOrder(order({ status: "unrecognized" }), ctx)).toEqual(
			unsupported,
		);
	});
	it("checks the org, product and customer before accepting orders and scopes refunds to their org", () => {
		expect(
			mapPolarOrder(order(), settings({ organization_id: foreign })),
		).toEqual(other);
		expect(
			mapPolarRefund(refund(), settings({ organization_id: foreign })),
		).toEqual(other);
		expect(
			mapPolarOrder(order(), settings({ product_ids: [foreign] })),
		).toEqual(other);
		expect(
			mapPolarOrder(order(), settings({ product_ids: [original.product_id] }))
				.kind,
		).toBe("order");
		for (const change of [
			{ product: null },
			{ product_id: null },
			{ customer: null },
			{ customer_id: foreign },
			{ product_id: foreign },
			{ organization_id: foreign },
			{ customer: { ...original.customer, organization_id: foreign } },
			{ product: { ...original.product, organization_id: foreign } },
		])
			expect(mapPolarOrder(order(change), ctx)).toEqual(unsupported);
	});
	it("only accepts the order's own exact tag, even on an optional-tag site", () => {
		const scoped = settings({ require_site_tag: true });
		expect(mapPolarOrder(order(), scoped)).toEqual(unsupported);
		expect(
			mapPolarOrder(order({ metadata: { mm_site: "another-site" } }), ctx),
		).toEqual(other);
		expect(
			mapPolarOrder(order({ metadata: { mm_site: ctx.site } }), scoped).kind,
		).toBe("order");
		for (const metadata of [
			null,
			[],
			{ mm_site: null },
			{ mm_site: 1 },
			{ mm_site: "" },
			Object.create({ mm_site: ctx.site }),
		])
			expect(mapPolarOrder(order({ metadata }), scoped)).toEqual(unsupported);
	});
	it("ignores customer free text and checkout metadata, trusts only an opted-in opaque external ID", () => {
		const trusted = settings({ trust_external_customer_id: true });
		const metadata = {
			account_id: "planted",
			mm_session_id: subscription,
			mm_visitor_id: "0".repeat(32),
			reference_id: "planted",
		};
		for (const external_id of [
			null,
			"private@example.test",
			"<script>",
			"bad\nname",
			"x".repeat(256),
			"owner-7",
		]) {
			const data = order({
				metadata,
				customer: { ...original.customer, external_id },
			});
			expect(mapPolarOrder(data, ctx)).toEqual({ kind: "order", event: sale });
			expect(mapPolarOrder(data, trusted)).toEqual({
				kind: "order",
				event:
					external_id === "owner-7" ? { ...sale, user_id: external_id } : sale,
			});
		}
	});
	it("counts each succeeded refund by its ID, unchanged on update and separate from any prior partial", () => {
		for (const type of ["refund.created", "refund.updated"]) {
			expect(readCurrent(envelope(type, refund()))).toEqual({
				kind: "refund",
				event: returned,
			});
		}
		expect(
			mapPolarRefund(
				refund({
					id: foreign,
					amount: 1500,
					tax_amount: 300,
					subscription_id: subscription,
				}),
				ctx,
			),
		).toEqual({
			kind: "refund",
			event: {
				...returned,
				provider_object_id: foreign,
				amount_minor: 1500,
				amount_with_tax_minor: 1800,
				subscription_ref: subscription,
			},
		});
		expect(mapPolarRefund(refund({ amount: 0 }), ctx)).toEqual({
			kind: "refund",
			event: { ...returned, amount_minor: 0, amount_with_tax_minor: 100 },
		});
	});
	it("omits non-success refunds and rejects invalid refund identities and status", () => {
		for (const status of ["pending", "failed", "canceled"])
			expect(mapPolarRefund(refund({ status }), ctx)).toEqual(ignored);
		for (const change of [
			{ status: undefined },
			{ status: "other" },
			{ order_id: credit.id },
			{ organization_id: undefined },
			{ order_id: null },
			{ subscription_id: "?" },
			{ amount: 0, tax_amount: 0 },
			{ amount: Number.MAX_SAFE_INTEGER },
		]) {
			expect(mapPolarRefund(refund(change), ctx)).toEqual(unsupported);
		}
	});
	it("keeps compatible zero-decimal units and refuses conflicting or unsupported representations", () => {
		for (const currency of ["isk", "ugx", "mga", "bhd", "xau"]) {
			expect(mapPolarOrder(order({ currency }), ctx)).toEqual(unsupported);
			expect(mapPolarRefund(refund({ currency }), ctx)).toEqual(unsupported);
		}
		expect(mapPolarOrder(order({ currency: "jpy" }), ctx)).toEqual({
			kind: "order",
			event: { ...sale, currency: "JPY" },
		});
	});
	it("never guesses balances, dates, currency or integer amounts", () => {
		for (const change of [
			{ net_amount: 1999 },
			{ net_amount: -1, total_amount: 399 },
			{ total_amount: 100 },
			{ applied_balance_amount: -2 },
			{ applied_balance_amount: undefined },
		]) {
			expect(mapPolarOrder(order(change), ctx)).toEqual(unsupported);
		}
		for (const change of [
			{ id: `${original.id}!` },
			{ customer_id: "" },
			{ currency: "usd\n" },
			{ currency: "abc" },
			{ currency: "€" },
			{ tax_amount: -1 },
			{ tax_amount: 0.1 },
			{ tax_amount: "12" },
			{ tax_amount: Infinity },
			{ created_at: "2001-02-29T04:00:00Z" },
			{ created_at: "1999-12-31T23:59:59Z" },
		]) {
			expect(mapPolarOrder(order(change), ctx)).toEqual(unsupported);
			expect(mapPolarRefund(refund(change), ctx)).toEqual(unsupported);
		}
		const input = order({ created_at: "2026-12-10T13:00:00.123456+01:00" });
		expect(mapPolarOrder(input, ctx)).toEqual({ kind: "order", event: sale });
	});
	it("refuses malformed or unpinned snapshots without copying provider text", () => {
		const event = envelope("order.paid", order());
		for (const value of [
			null,
			{},
			[],
			{ ...event, api_version: "2027-01" },
			{ ...event, api_version: null },
			{ ...event, timestamp: "?" },
			{ ...event, data: null },
			{ ...event, data: refund() },
		])
			expect(readCurrent(value)).toEqual(unsupported);
		expect(readCurrent(envelope("order.created", order()))).toEqual(ignored);
	});
});

describe("Polar webhook promotion (#482)", () => {
	it("keeps the production pin strict even for an otherwise valid payment", () => {
		const event = envelope("order.paid", order());
		expect(mapPolarWebhook(event, ctx, undefined)).toEqual(unsupported);
		expect(mapPolarWebhook(event, ctx, "2027-01")).toEqual(unsupported);
		expect(
			mapPolarWebhook({ ...event, api_version: "2027-01" }, ctx, "2027-01"),
		).toEqual(unsupported);
	});

	it("preserves payment and refund identities across the promoted version and redeliveries", () => {
		const promoted = polarWebhookReader("2027-01");
		for (const version of ["2026-10", "2027-01"]) {
			expect(promoted.acceptsVersion(version)).toBe(true);
			const read = (type: string, data: unknown) =>
				promoted.map(
					{
						...envelope(type, data),
						api_version: version,
						...(version === "2027-01" ? { event_id: randomUUID() } : {}),
					},
					ctx,
					version,
				);
			// Synthetic fields selected from the two contracts in docs/polar-notes.md.
			const data =
				version === "2026-10"
					? order()
					: order({
							tax_behavior: "inclusive",
							tax_id: ["synthetic", "us_ein"],
							product: {
								...original.product,
								catalog_id: null,
								is_current: false,
							},
						});
			const expected = { kind: "order", event: sale };
			expect(read("order.paid", data)).toEqual(expected);
			expect(mapPolarOrder(data, ctx)).toEqual(expected);
			for (const type of ["refund.created", "refund.updated"])
				expect(read(type, refund())).toEqual({
					kind: "refund",
					event: returned,
				});
			expect(read("order.refunded", data)).toEqual(ignored);
			expect(read("order.paid", order({ product: null }))).toEqual(unsupported);
		}
	});

	it("requires an exact signed version match even during overlap", () => {
		const promoted = polarWebhookReader("2027-01");
		const event = envelope("order.paid", order());
		expect(promoted.map(event, ctx, "2027-01")).toEqual(unsupported);
		expect(
			promoted.map({ ...event, api_version: "2027-01" }, ctx, "2026-10"),
		).toEqual(unsupported);
		expect(
			promoted.map({ ...event, api_version: "2027-01" }, ctx, undefined),
		).toEqual(unsupported);
		expect(promoted.acceptsVersion(undefined)).toBe(false);
		for (const version of ["", "2026-07", "2027-04", "2027-01, 2026-10"]) {
			expect(promoted.acceptsVersion(version)).toBe(false);
			expect(
				promoted.map({ ...event, api_version: version }, ctx, version),
			).toEqual(unsupported);
		}
	});
});
