import { randomBytes } from "node:crypto";
import {
	type DropReason,
	errorBodySchema,
	isRevenueTime,
	revenueEventSchema,
	SESSION_ID_PATTERN,
	VISITOR_ID_PATTERN,
} from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { AppEnv } from "../app.js";
import type { SecretBox } from "../auth/secret-box.js";
import {
	clientAddress,
	createTrustedProxies,
	type TrustedProxies,
} from "../client-address.js";
import type { DropSink } from "../drops.js";
import { sendError } from "../errors.js";
import type { Identifier } from "../identify.js";
import { readCappedBody } from "../ingest.js";
import { writeRevenue } from "../revenue-write.js";
import type { NewRevenueEvent, RevenueStore } from "../store/revenue-store.js";
import type { Site, SiteStore } from "../store/site-store.js";
import type { StripeLinkStore } from "../store/stripe-link-store.js";
import {
	openStripeSecret,
	type StripeSecretStore,
} from "../store/stripe-secret-store.js";
import {
	type BodySlots,
	createBodySlots,
	DEFAULT_BODY_SLOTS,
	STRIPE_IPV6_ALLOCATION_PREFIX,
} from "./body-slots.js";
import { readStripeEvent } from "./event.js";
import type { StripeFailureWriter } from "./failure-writer.js";
import {
	handlerFor,
	type StripeContext,
	type StripeHandlers,
	type StripeRevenueRow,
} from "./handlers.js";
import { verifyStripeSignature } from "./signature.js";
import { STRIPE_API_VERSION } from "./version.js";

/**
 * The Stripe webhook (#29), `POST /v1/integrations/stripe/{site}`. What
 * Stripe does is in `docs/stripe-notes.md`, read on 2026-12-10.
 *
 * Stripe calls it, not a key holder, so the gate of /v1 lets it through
 * (`SIGNED_V1` in `auth/routes.ts`) and the signature is its gate. The steps run in this order.
 *
 * 1. At most STRIPE_MAX_BODIES_IN_FLIGHT requests read or hold a body at
 *    once, and one client address at most STRIPE_MAX_BODIES_PER_ADDRESS of
 *    them (`body-slots.ts`). STRIPE_KEPT_BODIES more are kept for a client
 *    address on Stripe's published list of webhook addresses (#318). The
 *    next is answered 429 before anything is read, and Stripe retries it.
 * 2. The body is read as bytes, up to 1 MiB, within STRIPE_BODY_TIME_LIMIT_MS,
 *    before anything about the site is looked up. The /v1 cap of 2 MiB is
 *    skipped for this route so a body over it is counted too.
 * 3. The site and its secrets are looked up, and one secret is opened for
 *    each mode. A mode with no secret opens a stand-in made at start instead.
 * 4. The signature is checked over those bytes against both, then its
 *    timestamp. An unknown site, an archived site, a site with no secret and
 *    a wrong signature all do steps 2 to 4 in full, so the work before the
 *    answer does not say which one it was.
 * 5. Only then is the refusal for the site decided, and the body read as
 *    JSON. It must be a snapshot event of the pinned major version, in the
 *    mode of the secret that matched.
 * 6. The handler of its type maps it to revenue rows or to one counted
 *    reason (#36). Each row is checked against the schema of
 *    `POST /v1/revenue` before anything is written, and a row that fails is
 *    counted as `stripe_unmappable`, so no event can make the route answer
 *    500. A row that passes is written by `writeRevenue`, the same function
 *    that route uses, with the site's lookback and the link of a paid
 *    user's checkout session. With no handler it is `ignored`, and counted.
 *
 * Every refusal after the cap is the same 400 with the fixed message. Each is
 * counted by day and reason through the drop counter of #66, for the site
 * when the path names one and for the install otherwise, so a stranger can
 * add rows only for sites that exist and for the install. A row that
 * contradicts the stored one is answered 200 and counted, because Stripe
 * would retry a 409 for three days and get the same answer. A failed write
 * is 500 so Stripe retries, and the retry is a duplicate.
 *
 * Nothing from the request is logged or answered. The request line names
 * the route pattern only. A secret is opened in memory for the check and
 * never leaves this function.
 */

