import { z } from "zod";
import type { PolarSettings } from "./polar.js";
import {
	MIN_REVENUE_TIME_MS,
	REF_PATTERN,
	type RevenueEvent,
	revenueEventSchema,
} from "./revenue.js";

// The same contract for a verified raw webhook and an independent API read.
// See docs/polar-notes.md for versioning, scope and money definitions.
export const POLAR_API_VERSION = "2026-10";

export interface PolarContext {
	settings: PolarSettings;
	/** The receiving site's public key. */
	site: string;
	/** Bound to the connection, never taken from the payload. */
	livemode: boolean;
}

export type PolarMapping =
	| { kind: "order"; event: RevenueEvent }
	| { kind: "refund"; event: RevenueEvent }
	| { kind: "foreign" }
	| { kind: "ignored" }
	| { kind: "unsupported" };

const unsupported = { kind: "unsupported" } as const;
const foreign = { kind: "foreign" } as const;
const ignored = { kind: "ignored" } as const;
const uuid = z.uuid().regex(/^[0-9a-f-]+$/);
const timestamp = z.iso
	.datetime({ offset: true })
	.refine((value) => Date.parse(value) >= MIN_REVENUE_TIME_MS);
const amount = z.int().nonnegative();
// Polar PresentmentCurrency as of 2026-12-13, excluding the three
// representations that disagree with ISO minor units (ISK, UGX, MGA).
// See docs/polar-notes.md. Unknown currencies require a new unit check.
const compatibleCurrencies = new Set(
	`aed all amd aoa ars aud awg azn bam bbd bdt bif bmd bnd bob brl bsd bwp bzd
cad cdf chf clp cny cop crc cve czk djf dkk dop dzd egp etb eur fjd fkp gbp
gel gip gmd gnf gtq gyd hkd hnl htg huf idr ils inr jmd jpy kes kgs khr kmf
krw kyd kzt lak lkr lrd lsl mad mdl mkd mnt mop mur mvr mwk mxn myr mzn nad
ngn nio nok npr nzd pab pen pgk php pkr pln pyg qar ron rsd rwf sar sbd scr
sek sgd shp sos srd szl thb tjs top try ttd twd tzs uah usd uyu uzs vnd vuv
wst xaf xcd xcg xof xpf yer zar zmw`.split(/\s+/),
);
const currency = z.string().refine((code) => compatibleCurrencies.has(code));
const shared = {
	id: uuid,
	created_at: timestamp,
	currency,
	customer_id: uuid,
	subscription_id: uuid.nullable(),
	tax_amount: amount,
};
const identity = z.object({ id: uuid, organization_id: uuid });
const order = z.object({
	...shared,
	organization_id: uuid.optional(),
	customer: identity.extend({ external_id: z.unknown().optional() }),
	product_id: uuid,
	product: identity,
	subscription: z.object({ id: uuid, customer_id: uuid.optional() }).nullish(),
	metadata: z.record(z.string(), z.unknown()),
	billing_reason: z.enum([
		"purchase",
		"subscription_create",
		"subscription_cycle",
		"subscription_update",
		"subscription_meter_cycle",
	]),
	net_amount: amount,
	total_amount: amount,
	applied_balance_amount: z.literal(0),
});
const refund = z.object({
	...shared,
	organization_id: uuid,
	order_id: uuid,
	amount,
});
const orderState = z.object({
	paid: z.boolean(),
	status: z.enum([
		"draft",
		"pending",
		"void",
		"paid",
		"partially_refunded",
		"refunded",
	]),
});
const refundState = z.object({
	status: z.enum(["pending", "succeeded", "failed", "canceled"]),
});
const envelope = z.object({
	api_version: z.string(),
	type: z.string().min(1),
	timestamp,
	data: z.unknown(),
});

function normalize(
	ctx: PolarContext,
	data: z.infer<typeof order> | z.infer<typeof refund>,
) {
	return {
		site: ctx.site,
		provider: "polar",
		livemode: ctx.livemode,
		provider_object_id: data.id,
		occurred_at: new Date(data.created_at).toISOString(),
		currency: data.currency.toUpperCase(),
		customer_ref: data.customer_id,
		...(data.subscription_id === null
			? {}
			: { subscription_ref: data.subscription_id }),
	};
}

