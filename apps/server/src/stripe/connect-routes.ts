import { errorBody, errorBodySchema } from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { AppEnv } from "../app.js";
import { accessOf } from "../auth/access.js";
import { scopeAllows } from "../auth/keys.js";
import type { SecretBox } from "../auth/secret-box.js";
import {
	failedFields,
	sendError,
	sendPrivacyRefusal,
	sendValidationFailure,
} from "../errors.js";
import type { Site, SiteStore } from "../store/site-store.js";
import {
	openStripeSecret,
	type StoredStripeSecret,
	type StripeSecretStore,
	sealStripeSecret,
} from "../store/stripe-secret-store.js";
import {
	type StripeHandlers,
	sameEventTypes,
	stripeEventTypes,
} from "./handlers.js";
import { MIN_STRIPE_SECRET_CHARS } from "./signature.js";
import { STRIPE_API_VERSION } from "./version.js";

/**
 * A site's connection to Stripe (#42). `GET /v1/sites/{id}/stripe` says what
 * `folkstats stripe connect` needs to create the site's webhook
 * endpoint at Stripe, and what the server holds for each mode.
 * `PUT /v1/sites/{id}/stripe/{mode}` stores the signing secret Stripe
 * answered with when it created the endpoint, sealed with the secret box of
 * #55 under the context of #29, or records a new event set for the endpoint
 * whose secret is held.
 *
 * The command calls Stripe with the operator's restricted key, which the
 * server never sees. The server only stores what the command sends it.
 *
 * The secret is never in an answer, an error body or a log line. A
 * validation failure names schema fields only, as every route's does.
 */

const requestIdHeader = z.object({
	"x-request-id": z.string().describe("Made by the server for each request."),
});

const errorResponse = (description: string) => ({
	description,
	content: { "application/json": { schema: errorBodySchema } },
	headers: requestIdHeader,
});

const MODES = ["test", "live"] as const;
type Mode = (typeof MODES)[number];

/** An endpoint id as Stripe writes it, `we_` and letters and digits. Its shape past the prefix is an assumption, see the notes. */
export const STRIPE_ENDPOINT_ID = /^we_[A-Za-z0-9]{1,252}$/;

/**
 * A signing secret as Stripe makes it, `whsec_` and then letters, digits,
 * `_` or `-` (review of #42). The docs show `whsec_` and letters and digits.
 * The rest of the shape and the length are not documented, so the fake's
 * base64url and a bound of 255 are the project's choice.
 */
export const STRIPE_SIGNING_SECRET = /^whsec_[A-Za-z0-9_-]{16,249}$/;
export const STRIPE_SECRET_MAX_CHARS = 255;

/** An event type as Stripe names it, such as `checkout.session.completed`. */
const EVENT_TYPE = /^[a-z0-9_]+(?:\.[a-z0-9_]+)*$/;

/** The most event types a set holds, the limit of the stored column. */
export const MAX_EVENT_TYPES = 64;

const eventTypesSchema = z
	.array(z.string().max(100).regex(EVENT_TYPE))
	.min(1)
	.max(MAX_EVENT_TYPES);

const modeSchema = z
	.object({
		secret_held: z
			.boolean()
			.describe("Whether the server holds a signing secret for this mode."),
		secret_opens: z
			.boolean()
			.describe(
				"Whether the held secret opens with the server's METRICS_ENCRYPTION_KEY. A secret that does not open verifies no delivery. False when none is held.",
			),
		endpoint_id: z
			.string()
			.nullable()
			.describe(
				"The id of the endpoint at Stripe the secret belongs to, or null.",
			),
		event_types: z
			.array(z.string())
			.nullable()
			.describe(
				"The event types the endpoint was created or last updated with, as the command reported them, or null.",
			),
		events_current: z
			.boolean()
			.nullable()
			.describe(
				"Whether `event_types` is the server's set. False means the endpoint misses a type the server now maps, or holds one it no longer does, and `folkstats stripe connect` run again updates it. Null when no secret is held.",
			),
		connected_at: z
			.string()
			.nullable()
			.describe("When the secret was stored, or null."),
		last_verified_at: z
			.string()
			.nullable()
			.describe(
				"When the last delivery that was verified with this secret and handled was answered, to the minute, or null when none has been since it was stored. A delivery refused or answered 500 does not count.",
			),
		last_failed_at: z
			.string()
			.nullable()
			.describe(
				"When a delivery to the site's webhook address last carried a signature that matched no held secret, to the minute, or null. It is kept for the site and shown on each mode, and anyone can cause one by posting to the address.",
			),
	})
	.meta({ id: "StripeModeConnection" });