/** The most bytes of an event the route reads. An assumption, see the notes. */
export const STRIPE_MAX_BODY_BYTES = 1024 * 1024;

/**
 * The most requests to this route that are reading or holding a body at
 * once from any client, for the whole server, the shared slots. The next
 * request is answered 429 before its body is read, and Stripe retries it.
 * See "Bursts and addresses" in the notes for what is assumed about how
 * many deliveries Stripe sends at once.
 */
export const STRIPE_MAX_BODIES_IN_FLIGHT = DEFAULT_BODY_SLOTS.shared;

/**
 * The slots beside those that only a client address on Stripe's published
 * list of webhook addresses can take (#318), so strangers who hold every
 * shared slot still leave room for Stripe. With them, at 1 MiB a body, the
 * route holds at most 20 MiB.
 */
export const STRIPE_KEPT_BODIES = DEFAULT_BODY_SLOTS.kept;

/**
 * The most of those one client address may hold, so the rest stay free for
 * Stripe. An address on Stripe's list holds at most this many in all, kept
 * and shared together. An IPv6 address counts by its /48 (#243). An
 * address that is not globally routable has no share of its own, see
 * `body-slots.ts`.
 */
export const STRIPE_MAX_BODIES_PER_ADDRESS = DEFAULT_BODY_SLOTS.perAddress;

/**
 * How long a body may take to arrive, shorter than ingest's 5 seconds,
 * because Stripe's bodies are small and a slow body is what holds a slot.
 * An assumption, see "Bursts and addresses" in the notes.
 */
export const STRIPE_BODY_TIME_LIMIT_MS = 2_000;

const SITE_ID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const requestIdHeader = z.object({
	"x-request-id": z.string().describe("Made by the server for each request."),
});

const errorResponse = (description: string) => ({
	description,
	content: { "application/json": { schema: errorBodySchema } },
	headers: requestIdHeader,
});

export const STRIPE_RESULTS = [
	"recorded",
	"ignored",
	"conflict",
	"counted",
	"held",
] as const;

const answerSchema = z
	.object({
		result: z
			.enum(STRIPE_RESULTS)
			.describe(
				"`recorded` means every row the event maps to was stored, filled in or found already stored. `ignored` means no handler takes the event's type, so nothing was written. `conflict` means a row said something else than the stored row of the same money, so it was not written and was counted as `stripe_conflict`. `counted` means a handler takes the type and the event means no row that can be stored, such as a checkout not paid yet, one for another site or a link from a payment intent to an invoice that may release held movements. The event is counted under its reason. `held` means a refund, dispute or either reversal was kept aside until its payment, with the payment's total with tax, is stored in the same currency (#265). It is counted by `GET /v1/sites/{id}/revenue/states` and stored when the payment comes.",
			),
	})
	.meta({ id: "StripeWebhookAnswer" });

