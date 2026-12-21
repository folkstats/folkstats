import {
	ATTRIBUTION_BASES,
	ATTRIBUTION_STATES,
	errorBodySchema,
	isRevenueTime,
	polarMovementSchema,
	REVENUE_OUTCOMES,
	revenueEventSchema,
} from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { AppEnv } from "./app.js";
import { onlySiteOf } from "./auth/access.js";
import type { DropSink } from "./drops.js";
import { sendError, sendPrivacyRefusal } from "./errors.js";
import type { Identifier } from "./identify.js";
import { writeRevenue } from "./revenue-write.js";
import type { Attribution, RevenueStore } from "./store/revenue-store.js";
import type { SiteStore } from "./store/site-store.js";

/**
 * Revenue events (#14). A site's own billing system, or later the Stripe
 * adapter (#36), reports one movement of money in a shape no provider owns.
 *
 * - The route needs an API key with the `revenue` scope (the rule is in
 *   `auth/keys.ts`), or the owner's session. An `ingest` key is refused, so a
 *   leaked ingest key cannot invent money. A key restricted to a site is
 *   refused with 403 when the body names another site key, whether that key
 *   names a site or not.
 * - The body is checked against the strict schema in `packages/core`. An
 *   unknown key is refused, so a misspelt money field is never dropped.
 * - `occurred_at` is from 2000-01-01 up to five minutes ahead of the clock.
 *   The schema holds the floor and this route the clock's bound.
 * - The row is written before the answer, unique on the money object and
 *   the kind of movement. A repeat may add what the stored row lacks and never
 *   changes what it holds (`decideRepeat` in `store/revenue-store.ts`). It is
 *   `duplicate` when it adds nothing, `updated` when it fills a field, and 409
 *   when it says something else. A duplicate and a 409 write nothing.
 * - Money is resolved to an account in the same transaction (#18), and the
 *   answer holds the row's attribution, with the kind of unexplained money
 *   when it has no touches (#24). A user id with the checkout's ids
 *   links the checkout session to the user after the write, unless the
 *   event was a conflict.
 * - Nothing a request holds is logged, and the answer holds the outcome,
 *   whether a refund's payment is known and the stored attribution, and
 *   nothing from the request.
 */

const requestIdHeader = z.object({
	"x-request-id": z.string().describe("Made by the server for each request."),
});

const errorResponse = (description: string) => ({
	description,
	content: { "application/json": { schema: errorBodySchema } },
	headers: requestIdHeader,
});

const attributionSchema = z
	.object({
		state: z
			.enum(ATTRIBUTION_STATES)
			.describe(
				"`attributed` when a first touch was found or copied. Otherwise one of the three kinds of unexplained money (#24), and the money is stored and counted all the same. `before_install` when the payer's first money moved before the earliest stored time of an event of the site, `no_web_session` when the money resolved to an account that had no session at or before it, and `unattributed` for everything else. Unexplained money is resolved again when a link for its user arrives, by an hourly pass for `attribution_settle_days` after the server received it, and by the recompute.",
			),
		basis: z
			.enum(ATTRIBUTION_BASES)
			.nullable()
			.describe(
				"How the money was resolved. `user` through the account's linked sessions, `session` through the checkout session alone, `customer` copied from the customer's snapshot, `payment` copied from the payment a refund, dispute or reversal is about. Null when nothing could resolve it yet, and then a repeat that brings `user_id`, `customer_ref` or the checkout's ids resolves it. Attributed money is fixed.",
			),
	})
	.meta({ id: "RevenueAttribution" });

const answerSchema = z
	.object({
		outcome: z
			.enum(REVENUE_OUTCOMES)
			.describe(
				"`stored` means the row was written. `duplicate` means the site already holds this money object and movement and the event adds nothing to it, so nothing was written. `updated` means the event filled fields the stored row lacked, such as a settled amount, and changed nothing it held.",
			),
		payment_known: z
			.boolean()
			.optional()
			.describe(
				"For a refund, a dispute or either reversal only. Whether the payment it names is stored, in the same site, provider and mode. False is not an error. The row is stored and stays flagged until the payment arrives. True only confirms existence. Read payment_issues in the revenue rows to check currency, amount and attribution.",
			),
		attribution: attributionSchema
			.nullable()
			.describe(
				"Whether the stored row is attributed, and how, after this event. Null for a row stored before attribution existed that this event did not change. The touches themselves are never in this answer, so a key that writes money cannot read a user's sources, campaigns, landing pages or sessions through it. It still learns whether the money it names resolves and how, which for a user id it names says whether that user has a labelled session at or before `occurred_at`. A key with `read` reads the touches through the revenue reports (#65).",
			),
	})
	.meta({ id: "RevenueAnswer" });