const connectionSchema = z
	.object({
		site_id: z.uuid(),
		can_connect: z
			.boolean()
			.describe(
				"Whether the site is active and this caller may store a Stripe signing secret. The write checks both again.",
			),
		api_version: z
			.string()
			.describe(
				"The Stripe API version the endpoint must be created with, the version the webhook reads.",
			),
		event_types: z
			.array(z.string())
			.describe(
				"The event types the endpoint subscribes to. They are the types the webhook has a handler for, in code point order, and nothing else.",
			),
		webhook_url: z
			.string()
			.nullable()
			.describe(
				"The address Stripe delivers to, made from the server's METRICS_PUBLIC_URL and the site's id. Null when the server has no public URL.",
			),
		modes: z.object({ test: modeSchema, live: modeSchema }),
	})
	.meta({ id: "StripeConnection" });

const putBodySchema = z
	.object({
		endpoint_id: z
			.string()
			.max(255)
			.regex(STRIPE_ENDPOINT_ID)
			.describe("The id of the endpoint at Stripe, such as `we_...`."),
		event_types: eventTypesSchema.describe(
			"The event types the endpoint subscribes to. Must be the server's set from `GET /v1/sites/{id}/stripe`.",
		),
		signing_secret: z
			.string()
			.min(MIN_STRIPE_SECRET_CHARS)
			.max(STRIPE_SECRET_MAX_CHARS)
			.regex(STRIPE_SIGNING_SECRET)
			.optional()
			.describe(
				"The endpoint's signing secret, which Stripe returns only when it creates the endpoint. Stored sealed and never answered. Left out to record a new event set for the endpoint whose secret is already held.",
			),
		other_site_on_account: z
			.boolean()
			.default(false)
			.describe(
				"True when the Stripe account already holds an endpoint this tool made for another site. A new secret for a site that takes every untagged checkout is then refused, see the 409 answer. The caller reports it, so it guards against a mistake in setup and not against a caller who sends false.",
			),
	})
	.strict()
	.meta({ id: "PutStripeConnection" });

const idParam = z
	.uuid()
	.describe("The site's id, a UUID made by the database.");

const ACCESS_NOTE =
	"A key restricted to another site gets 404. A write made with the session's cookie also needs its CSRF token in `x-csrf-token`.";

export const getStripeConnectionRoute = createRoute({
	method: "get",
	path: "/sites/{id}/stripe",
	summary: "Show a site's connection to Stripe",
	description: `Only Extended analytics can connect to Stripe. What \`folkstats stripe connect\` needs to create the site's webhook endpoint at Stripe (the event types, the API version and the address), and for each mode whether a signing secret is held, for which endpoint, with which event types, and when a delivery last matched it. Never the secret. Needs the owner's session, or an API key with the \`read\` scope. ${ACCESS_NOTE}`,
	request: { params: z.object({ id: idParam }) },
	responses: {
		200: {
			description: "The site's connection.",
			content: { "application/json": { schema: connectionSchema } },
			headers: requestIdHeader,
		},
		400: errorResponse("The id is not a UUID. `fields` names `id`."),
		401: errorResponse(
			"No live session of the owner and no live API key. Sign in first (#47), or send a key (#55).",
		),
		403: errorResponse(
			"Unavailable in Privacy mode. An API key without the `read` scope.",
		),
		404: errorResponse(
			"No site has this id, or an API key restricted to another site asked for it.",
		),
		500: errorResponse("An unexpected error. Every route can answer this."),
	},
});

