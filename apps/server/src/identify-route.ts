import {
	errorBodySchema,
	isStorableText,
	MAX_SITE_KEY_LENGTH,
	normalizeAddress,
	traitsSchema,
	userIdSchema,
} from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { AppEnv } from "./app.js";
import { accessOf, onlySiteOf } from "./auth/access.js";
import {
	failedFields,
	sendError,
	sendPrivacyRefusal,
	sendValidationFailure,
} from "./errors.js";
import { IDENTIFY_OUTCOMES, type Identifier } from "./identify.js";
import type { SiteStore } from "./store/site-store.js";
import { holdsReservedTraitKey, type TraitRecorder } from "./traits.js";

/**
 * The backend's identify (#83). A site's own backend, which has signed the
 * person in, links the visitor's open session to its own user id in one
 * call. It passes on the address and the user agent of the browser's request
 * as it received them, and the server finds the session the browser's events
 * are in from them, as it found it for each event. The address is hashed and
 * dropped, and the user agent too. Neither is stored or logged.
 *
 * - The route needs an API key with the `ingest` scope (the rule is in
 *   `auth/keys.ts`), or the owner's session. A key restricted to a site is
 *   refused with 403 when the body names another site key, whether that key
 *   names a site or not, as `POST /v1/events` refuses it.
 * - The answer is the outcome as one fixed word, so it holds nothing from the
 *   request and nothing about any other user. With `traits` in the body it
 *   also counts the traits that were stored and dropped (#178), and nothing
 *   else of them.
 * - Traits are judged and written once the identify is accepted, whatever
 *   its outcome, because the key is the proof of what the backend says. The
 *   one exception is a user id the link refused as one it cannot store.
 * - A validation failure names the schema fields only. A trait key is chosen
 *   by the sender, so an issue below `traits` is named `traits` and nothing
 *   deeper.
 */

/** The longest user agent taken. A longer header is not one a browser sends. */
export const MAX_USER_AGENT_LENGTH = 2048;
/** The longest address text, an IPv6 address with an IPv4 tail and brackets. */
const MAX_ADDRESS_LENGTH = 64;

const requestIdHeader = z.object({
	"x-request-id": z.string().describe("Made by the server for each request."),
});

const errorResponse = (description: string) => ({
	description,
	content: { "application/json": { schema: errorBodySchema } },
	headers: requestIdHeader,
});

const identifyBodySchema = z
	.object({
		site: z
			.string()
			.min(1)
			.max(MAX_SITE_KEY_LENGTH)
			.refine((value) => isStorableText(value))
			.describe("The site's public key, the one the tracker script uses."),
		user_id: userIdSchema.describe(
			"Your own id for the account that is signed in on this request, such as a database id. 1 to 256 characters with no control character. Send an id and not an email address. Stored on the link as text and shown as text.",
		),
		kind: z
			.literal("agent")
			.optional()
			.describe(
				"Only with an ingest key. Marks the open session linked to this account and all its events as agent, including when already linked to this user. Omit to keep its kind. No other session or server event changes.",
			),
		address: z
			.string()
			.max(MAX_ADDRESS_LENGTH)
			.refine((value) => normalizeAddress(value) !== null)
			.describe(
				"The IPv4 or IPv6 address of the browser's request, as your backend received it, with no port. Behind your own proxy, the address that proxy saw. It is used to find the visitor's open session and dropped. It is never stored or logged.",
			),
		user_agent: z
			.string()
			.max(MAX_USER_AGENT_LENGTH)
			.describe(
				"The `User-Agent` header of the browser's request, as your backend received it, or an empty string when it had none. Used with the address and dropped. Never stored or logged.",
			),
		traits: traitsSchema
			.optional()
			.describe(
				`${traitsSchema.description} From the backend they are stored once the identify is accepted, whether a session was found or not, with the source \`backend\`, and a backend value replaces a browser one. The user's journey (\`POST /v1/sites/{id}/query/journey\`) shows them.`,
			),
	})
	.meta({ id: "Identify" });

const traitCountsSchema = z
	.object({
		stored: z
			.number()
			.int()
			.describe(
				"The traits that were stored, each the latest value of its key.",
			),
		dropped: z
			.object({
				trait_not_allowed: z
					.number()
					.int()
					.describe("Traits whose key is not on the site's `trait_keys`."),
				trait_email: z
					.number()
					.int()
					.describe(
						"Trait values that hold an email address, on a site whose `traits_allow_email` is false.",
					),
			})
			.describe(
				"The traits that were dropped, by reason. Each is also counted in the site's drop counters (`GET /v1/sites/{id}/drops`).",
			),
	})
	.describe(
		"Only when the body carried `traits`. Counts only, and nothing from the request.",
	);