export const revenueRoute = createRoute({
	method: "post",
	path: "/revenue",
	summary: "Report one revenue event",
	description:
		"Privacy refuses every transaction, including test money and retries, before recording, attributing or linking it. Takes one movement of money from a site's own billing system or a payment provider, which is a payment, a renewal, a refund, a dispute or either reversal. Needs an API key in `Authorization: Bearer` with the `revenue` scope, or the owner's session with its CSRF token. A key with only `ingest` is refused, so a leaked ingest key cannot invent money. A key restricted to one site is refused with 403 when the body names another site key. Amounts are whole numbers in the currency's minor unit, excluding tax, and never negative. The type says which way the money went. Live and test money are stored apart. `occurred_at` is from 2000-01-01T00:00:00Z up to five minutes ahead of the server's clock, and any other time is refused with 400. A row is unique on the site, the provider, `livemode`, `provider_object_id` and the kind of movement, where a payment and a renewal are one kind. A repeat about a stored object may add what the row lacks and never changes what it holds. A retry or a replay that adds nothing is answered `duplicate` and writes nothing, so a retry is always safe. A repeat that fills the settled pair, `amount_with_tax_minor`, `user_id`, `customer_ref`, `subscription_ref` or `product_ref` where the row has none is answered `updated`. `amount_with_tax_minor` is optional. For a payment or a renewal it is the total with tax, which a Stripe refund of that payment is scaled by (#265), so sending a Stripe payment again with it, as provider `stripe` and its payment intent, releases the refunds held for it. For a refund, a dispute or a reversal it is stored beside `amount_minor`, which this route never scales, because the sender knows its own tax. A repeat with a different type, amount, currency or payment, or with an `amount_with_tax_minor`, a settled pair, `user_id`, `customer_ref` or `subscription_ref` other than the one stored, is refused with 409 and writes nothing. So one invoice sent once as a payment and once as a renewal is a 409, and a sender must give an invoice one type every time. A refund or dispute and its reversal use the same object id with different types. A manual write that would replace half of a waiting Stripe refund pair is refused with 409. Another `product_ref` keeps the stored one, because an invoice can carry several prices, and `occurred_at` keeps the stored time. A refund, a dispute and either reversal name the payment they are about, and are stored even when that payment is not, with `payment_known` false. Money is attributed when it is stored. A row with `user_id` resolves through the sessions linked to that user. `visitor_id` and `session_id`, the ids of the checkout's session, count when they name a stored session of the site under that visitor id whose visitor id is not marked as shared, however old the session is, and are otherwise ignored. With a user id they add the checkout session to the user's, and for live money only, and only when the session started inside the site's `attribution_lookback_days` window before the server received the money, whatever `occurred_at` says, they link it to the user with the proof `backend`. So a `revenue` key, like an `ingest` key, can link a recent session to a user and can mark a visitor id as shared. Test money never writes a link. Alone they resolve through that session only, or through its user when an identify linked it. A visitor id is never joined to other sessions. The first touch is the earliest labelled session at or before `occurred_at`, and the last touch the latest one in the site's `attribution_lookback_days` window that is not Direct, else Direct. The customer's earliest payment that resolves gives the customer its touches, and the customer's payments, renewals and refunds that moved no earlier copy them from there without resolving again. Money that moved before the customer's snapshot was taken resolves from its own sessions and takes the customer's snapshot over. The answer holds the state and the basis only, never a touch. A refund, a dispute or a reversal whose payment is stored copies the payment's. Labels are copied, so a later change to the source rules changes nothing stored. Unknown keys are refused. The answer holds nothing from the request.",
	request: {
		body: {
			required: true,
			content: { "application/json": { schema: revenueEventSchema } },
		},
	},
	responses: {
		200: {
			description:
				"The event was checked, and stored, filled into the stored row, or found there already.",
			content: { "application/json": { schema: answerSchema } },
			headers: requestIdHeader,
		},
		400: errorResponse(
			"The body could not be read or does not match the schema, such as a fractional or negative amount, a refund without its payment, an `occurred_at` before 2000 or more than five minutes ahead of the server's clock, or an unknown key. A validation failure names schema fields only, never a value or a key from the request. Nothing is written.",
		),
		401: errorResponse(
			"No live session of the owner and no live API key. Sign in first (#47), or send a key (#55).",
		),
		403: errorResponse(
			"Unavailable in Privacy mode. An API key without the `revenue` scope, a key restricted to one site and a body that names another site key, or the owner's cookie without its CSRF token. Nothing is written.",
		),
		404: errorResponse("The site key names no site, or the site is archived."),
		409: errorResponse(
			"The site holds this money object and movement and the event says something else about it, such as another type, amount, currency, payment, settled pair, `user_id`, `customer_ref` or `subscription_ref`. Nothing is written.",
		),
		500: errorResponse("An unexpected error. Every route can answer this."),
	},
});