/** A fully or partially refunded API order still owns the original sale. */
export function mapPolarOrder(data: unknown, ctx: PolarContext): PolarMapping {
	const state = orderState.safeParse(data);
	if (!state.success) return unsupported;
	const paid = ["paid", "partially_refunded", "refunded"].includes(
		state.data.status,
	);
	if (paid !== state.data.paid) return unsupported;
	if (!paid) return ignored;

	const parsed = order.safeParse(data);
	if (!parsed.success) return unsupported;
	const d = parsed.data;
	const org = d.customer.organization_id;
	if (
		d.customer.id !== d.customer_id ||
		d.product.id !== d.product_id ||
		d.product.organization_id !== org ||
		(d.organization_id !== undefined && d.organization_id !== org)
	)
		return unsupported;
	const { settings } = ctx;
	if (
		org !== settings.organization_id ||
		(settings.product_ids.length > 0 &&
			!settings.product_ids.includes(d.product_id))
	)
		return foreign;
	const tag = d.metadata.mm_site;
	if (tag !== undefined && (typeof tag !== "string" || tag.length === 0))
		return unsupported;
	if (tag === undefined && settings.require_site_tag) return unsupported;
	if (tag !== undefined && tag !== ctx.site) return foreign;
	if ((d.billing_reason === "purchase") !== (d.subscription_id === null))
		return unsupported;
	if (
		d.subscription &&
		(d.subscription.id !== d.subscription_id ||
			(d.subscription.customer_id !== undefined &&
				d.subscription.customer_id !== d.customer_id))
	)
		return unsupported;
	if (d.net_amount + d.tax_amount !== d.total_amount) return unsupported;

	// The external ID is optional evidence. No metadata or personal details
	// can fill in for it. Never take a browser session from an order.
	const external = d.customer.external_id;
	const trusted =
		settings.trust_external_customer_id &&
		typeof external === "string" &&
		REF_PATTERN.test(external);
	const result = revenueEventSchema.safeParse({
		...normalize(ctx, d),
		type:
			d.billing_reason === "purchase" ||
			d.billing_reason === "subscription_create"
				? "payment"
				: "renewal",
		amount_minor: d.net_amount,
		amount_with_tax_minor: d.total_amount,
		product_ref: d.product_id,
		...(trusted ? { user_id: external } : {}),
	});
	return result.success ? { kind: "order", event: result.data } : unsupported;
}

/**
 * A refund names its order, but has no reliable product or site tag.
 * Callers must match the order in this site, provider and mode, and
 * check the customer, subscription and currency before counting it.
 */
export function mapPolarRefund(data: unknown, ctx: PolarContext): PolarMapping {
	const state = refundState.safeParse(data);
	if (!state.success) return unsupported;
	if (state.data.status !== "succeeded") return ignored;
	const parsed = refund.safeParse(data);
	if (!parsed.success) return unsupported;
	const d = parsed.data;
	if (d.organization_id !== ctx.settings.organization_id) return foreign;
	if (d.order_id === d.id || d.amount + d.tax_amount === 0) return unsupported;
	const result = revenueEventSchema.safeParse({
		...normalize(ctx, d),
		type: "refund",
		payment_object_id: d.order_id,
		amount_minor: d.amount,
		amount_with_tax_minor: d.amount + d.tax_amount,
	});
	return result.success ? { kind: "refund", event: result.data } : unsupported;
}

// Only an explicit pin change may enable the previous delivery contract.
// API requests and new endpoints always use POLAR_API_VERSION.
const webhookVersions = {
	"2026-10": ["2026-10"],
	"2027-01": ["2027-01", "2026-10"],
} as const;

export function polarWebhookReader(pin: keyof typeof webhookVersions) {
	const accepted: readonly string[] = webhookVersions[pin];
	function acceptsVersion(value: string | undefined): value is string {
		return value !== undefined && accepted.includes(value);
	}

	/** Call only after verifying the signature on the exact bytes. */
	function map(
		payload: unknown,
		ctx: PolarContext,
		headerVersion: string | undefined,
	): PolarMapping {
		if (!acceptsVersion(headerVersion)) return unsupported;
		const parsed = envelope.safeParse(payload);
		if (!parsed.success || parsed.data.api_version !== headerVersion)
			return unsupported;
		const { data, type } = parsed.data;
		switch (type) {
			case "order.paid":
				return mapPolarOrder(data, ctx);
			case "refund.created":
			case "refund.updated":
				return mapPolarRefund(data, ctx);
			// order.refunded reports cumulative amounts and owns no refund ID.
			default:
				return ignored;
		}
	}

	return { acceptsVersion, map };
}

export const {
	acceptsVersion: acceptsPolarWebhookVersion,
	map: mapPolarWebhook,
} = polarWebhookReader(POLAR_API_VERSION);