const answerSchema = z
	.object({
		outcome: z
			.enum([...IDENTIFY_OUTCOMES, "excluded"])
			.describe(
				"What the identify did. `excluded`: the user objected, so no link or traits were recorded. `linked`: the visitor's open session is now linked to the user id. `already_linked`: it was linked to this user id before. `shared`: the session was linked to another user id or the visitor id has a link to another user, so the visitor id is now marked as shared, the session is ended and nothing more links on that visitor id today. `no_session`: the address and the user agent found no open session, such as on the request of the first page of a visit, before the browser sent anything, so nothing is linked. Identify on a later request, or from the browser with a proof. `session_ended`: the session ended while the identify came. `session_not_stored`: the session's events could not be written yet, try again. `shared_visitor`: the visitor id was marked as shared earlier today, so nothing is linked. `invalid_user_id`: the user id cannot be stored.",
			),
		traits: traitCountsSchema.optional(),
	})
	.meta({ id: "IdentifyAnswer" });

export const identifyRoute = createRoute({
	method: "post",
	path: "/identify",
	summary: "Link the visitor's open session to your user id",
	description:
		"Privacy sites refuse this operation before linking or recording any traits. Called by a site's own backend on a signed-in request. A backend with an ingest key may set `kind` to `agent` when the signed-in client is an agent. Never copy this field from a browser. The mark applies only to the session that belongs to this user, never to a conflicting link. It names the site's public key, your user id for that person, and the address and the user agent of the browser's request as your backend received them. The server finds the visitor's open session from the address and the user agent, as it does for each event, and links it to the user id with the identity rules of `docs/architecture.md`. The address and the user agent are hashed and dropped, and neither is stored or logged. Needs an API key in `Authorization: Bearer` with the `ingest` scope, or the owner's session with its CSRF token. A key restricted to one site is refused with 403 when the body names another site key. The key is the proof, so a key with `ingest` can link the open session of any visitor whose address and user agent it has to any user id, and can mark a visitor id as shared. Give it only to the site's backend. The answer is the outcome as one word, and holds nothing from the request and nothing about any other user. A body may carry `traits`, facts about the account such as its plan, and then the answer also counts the traits that were stored and dropped. Only keys on the site's `trait_keys` are stored, and a value that holds an email address only when the site's `traits_allow_email` is true. A dropped trait never drops the identify. A browser identifies itself through `POST /api/event` with a proof instead.",
	request: {
		body: {
			required: true,
			content: { "application/json": { schema: identifyBodySchema } },
		},
	},
	responses: {
		200: {
			description: "The identify was decided. The outcome says what it did.",
			content: { "application/json": { schema: answerSchema } },
			headers: requestIdHeader,
		},
		400: errorResponse(
			"The body could not be read or does not match the schema. A validation failure names schema fields only, never a value.",
		),
		401: errorResponse(
			"No live session of the owner and no live API key. Sign in first (#47), or send a key (#55).",
		),
		403: errorResponse(
			"Unavailable in Privacy mode. An API key without the `ingest` scope, a key restricted to one site and a body that names another site key, or an owner session without its CSRF token or attempting to set an agent mark.",
		),
		404: errorResponse("The site key names no site, or the site is archived."),
		500: errorResponse("An unexpected error. Every route can answer this."),
	},
});

/**
 * The validation hook of this route. A trait key is chosen by the sender, so
 * an issue below `traits` is named `traits` and nothing deeper (#178).
 */
function validationHook(
	result: { success: boolean; error?: { issues: readonly unknown[] } },
	c: Parameters<typeof sendError>[0],
) {
	if (result.success) return;
	const issues = (result.error?.issues ?? []) as {
		code: string;
		path: readonly PropertyKey[];
	}[];
	const cut = issues.map((issue) =>
		issue.path[0] === "traits"
			? { code: "custom", path: ["traits"] as const }
			: issue,
	);
	return sendValidationFailure(c, failedFields(cut));
}

export interface IdentifyRouteDeps {
	excluded?: (site: string, user: string) => Promise<boolean>;
	sites: SiteStore;
	identifier: Pick<Identifier, "fromBackend">;
	/** Where the traits of an identify go (#178). */
	traits: TraitRecorder;
	/** The clock. A test sets it. */
	now: () => Date;
}

export function mountIdentifyRoutes(
	v1: OpenAPIHono<AppEnv>,
	deps: IdentifyRouteDeps,
): void {
	v1.openapi(
		identifyRoute,
		async (c) => {
			const body = c.req.valid("json");
			if (body.kind === "agent" && accessOf(c).kind !== "key")
				return sendError(c, "forbidden");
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
			const at = deps.now();
			if (site.settings.analytics_mode !== "extended")
				return sendPrivacyRefusal(c);
			if (await deps.excluded?.(site.id, body.user_id))
				return c.json({ outcome: "excluded" as const }, 200);
			const outcome = await deps.identifier.fromBackend({
				site,
				userId: body.user_id,
				...(body.kind === "agent" ? { kind: body.kind } : {}),
				client: { address: body.address, userAgent: body.user_agent },
				at,
			});
			if (body.traits === undefined) return c.json({ outcome }, 200);
			const traits =
				outcome === "invalid_user_id"
					? { stored: 0, dropped: { trait_not_allowed: 0, trait_email: 0 } }
					: await deps.traits.record({
							site,
							userId: body.user_id,
							traits: body.traits,
							reservedTrait: holdsReservedTraitKey(await c.req.json()),
							source: "backend",
							at,
						});
			return c.json({ outcome, traits }, 200);
		},
		validationHook,
	);
}
