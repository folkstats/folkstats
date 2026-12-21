import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { configFileSchema } from "./config.js";
import { statementSchema } from "./reconciliation.js";

const org = randomUUID(),
	product = randomUUID();
const file = {
	version: 1,
	site: { slug: "shop" },
	privacy: { mode: "extended", require_consent: true },
	polar: { organization_id: org },
};
it("limits Polar config to nonsecret Extended scopes and canonical product selections", () => {
	expect(configFileSchema.parse(file).polar).toEqual({
		organization_id: org,
		product_ids: [],
		require_site_tag: false,
		trust_external_customer_id: false,
	});
	expect(
		configFileSchema.safeParse({
			...file,
			privacy: { ...file.privacy, mode: "privacy" },
		}).success,
	).toBe(false);
	for (const extra of [
		{ secret: "forbidden" },
		{ organization_id: "bad" },
		{ product_ids: [product, product] },
		{ product_ids: ["bad"] },
		{ trust_external_customer_id: "yes" },
	])
		expect(
			configFileSchema.safeParse({
				...file,
				polar: { ...file.polar, ...extra },
			}).success,
		).toBe(false);
});

it("keeps Stripe and Polar statements and parent IDs distinct", () => {
	const id = randomUUID();
	const row = {
		provider_object_id: id,
		type: "payment",
		payment_object_id: null,
		occurred_at: "2026-12-11T12:00:00Z",
		amount_minor: 3700,
		currency: "EUR",
	};
	const body = {
		site_id: randomUUID(),
		mode: "test",
		source: "polar_api",
		provider: "polar",
		complete: true,
		since: "2026-12-11T00:00:00Z",
		until: "2026-12-12T00:00:00Z",
		movements: [row],
	};
	expect(statementSchema.safeParse(body).success).toBe(true);
	const refund = {
		...row,
		provider_object_id: randomUUID(),
		type: "refund",
		payment_object_id: id,
	};
	expect(
		statementSchema.safeParse({
			...body,
			source: "statement",
			movements: [row, refund],
		}).success,
	).toBe(true);
	for (const change of [
		{ source: "stripe_api" },
		{ provider: undefined },
		{ provider: "stripe" },
		{ source: "statement", provider: undefined },
		{ movements: [{ ...row, provider_object_id: "pi_shop" }] },
		{ movements: [{ ...refund, payment_object_id: "pi_shop" }] },
		{ movements: [{ ...refund, type: "dispute" }] },
		{ movements: [row, row] },
	])
		expect(statementSchema.safeParse({ ...body, ...change }).success).toBe(
			false,
		);
});

it("checks Polar order ownership across the statement even when refunds arrive first", () => {
	const order = {
		provider_object_id: randomUUID(),
		type: "renewal",
		payment_object_id: null,
		occurred_at: "2026-12-11T12:00:00Z",
		amount_minor: 3700,
		currency: "EUR",
	};
	const refund = {
		...order,
		type: "refund",
		provider_object_id: randomUUID(),
		payment_object_id: order.provider_object_id,
		amount_minor: 100,
	};
	const second = { ...refund, provider_object_id: randomUUID() };
	const accepts = (...movements: unknown[]) =>
		statementSchema.safeParse({
			site_id: randomUUID(),
			mode: "test",
			source: "statement",
			provider: "polar",
			complete: true,
			since: "2026-12-11T00:00:00Z",
			until: "2026-12-12T00:00:00Z",
			movements,
		}).success;
	expect(accepts(refund, second, order)).toBe(true);
	// A referenced order may predate the selected interval.
	expect(accepts(refund, second)).toBe(true);
	const collision = { ...order, provider_object_id: refund.provider_object_id };
	const chain = { ...second, payment_object_id: refund.provider_object_id };
	const otherCurrency = { ...refund, currency: "USD" };
	for (const pair of [
		[refund, collision],
		[refund, chain],
		[order, otherCurrency],
		[second, otherCurrency],
	]) {
		expect.soft(accepts(...pair)).toBe(false);
		expect.soft(accepts(...pair.reverse())).toBe(false);
	}
});
