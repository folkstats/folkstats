import { z } from "zod";
import {
	MIN_REVENUE_TIME_MS,
	REVENUE_TYPES,
	REVENUE_TYPES_WITH_PAYMENT,
	revenueMovement,
} from "./revenue.js";
import { isCurrency } from "./site.js";

/** Only statement facts, never provider envelopes, tags or customer data. */
export const MAX_RECONCILE_ROWS = 2000;
const time = z.iso
	.datetime()
	.max(24)
	.refine((value) => Date.parse(value) >= MIN_REVENUE_TIME_MS);
const id = z
	.string()
	.regex(/^(?:pi|in|du|re)_[a-zA-Z0-9_]{1,252}$/)
	.refine((v) => !/(?:whsec_|(?:sk|rk|pk)_(test|live)_)/i.test(v));
const fields = z.strictObject({
	provider_object_id: id,
	type: z.enum(REVENUE_TYPES),
	payment_object_id: id.nullable(),
	occurred_at: time,
	amount_minor: z.int().nonnegative(),
	currency: z.string().refine(isCurrency),
});
export const movementSchema = fields.refine((row) => {
	if (!REVENUE_TYPES_WITH_PAYMENT.includes(row.type))
		return (
			row.payment_object_id === null && /^(pi|in)_/.test(row.provider_object_id)
		);
	return (
		!!row.payment_object_id &&
		/^(pi|in)_/.test(row.payment_object_id) &&
		row.provider_object_id.startsWith(
			row.type.startsWith("refund") ? "re_" : "du_",
		)
	);
});
const polarId = z.uuid().regex(/^[0-9a-f-]+$/);
export const polarMovementSchema = fields
	.extend({
		provider_object_id: polarId,
		payment_object_id: polarId.nullable(),
	})
	.refine((row) =>
		row.type === "refund"
			? row.payment_object_id !== null &&
				row.payment_object_id !== row.provider_object_id
			: (row.type === "payment" || row.type === "renewal") &&
				row.payment_object_id === null,
	);
export const providerMovementSchema = z.union([
	movementSchema,
	polarMovementSchema,
]);
export type Movement = z.infer<typeof movementSchema>;
export const movementKey = (row: Movement) =>
	`${revenueMovement(row.type)}:${row.provider_object_id}`;
// An order can predate the interval. Its refunds still establish that the
// parent is an order in one currency, regardless of the statement row order.
function consistentPolarObjects(rows: Movement[]) {
	const orders = new Map<string, string>();
	const refunds = new Set<string>();
	for (const row of rows) {
		const id = row.provider_object_id;
		if (row.type === "refund") refunds.add(id);
		const order = row.payment_object_id ?? id;
		const currency = orders.get(order);
		if (currency !== undefined && currency !== row.currency) return false;
		orders.set(order, row.currency);
	}
	for (const id of refunds) if (orders.has(id)) return false;
	return true;
}

export const statementSchema = z
	.strictObject({
		site_id: z.uuid(),
		mode: z.enum(["test", "live"]),
		since: time,
		until: time,
		provider: z
			.enum(["stripe", "polar"])
			.optional()
			.describe("Omission selects Stripe. Use polar for Polar statements."),
		source: z.enum(["stripe_api", "polar_api", "statement"]),
		complete: z.literal(true),
		movements: z.array(providerMovementSchema).max(MAX_RECONCILE_ROWS),
	})
	.refine((body) => {
		const polar = body.provider === "polar";
		if (
			body.source !== "statement" &&
			body.source !== (polar ? "polar_api" : "stripe_api")
		)
			return false;
		const start = Date.parse(body.since),
			end = Date.parse(body.until);
		const seen = new Set<string>();
		return (
			start < end &&
			(!polar || consistentPolarObjects(body.movements)) &&
			body.movements.every((row) => {
				const at = Date.parse(row.occurred_at);
				const key = movementKey(row);
				if (
					polar !== polarId.safeParse(row.provider_object_id).success ||
					seen.has(key) ||
					at < start ||
					at >= end
				)
					return false;
				seen.add(key);
				return true;
			})
		);
	});
export type Statement = z.infer<typeof statementSchema>;