/** The fixed messages of this route's refusals. */
const ARCHIVED = "Restore the archived site before connecting Stripe.";
export const STALE_EVENT_TYPES =
	"The event types are not the server's set. Create or update the endpoint with the event_types of GET /v1/sites/{id}/stripe.";
export const TAKES_UNTAGGED =
	"Another site's endpoint is on this Stripe account, so this site must set require_site_tag or name its products in its stripe setting first, or both sites would store one untagged checkout.";
export const NO_SECRET_FOR_ENDPOINT =
	"No signing secret is held for this endpoint, so the request must carry the endpoint's signing_secret.";

export const putStripeConnectionRoute = createRoute({
	method: "put",
	path: "/sites/{id}/stripe/{mode}",
	summary: "Store a site's Stripe signing secret for one mode",
	description: `Only Extended analytics can provision this credential. Stores the signing secret of the site's endpoint at Stripe for \`test\` or \`live\` mode, sealed with METRICS_ENCRYPTION_KEY, with the endpoint's id and event types, and replaces the one held. From then on the webhook \`POST /v1/integrations/stripe/{site}\` verifies that mode's deliveries with it. Without \`signing_secret\` it records a new event set for the endpoint whose secret is held and keeps the secret. \`folkstats stripe connect\` calls it. The event types must be the server's set, so no endpoint is stored that subscribes to a type the webhook would answer \`ignored\`. The secret is never answered, logged or named in an error. Needs the owner's session, or an API key with both the \`manage\` and the \`revenue\` scope, because whoever holds a signing secret can sign events that write money. A key with only one of them gets 403. The secret must start with \`whsec_\` and be 22 to 255 characters of letters, digits, \`_\` and \`-\`. ${ACCESS_NOTE}`,
	request: {
		params: z.object({
			id: idParam,
			mode: z.enum(MODES).describe("`test` or `live`."),
		}),
		body: {
			required: true,
			content: { "application/json": { schema: putBodySchema } },
		},
	},
	responses: {
		200: {
			description: "The site's connection as it is now.",
			content: { "application/json": { schema: connectionSchema } },
			headers: requestIdHeader,
		},
		400: errorResponse(
			"The id, the mode or the body does not match the schema. `fields` names schema fields only, never a value.",
		),
		401: errorResponse(
			"No live session of the owner and no live API key. Sign in first (#47), or send a key (#55).",
		),
		403: errorResponse(
			"Unavailable in Privacy mode. Signed in with the cookie, but the CSRF token is missing or wrong, or an API key without both the `manage` and the `revenue` scope.",
		),
		404: errorResponse(
			"No site has this id, or an API key restricted to another site asked for it.",
		),
		409: errorResponse(
			`Refused, with one of four fixed messages. "${ARCHIVED}" "${STALE_EVENT_TYPES}" "${TAKES_UNTAGGED}" "${NO_SECRET_FOR_ENDPOINT}"`,
		),
		500: errorResponse("An unexpected error. Every route can answer this."),
	},
});

export interface StripeConnectDeps {
	sites: SiteStore;
	secrets: StripeSecretStore;
	box: SecretBox;
	/** The webhook's own handlers, so the set answered is the set handled. */
	handlers: StripeHandlers;
	/** `METRICS_PUBLIC_URL`, an origin. */
	publicUrl?: string | undefined;
	now: () => Date;
}

/** True when a site takes a checkout with no `mm_site` as its own. */
export function takesUntagged(site: Site): boolean {
	const stripe = site.settings.stripe;
	return !stripe.require_site_tag && stripe.products.length === 0;
}