export interface RevenueRouteDeps {
	sites: SiteStore;
	store: RevenueStore;
	/** Links the checkout session of a paid user (#18). */
	identifier: Pick<Identifier, "fromPayment">;
	/** The clock. A test sets it. */
	now: () => Date;
	/**
	 * Counts a held refund that this route's row ended (#265), as
	 * `revenue_held_refund_stored`, so it never leaves in silence.
	 */
	drops: DropSink;
}

export function mountRevenueRoutes(
	v1: OpenAPIHono<AppEnv>,
	deps: RevenueRouteDeps,
): void {
	v1.openapi(revenueRoute, async (c) => {
		const body = c.req.valid("json");
		const now = deps.now();
		// The schema holds the floor. The bound ahead needs the clock.
		if (!isRevenueTime(body.occurred_at, now)) {
			return sendError(c, "validation_failed", ["occurred_at"]);
		}
		const only = onlySiteOf(c);
		const site = await deps.sites.findBySiteKey(body.site);
		// A key restricted to a site learns nothing about other site keys.
		if (
			only !== null &&
			(site === null || site.id.toLowerCase() !== only.toLowerCase())
		) {
			return sendError(c, "forbidden");
		}
		if (site === null || site.archivedAt !== null) {
			return sendError(c, "not_found");
		}
		// Use the same Polar object identity and movement as the signed
		// webhook. Preserve legacy custom providers on unconfigured sites.
		if (
			site.settings.polar &&
			body.provider === "polar" &&
			!polarMovementSchema.safeParse({
				provider_object_id: body.provider_object_id,
				type: body.type,
				payment_object_id: body.payment_object_id ?? null,
				amount_minor: body.amount_minor,
				currency: body.currency,
				occurred_at: new Date(body.occurred_at).toISOString(),
			}).success
		)
			return sendError(c, "validation_failed", [
				"provider_object_id",
				"type",
				"payment_object_id",
			]);
		// The one write of money, shared with Stripe and Polar (#36, #453), so
		// the lookback and the link of a paid user's checkout session are the
		// same whichever door the money came through.
		const written = await writeRevenue(
			{ store: deps.store, identifier: deps.identifier },
			site,
			{
				siteId: site.id,
				provider: body.provider,
				providerObjectId: body.provider_object_id,
				type: body.type,
				paymentObjectId: body.payment_object_id ?? null,
				occurredAt: new Date(body.occurred_at),
				receivedAt: now,
				amountMinor: body.amount_minor,
				amountWithTaxMinor: body.amount_with_tax_minor ?? null,
				currency: body.currency,
				settledAmountMinor: body.settled_amount_minor ?? null,
				settledCurrency: body.settled_currency ?? null,
				livemode: body.livemode,
				customerRef: body.customer_ref ?? null,
				subscriptionRef: body.subscription_ref ?? null,
				productRef: body.product_ref ?? null,
				userId: body.user_id ?? null,
				explicitIds:
					body.visitor_id === undefined || body.session_id === undefined
						? null
						: { visitorId: body.visitor_id, sessionId: body.session_id },
			},
		);
		if (written.outcome === "disabled") return sendPrivacyRefusal(c);
		if (written.outcome === "conflict") return sendError(c, "conflict");
		for (let i = 0; i < (written.heldStored ?? 0); i++) {
			deps.drops.note(site.id, "revenue_held_refund_stored");
		}
		// Only a scaled refund is ever held (#265), and only the Stripe
		// webhook sends one. This route never does.
		if (written.outcome === "held") {
			throw new Error("A revenue event of this route was held.");
		}
		return c.json(
			{
				outcome: written.outcome,
				...(written.paymentKnown === null
					? {}
					: { payment_known: written.paymentKnown }),
				attribution: presentAttribution(written.attribution),
			},
			200,
		);
	});
}

/** The stored attribution as the answer shows it: its state and basis only. */
export function presentAttribution(attribution: Attribution | null) {
	return attribution === null
		? null
		: { state: attribution.state, basis: attribution.basis };
}