export const stripeWebhookRoute = createRoute({
	method: "post",
	path: "/integrations/stripe/{site}",
	summary: "Receive one Stripe event",
	description: `Privacy refuses all deliveries with the same generic 400, even when a signature verifies. Called by Stripe, for one site. It needs no session and no API key. The \`Stripe-Signature\` header is its gate. The body is read as bytes, up to 1 MiB, and the signature is checked over those bytes before anything else reads them. The header must hold one \`t\` and at least one \`v1\`, an HMAC-SHA256 of \`t\`, \`.\` and the body keyed with the site's signing secret. Any \`v1\` may match. Other entries, such as \`v0\` and the debug entries, are ignored. The timestamp must be within 5 minutes of the server's clock. The body must then be a snapshot event (\`"object": "event"\`) of API version \`${STRIPE_API_VERSION}\` or another version of the same major release, and its \`livemode\` must be the mode of the secret that matched. A site has one secret for test mode and one for live, stored sealed by \`PUT /v1/sites/{id}/stripe/{mode}\`, which \`folkstats stripe connect\` calls (#42). A site that holds none has every delivery refused. When a delivery is verified and handled and answered 200, the time is kept for the mode and the endpoint whose secret verified it, and when a signature matches no held secret, that time is kept for the site, each at most once a minute, and \`GET /v1/sites/{id}/stripe\` answers both. Every refusal is the same 400 with no detail, and is counted by day and reason, for the site when the path names one, read by \`GET /v1/sites/{id}/drops\` and \`GET /v1/drops\`. The body is read before the site is looked up, and an unknown site, an archived site, a site with no secret and a wrong signature do the same lookups and checks before that 400. At most ${STRIPE_MAX_BODIES_IN_FLIGHT} requests to this route read or hold a body at once, for the whole server, and at most ${STRIPE_MAX_BODIES_PER_ADDRESS} of them from one globally routable client address (an IPv4-mapped address counts as its IPv4 address, and an IPv6 address counts by its /${STRIPE_IPV6_ALLOCATION_PREFIX}). Several addresses or several /${STRIPE_IPV6_ALLOCATION_PREFIX}s can still hold every one of those. ${STRIPE_KEPT_BODIES} more are kept for a client address on the list Stripe publishes for its webhook deliveries, which takes a kept one first and holds at most ${STRIPE_MAX_BODIES_PER_ADDRESS} in all. A kept slot only lets a body be read, and the signature check is the same. The next is answered 429 before its body is read. A body must arrive within ${STRIPE_BODY_TIME_LIMIT_MS / 1000} seconds. A verified event is mapped by its type to revenue rows, unique on the money object, so a replay or a retry writes nothing twice, through the same write as \`POST /v1/revenue\`. The types mapped are \`checkout.session.completed\`, \`checkout.session.async_payment_succeeded\` and \`checkout.session.async_payment_failed\` (#36), \`invoice.paid\` (#264), \`invoice_payment.paid\` (#336), \`refund.created\`, \`refund.updated\` and \`refund.failed\` (#265, #338), and \`charge.dispute.funds_withdrawn\` and \`charge.dispute.funds_reinstated\` (#337). A paid one-off checkout is one payment keyed on its payment intent, and a paid invoice of a subscription one payment or renewal keyed on the invoice. A refund that has succeeded is one refund keyed on its id, whose \`amount_minor\` is its amount scaled by its payment's ratio of the amount without tax to the total with tax, marked as estimated when that is not exact, with the amount as Stripe sent it kept in \`amount_with_tax_minor\`. A failed or canceled refund writes the refund and its reversal together at the refund's creation time. A dispute and its reversal are keyed separately on the dispute id and dated by each funds event. They use the same scaling as refunds. An inquiry moves nothing. For a dispute that was not won, a return needs one clear credit in the dispute currency. A direct payment wins. Otherwise a single invoice link gives the payment, and several leave movements held. Until the payment is stored with its total in the same currency each movement is held and answered \`held\`. Every other event of those types is counted under a reason and answered \`counted\`. Every count of this route is a count of deliveries, and Stripe may deliver one event more than once. An event of any other type is answered \`ignored\` and counted as \`stripe_ignored\`. The request and the answer are never logged beyond the route pattern and the status.`,
	request: {
		params: z.object({
			site: z.string().describe("The site's id."),
		}),
	},
	responses: {
		200: {
			description:
				"The event was verified, and recorded, ignored, or found to contradict a stored row.",
			content: { "application/json": { schema: answerSchema } },
			headers: requestIdHeader,
		},
		400: errorResponse(
			"Refused. The answer is the same whatever the reason. The reasons are a body over 1 MiB, too slow or of another content type, an unknown or archived site, a site with no secret, a missing or malformed signature header, no matching signature, a timestamp more than 5 minutes from the clock, a body that is not an event, a thin event, another major API version, and a mode that is not the secret's. Each is counted by its reason. In live mode Stripe retries it for up to three days.",
		),
		429: errorResponse(
			"As many requests as the route holds were reading a body, for the whole server or from this client address or its IPv6 /48. For an address on Stripe's published list, the kept slots were held too. Nothing was read or looked up, and it is counted as `stripe_busy` or `stripe_address_busy`. Stripe retries it.",
		),
		500: errorResponse(
			"An unexpected error, such as a row that could not be written. Stripe retries it, and a retry writes nothing twice.",
		),
	},
});