export function mountStripeConnectRoutes(
	v1: OpenAPIHono<AppEnv>,
	deps: StripeConnectDeps,
): void {
	const serverSet = stripeEventTypes(deps.handlers);
	const webhookUrl = (siteId: string): string | null => {
		if (deps.publicUrl === undefined || deps.publicUrl === "") return null;
		const origin = new URL(deps.publicUrl).origin;
		return `${origin}/v1/integrations/stripe/${siteId}`;
	};
	const modeOf = (site: Site, held: StoredStripeSecret | undefined) => {
		if (held === undefined) {
			return {
				secret_held: false,
				secret_opens: false,
				endpoint_id: null,
				event_types: null,
				events_current: null,
				connected_at: null,
				last_verified_at: null,
				last_failed_at: null,
			};
		}
		return {
			secret_held: true,
			secret_opens: openStripeSecret(deps.box, site.id, held) !== null,
			endpoint_id: held.endpointId,
			event_types: held.eventTypes,
			events_current:
				held.eventTypes !== null && sameEventTypes(held.eventTypes, serverSet),
			connected_at: held.createdAt.toISOString(),
			last_verified_at: held.lastVerifiedAt?.toISOString() ?? null,
			last_failed_at: held.lastFailedAt?.toISOString() ?? null,
		};
	};
	const connection = async (c: Context<AppEnv>, site: Site) => {
		const access = accessOf(c);
		const canConnect =
			site.archivedAt === null &&
			(access.kind === "owner" ||
				(scopeAllows(access.scopes, "manage") &&
					scopeAllows(access.scopes, "revenue")));
		const held = await deps.secrets.list(site.id);
		return {
			site_id: site.id,
			can_connect: canConnect,
			api_version: STRIPE_API_VERSION,
			event_types: serverSet,
			webhook_url: webhookUrl(site.id),
			modes: {
				test: modeOf(
					site,
					held.find((row) => !row.livemode),
				),
				live: modeOf(
					site,
					held.find((row) => row.livemode),
				),
			},
		};
	};
	const refuse = (c: Context<AppEnv>, message: string) =>
		c.json(errorBody("conflict", message, c.get("requestId")), 409);

	v1.openapi(getStripeConnectionRoute, async (c) => {
		const site = await deps.sites.get(c.req.valid("param").id);
		if (site === null) return sendError(c, "not_found");
		if (site.settings.analytics_mode !== "extended")
			return sendPrivacyRefusal(c);
		return c.json(await connection(c, site), 200);
	});

	v1.openapi(
		putStripeConnectionRoute,
		async (c) => {
			const { id, mode } = c.req.valid("param");
			const body = c.req.valid("json");
			const site = await deps.sites.get(id);
			if (site === null) return sendError(c, "not_found");
			if (site.settings.analytics_mode !== "extended")
				return sendPrivacyRefusal(c);
			if (site.archivedAt !== null) return refuse(c, ARCHIVED);
			const livemode = (mode as Mode) === "live";
			if (!sameEventTypes(body.event_types, serverSet)) {
				return refuse(c, STALE_EVENT_TYPES);
			}
			// Checked when a new endpoint's secret is stored, not when the set of
			// one already held is recorded, so the first site on an account can
			// take the next event types without changing what it records.
			if (
				body.signing_secret !== undefined &&
				body.other_site_on_account &&
				takesUntagged(site)
			) {
				return refuse(c, TAKES_UNTAGGED);
			}
			if (body.signing_secret === undefined) {
				const kept = await deps.secrets.setEventTypes(
					site.id,
					livemode,
					body.endpoint_id,
					body.event_types,
				);
				if (!kept) return refuse(c, NO_SECRET_FOR_ENDPOINT);
			} else {
				const sealed = sealStripeSecret(
					deps.box,
					site.id,
					livemode,
					body.signing_secret,
				);
				await deps.secrets.put(site.id, livemode, sealed, deps.now(), {
					endpointId: body.endpoint_id,
					eventTypes: body.event_types,
				});
			}
			return c.json(await connection(c, site), 200);
		},
		(result, c) => {
			if (!result.success) {
				return sendValidationFailure(c, failedFields(result.error.issues));
			}
		},
	);
}
