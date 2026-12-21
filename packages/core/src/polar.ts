import { z } from "zod";

// Scope is public configuration. A connection has its own sealed secret
// and must be disconnected before this selection or trust policy changes.
const id = z
	.uuid()
	.regex(/^[0-9a-f-]+$/)
	.describe("Lowercase Polar UUID.");
const products = z
	.array(id)
	.max(50)
	.refine(
		(ids) => new Set(ids).size === ids.length,
		"A product may appear only once.",
	)
	.describe(
		"Distinct product IDs. An empty list selects the whole organization.",
	);
const tag = z
	.boolean()
	.describe("Require the public site key in trusted order metadata.");
const trust = z
	.boolean()
	.describe(
		"Trust the provider customer's external ID only when your backend controls it.",
	);
export const polarResolvedSchema = z.strictObject({
	organization_id: id,
	product_ids: products,
	require_site_tag: tag,
	trust_external_customer_id: trust,
});
export const polarSettingsSchema = z
	.strictObject({
		organization_id: id,
		product_ids: products.default([]),
		require_site_tag: tag.default(false),
		trust_external_customer_id: trust.default(false),
	})
	.describe(
		"Extended sites only. Disconnect both modes before replacing the Polar scope. Keep credentials outside config.",
	);
export type PolarSettings = z.output<typeof polarSettingsSchema>;

/** A product selection is a set. Reordering it must leave grants intact. */
export function samePolarSettings(
	a: PolarSettings | null | undefined,
	b: PolarSettings | null | undefined,
) {
	if (!a || !b) return !a && !b;
	return (
		a.organization_id === b.organization_id &&
		a.require_site_tag === b.require_site_tag &&
		a.trust_external_customer_id === b.trust_external_customer_id &&
		a.product_ids.length === b.product_ids.length &&
		a.product_ids.every((id) => b.product_ids.includes(id))
	);
}