export interface StripeWebhookDeps {
	sites: SiteStore;
	secrets: StripeSecretStore;
	box: SecretBox;
	revenue: RevenueStore;
	/** What subscriptions' checkouts said (#264). */
	links: StripeLinkStore;
	/** Links the checkout session of a paid user, as `POST /v1/revenue` does (#18). */
	identifier: Pick<Identifier, "fromPayment">;
	drops: DropSink;
	/** Where the time of a failed signature is written beside the answer (review of #42). */
	failures: Pick<StripeFailureWriter, "mark">;
	handlers: StripeHandlers;
	/** The clock of the timestamp check and of the time received. */
	now: () => Date;
	/** How long a body may take. Defaults to STRIPE_BODY_TIME_LIMIT_MS. A test passes a short one. */
	bodyTimeLimitMs?: number;
	/** The slots for bodies in flight. Defaults to new ones with the default caps. */
	slots?: BodySlots;
	/** The proxies whose X-Forwarded-For names the client. Defaults to none. */
	trusted?: TrustedProxies;
}

export function mountStripeWebhook(
	v1: OpenAPIHono<AppEnv>,
	deps: StripeWebhookDeps,
): void {
	const slots = deps.slots ?? createBodySlots();
	const trusted = deps.trusted ?? createTrustedProxies([]);
	// A stand-in for a missing secret, made when the app starts and never
	// written anywhere. It is opened and checked like a real one, and a match
	// on it never counts, so a site with no secret costs what one with a
	// secret costs.
	// Both it and a real secret are shorter than the 64 byte block of
	// SHA-256, so the HMAC costs the same for either.
	const standInContext = "stripe-webhook:stand-in";
	const standIn = `${randomBytes(4).toString("hex")}${randomBytes(32).toString("base64url")}`;
	const sealedStandIn = deps.box.seal(standIn, standInContext);
	v1.openapi(stripeWebhookRoute, async (c) => {
		// The time of a signature that matched no held secret (review of #42),
		// written beside the answer by the writer, which logs a failed write and
		// is drained at shutdown. A stranger can cause it too, which `doctor`
		// says.
		const failed = (siteId: string, at: Date) => {
			deps.failures.mark(siteId, at);
		};
		const refuse = (siteId: string | null, reason: DropReason) => {
			deps.drops.note(siteId, reason);
			return sendError(c, "bad_request");
		};
		const handle = async () => {
			const body = await readCappedBody(
				c.req.raw,
				STRIPE_MAX_BODY_BYTES,
				deps.bodyTimeLimitMs ?? STRIPE_BODY_TIME_LIMIT_MS,
			);
			if (body === "body_too_large") return refuse(null, "stripe_too_large");
			if (typeof body === "string") return refuse(null, "stripe_unreadable");

			// The same lookups, openings and checks for every site id, so the
			// time of the answer says nothing about the site. Only a path that is
			// not an id skips the lookups, and its sender chose that.
			const { site: siteParam } = c.req.valid("param");
			const isId = SITE_ID.test(siteParam);
			const site = isId ? await deps.sites.get(siteParam) : null;
			const stored = isId ? await deps.secrets.list(siteParam) : [];
			// One opening for each mode, of the site's secret or of the stand-in.
			const slots = [false, true].map((livemode) => {
				const held = stored.find((entry) => entry.livemode === livemode);
				let secret: string | null = null;
				if (held === undefined) {
					// Opened for its cost only. Its text is already in memory.
					deps.box.open(sealedStandIn, standInContext);
				} else {
					secret = openStripeSecret(deps.box, siteParam, held);
				}
				const endpointId = held?.endpointId ?? null;
				return secret === null
					? { secret: standIn, livemode, real: false, endpointId }
					: { secret, livemode, real: true, endpointId };
			});
			const now = deps.now();
			const verified = verifyStripeSignature({
				body,
				header: c.req.header("stripe-signature"),
				secrets: slots.map((slot) => slot.secret),
				now,
			});
			if (site === null) return refuse(null, "stripe_unknown_site");
			if (site.archivedAt !== null) {
				return refuse(site.id, "stripe_archived_site");
			}
			// Keep the same public refusal and signature work. Do not reach
			// the mapper, held movements or customer resolution, even on retry.
			if (
				site.settings.analytics_mode !== "extended" ||
				!slots.some((slot) => slot.real)
			) {
				return refuse(site.id, "stripe_no_secret");
			}
			if (!verified.ok) {
				const reasons = {
					bad_header: "stripe_bad_header",
					bad_signature: "stripe_bad_signature",
					expired: "stripe_expired",
				} as const;
				if (verified.reason === "bad_signature") failed(site.id, now);
				return refuse(site.id, reasons[verified.reason]);
			}
			const slot = slots[verified.secretIndex];
			// A match on the stand-in is never a match.
			if (slot === undefined || !slot.real) {
				failed(site.id, now);
				return refuse(site.id, "stripe_bad_signature");
			}
			const mode = slot.livemode;

			const reading = readStripeEvent(body);
			if (reading.kind === "not_event")
				return refuse(site.id, "stripe_not_event");
			if (reading.kind === "unsupported") {
				return refuse(site.id, "stripe_unsupported");
			}
			const { event } = reading;
			if (event.livemode !== mode)
				return refuse(site.id, "stripe_mode_mismatch");
			// Every answer below is 200. Before it is sent, the time of the last
			// delivery that was verified and handled is written for the endpoint
			// whose secret verified it, which `doctor` reads (#42). A delivery
			// refused or answered 500 is never counted as one that works.
			// Written at most once a minute. A failed write is a 500, as any
			// failed write here is, and Stripe retries the delivery.
			const handled = async (result: (typeof STRIPE_RESULTS)[number]) => {
				await deps.secrets.markVerified(site.id, mode, slot.endpointId, now);
				return c.json({ result }, 200);
			};

			const handler = handlerFor(deps.handlers, event.type);
			if (handler === null) {
				// Answered 200, so Stripe never sends it again. Counted, so a person sees it.
				deps.drops.note(site.id, "stripe_ignored");
				return await handled("ignored");
			}
			const context: StripeContext = {
				site,
				livemode: event.livemode,
				settings: site.settings.stripe,
				lookbackDays: site.settings.attribution_lookback_days,
				now,
				links: deps.links,
				revenue: deps.revenue,
			};
			const mapping = await handler(event, context);
			if (mapping.kind === "counted") {
				deps.drops.note(site.id, mapping.reason);
				// Held refunds the event ended, such as those of another site's
				// payment (#265).
				for (const reason of mapping.alsoCounted ?? []) {
					deps.drops.note(site.id, reason);
				}
				// Notes beside an event that kept something without money, such
				// as a subscription checkout's link (#264).
				for (const reason of mapping.notes ?? []) {
					deps.drops.note(site.id, reason);
				}
				return await handled("counted");
			}
			if (mapping.rows.length === 0) {
				// A handler counts an event that means no row. An empty list
				// would be a fourth outcome, so it is counted too.
				deps.drops.note(site.id, "stripe_unmappable");
				return await handled("counted");
			}
			let conflict = false;
			let written = 0;
			let held = 0;
			const write = async (rows: readonly StripeRevenueRow[]) => {
				for (const row of rows) {
					const money = storableRow(row, site, event.livemode, now);
					if (money === null) {
						deps.drops.note(site.id, "stripe_unmappable");
						continue;
					}
					written += 1;
					const outcome = await writeRevenue(
						{ store: deps.revenue, identifier: deps.identifier },
						site,
						money,
					);
					if (outcome.outcome === "disabled")
						throw new Error("Cannot write money for a Privacy site.");
					if (outcome.outcome === "conflict") {
						conflict = true;
						deps.drops.note(site.id, "stripe_conflict");
					}
					if (outcome.outcome === "held") held += 1;
					for (let i = 0; i < (outcome.heldStored ?? 0); i++) {
						deps.drops.note(site.id, "revenue_held_refund_stored");
					}
				}
			};
			await write(mapping.rows);
			// Rows worked out only once the first rows were written (#264), by
			// the same checks and the same write.
			if (written > 0 && !conflict && mapping.afterWrite !== undefined) {
				await write(await mapping.afterWrite());
			}
			if (written > 0 && !conflict && mapping.cleanup !== undefined) {
				await mapping.cleanup();
			}
			// A note says what was left off stored money, so it is counted only
			// when this delivery stored, filled or found its row, never beside a
			// conflict or a refused row. Like every count of the webhook it is
			// counted for each delivery, and Stripe may deliver one event more
			// than once.
			if (written > 0 && !conflict) {
				for (const reason of mapping.notes ?? []) {
					deps.drops.note(site.id, reason);
				}
			}
			if (conflict) return await handled("conflict");
			if (held > 0 && held === written) {
				// A refund held for its payment (#265). It looks once more
				// whether the payment is another site's, which a checkout may
				// have said meanwhile.
				const dropped =
					mapping.afterHold === undefined ? null : await mapping.afterHold();
				if (dropped !== null) {
					if (dropped !== "already_counted") deps.drops.note(site.id, dropped);
					return await handled("counted");
				}
				return await handled("held");
			}
			return await handled(written === 0 ? "counted" : "recorded");
		};
		// Decided before anything is read or anything about the site is known,
		// so it says nothing about any site. The address goes into a keyed hash
		// at once and is not kept, and whether it is on Stripe's list (#318) is
		// decided in memory and not kept either.
		const slot = slots.take(
			clientAddress(
				c.env.incoming.socket.remoteAddress,
				c.req.header("x-forwarded-for"),
				trusted,
			),
		);
		if (!slot.ok) {
			deps.drops.note(
				null,
				slot.reason === "server" ? "stripe_busy" : "stripe_address_busy",
			);
			return sendError(c, "rate_limited");
		}
		try {
			return await handle();
		} finally {
			slot.release();
		}
	});
}

/**
 * The row a handler returned, as the revenue store takes it, or null when
 * `POST /v1/revenue` would refuse it (#36). The route's own schema
 * (`revenueEventSchema`) and its time bound decide, so a field the database
 * would refuse, such as a currency in lower case or a ref with a character
 * the table does not take, is caught here and counted, never written and
 * never answered 500, which Stripe would retry for three days.
 */
export function storableRow(
	row: StripeRevenueRow,
	site: Site,
	livemode: boolean,
	now: Date,
): NewRevenueEvent | null {
	const at = row.occurredAt.getTime();
	if (!Number.isFinite(at)) return null;
	const occurredAt = row.occurredAt.toISOString();
	if (!isRevenueTime(occurredAt, now)) return null;
	const ids = row.explicitIds ?? null;
	const body = {
		site: site.siteKey,
		provider: "stripe",
		provider_object_id: row.providerObjectId,
		type: row.type,
		...(row.paymentObjectId === null
			? {}
			: { payment_object_id: row.paymentObjectId }),
		occurred_at: occurredAt,
		amount_minor: row.amountMinor,
		...(row.amountWithTaxMinor === null || row.amountWithTaxMinor === undefined
			? {}
			: { amount_with_tax_minor: row.amountWithTaxMinor }),
		currency: row.currency,
		...(row.settledAmountMinor === null
			? {}
			: { settled_amount_minor: row.settledAmountMinor }),
		...(row.settledCurrency === null
			? {}
			: { settled_currency: row.settledCurrency }),
		livemode,
		...(row.customerRef === null ? {} : { customer_ref: row.customerRef }),
		...(row.subscriptionRef === null
			? {}
			: { subscription_ref: row.subscriptionRef }),
		...(row.productRef === null ? {} : { product_ref: row.productRef }),
		...(row.userId === null ? {} : { user_id: row.userId }),
		...(ids === null
			? {}
			: { visitor_id: ids.visitorId, session_id: ids.sessionId }),
	};
	if (!revenueEventSchema.safeParse(body).success) return null;
	// Ids held aside (#277) are held to the same rules as explicit ids, and
	// left off when they break one. They never refuse the money.
	const { heldIds: held = null, ...rest } = row;
	const heldIds =
		held !== null &&
		VISITOR_ID_PATTERN.test(held.visitorId) &&
		SESSION_ID_PATTERN.test(held.sessionId)
			? held
			: null;
	return {
		...rest,
		explicitIds: ids,
		...(heldIds === null ? {} : { heldIds }),
		siteId: site.id,
		provider: "stripe",
		livemode,
		receivedAt: now,
	};
}
