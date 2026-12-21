import { errorBodySchema } from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { AppEnv } from "../app.js";
import { sendError, sendPrivacyRefusal } from "../errors.js";
import {
	type ApiKey,
	KeyCreatorRevokedError,
	KeyIdTakenError,
	type KeyStore,
} from "../store/key-store.js";
import type { SiteStore } from "../store/site-store.js";
import { accessOf, onlySiteOf } from "./access.js";
import {
	hashApiKey,
	KEY_ID,
	mayCreateKey,
	newApiKey,
	SCOPES,
	type Scope,
} from "./keys.js";
import { createSecretBox, newIdentifySecret } from "./secret-box.js";

/**
 * The routes that make, list and revoke API keys, and the one that makes or
 * rotates a site's identify secret (#55). Since #83 a rotation keeps the
 * secret it replaces for 24 hours, so proofs already in pages keep working. The CLI's `keys create`, `keys
 * list` and `keys revoke` (#77) call these. Keys are never declared in
 * `metrics.config.json`.
 *
 * A full key is in one answer only, the one that made it. An identify secret
 * is in one answer only, the one that made or rotated it. No list, error or
 * log line holds either, or the key's hash.
 */

const requestIdHeader = z.object({
	"x-request-id": z.string().describe("Made by the server for each request."),
});

const errorResponse = (description: string) => ({
	description,
	content: { "application/json": { schema: errorBodySchema } },
	headers: requestIdHeader,
});

const noStoreHeaders = z.object({
	"x-request-id": z.string().describe("Made by the server for each request."),
	"cache-control": z
		.string()
		.describe("`no-store`, because the answer holds a secret."),
});

const unauthorizedResponse = errorResponse(
	"No live session of the owner and no live API key. A malformed key, an unknown key, a wrong secret and a revoked key all get this answer.",
);
const internalResponse = errorResponse(
	"An unexpected error. Every route can answer this.",
);
const validationResponse = errorResponse(
	"The request does not match the schema. `fields` names schema fields only.",
);

const MANAGE_NOTE =
	"Needs the owner's session, with its CSRF token in `x-csrf-token`, or an API key with the `manage` scope in `Authorization: Bearer`. A key needs no CSRF token.";

const scopesSchema = z
	.array(z.enum(SCOPES))
	.min(1)
	.max(SCOPES.length)
	.describe(
		"What the key may do. `read` gives all query routes and other reads except key lists and historical import status. `manage` gives the writes to sites, manual markers, marker corrections and removals, funnels, pins, keys and identify secrets, historical import management including status, and the list of keys, and so it can sign any user id on its sites. `ingest` sends server events and backend identifies (#83). An `ingest` key can link the open session of any visitor whose address and user agent it is given to any user id, and can so mark visitor ids as shared, so it is as trusted as the site's backend. `revenue` is for revenue events on Extended sites and daily sales submissions on Privacy sites. Revenue is kept apart from ingest on purpose, so a leaked ingest key cannot invent money. The owner alone can issue `markers`, by itself and for exactly one site, to deliver successful production deployments when enabled. No scope gives another.",
	);

const siteIdSchema = z
	.uuid()
	.nullable()
	.describe(
		"The one site the key may reach, or null for every site. A key restricted to a site gets 404 for any other site, as if it did not exist, gets only its own site from the lists and the summary, and cannot create a site.",
	);

const keySchema = z
	.object({
		id: z
			.string()
			.describe(
				"The public part of the key, 12 characters from `a-z0-9`. It is in the key and is not a secret.",
			),
		name: z.string().describe("What the owner called it. Shown as text."),
		scopes: z.array(z.enum(SCOPES)),
		site_id: z.uuid().nullable(),
		created_by_key_id: z
			.string()
			.nullable()
			.describe(
				"The id of the key that made this one, or null when the owner made it. Revoking a key revokes every key it made, and every key those made.",
			),
		created_at: z.iso.datetime(),
		last_used_at: z.iso
			.datetime()
			.nullable()
			.describe(
				"When the key was last accepted. Written at most once a minute, so it can be up to a minute behind. Null when never.",
			),
		revoked_at: z.iso
			.datetime()
			.nullable()
			.describe("When the key was revoked, or null. A revoked key is refused."),
	})
	.meta({ id: "ApiKey" });

const revokedKeySchema = keySchema
	.extend({
		revoked_count: z
			.number()
			.int()
			.describe(
				"How many keys this call revoked: this key if it was live, and every live key it made, and every key those made. Zero when all of them were revoked before.",
			),
	})
	.meta({ id: "RevokedApiKey" });

const createdKeySchema = z
	.object({
		id: z.string(),
		name: z.string(),
		key: z
			.string()
			.describe(
				"The full key, `mmk_<id>_<secret>`. This is the only answer that holds it. The server keeps its SHA-256 and cannot show it again. Send it as `Authorization: Bearer <key>`.",
			),
		scopes: z.array(z.enum(SCOPES)),
		site_id: z.uuid().nullable(),
		created_at: z.iso.datetime(),
	})
	.meta({ id: "CreatedApiKey" });

const nameSchema = z
	.string()
	.trim()
	.min(1)
	.max(100)
	// A control or format character, such as a bidi override, in a name would
	// reach pages and logs and could make it read as something else.
	.refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value))
	.describe("What the owner calls the key, such as the backend that holds it.");

const createKeyBody = z
	.object({
		name: nameSchema,
		scopes: scopesSchema,
		site_id: siteIdSchema.default(null),
	})
	.strict()
	.meta({ id: "CreateApiKey" });

const keyIdParam = z.object({
	id: z
		.string()
		.regex(KEY_ID)
		.describe("The key's public id, 12 characters from `a-z0-9`."),
});

const siteIdParam = z.object({
	id: z.uuid().describe("The site's id, a UUID made by the database."),
});

export const createKeyRoute = createRoute({
	method: "post",
	path: "/keys",
	summary: "Create an API key",
	description: `Makes a key with a name, one or more scopes and, if given, the one site it may reach. The answer holds the full key, once. The server stores only the SHA-256 of the key and cannot show it again. No escalation. A key can only make a key whose scopes it holds itself, for its own site or a narrower one, so a key restricted to a site cannot make a key for every site. ${MANAGE_NOTE}`,
	request: {
		body: {
			required: true,
			content: { "application/json": { schema: createKeyBody } },
		},
	},
	responses: {
		201: {
			description: "The key, with the full key in `key`. Shown once.",
			content: { "application/json": { schema: createdKeySchema } },
			headers: noStoreHeaders,
		},
		400: validationResponse,
		401: unauthorizedResponse,
		403: errorResponse(
			"The CSRF token is missing or wrong, the key lacks `manage`, or the new key would hold a scope or reach a site that the key making it does not.",
		),
		404: errorResponse(
			"No site has this id, or a key restricted to another site asked for it.",
		),
		500: internalResponse,
	},
});

export const listKeysRoute = createRoute({
	method: "get",
	path: "/keys",
	summary: "List API keys",
	description: `Lists the keys, newest first, revoked ones included, with their scopes, their site, when each was made, last used and revoked. It never shows a key, its secret or its hash. A key restricted to a site sees only the keys restricted to that site. ${MANAGE_NOTE}`,
	responses: {
		200: {
			description: "The keys.",
			content: {
				"application/json": { schema: z.object({ keys: z.array(keySchema) }) },
			},
			headers: requestIdHeader,
		},
		401: unauthorizedResponse,
		403: errorResponse("An API key without the `manage` scope."),
		500: internalResponse,
	},
});

export const revokeKeyRoute = createRoute({
	method: "delete",
	path: "/keys/{id}",
	summary: "Revoke an API key",
	description: `Revokes the key, which is refused from then on, and in the same transaction every key it made and every key those made, so a key that a leaked key made goes with it. The rows stay, so the list shows them as revoked. Revoking a revoked key changes nothing. A key may revoke only a key it could have made, whose scopes it holds and whose site is its own or narrower. A key restricted to a site sees only the keys restricted to that site, and any other key answers 404. The owner may revoke any key. ${MANAGE_NOTE}`,
	request: { params: keyIdParam },
	responses: {
		200: {
			description: "The key as it is now, and how many keys were revoked.",
			content: { "application/json": { schema: revokedKeySchema } },
			headers: requestIdHeader,
		},
		400: validationResponse,
		401: unauthorizedResponse,
		403: errorResponse(
			"The CSRF token is missing or wrong, the key lacks `manage`, or the key to revoke holds a scope or reaches a site that the key asking does not.",
		),
		404: errorResponse(
			"No key has this id, or it belongs to another site than the key asking.",
		),
		500: internalResponse,
	},
});

const identifySecretSchema = z
	.object({
		site_id: z.uuid(),
		secret: z
			.string()
			.describe(
				"The site's identify secret, `mmis_` and 32 random bytes in base64url. This is the only answer that holds it. The site's backend signs browser identifies with it (#83). The server keeps it encrypted with METRICS_ENCRYPTION_KEY and shows it in no other answer.",
			),
		rotated_at: z.iso.datetime(),
		replaced: z
			.boolean()
			.describe(
				"True when an earlier secret was replaced. The earlier secret still checks a proof until `previous_valid_until`, so the pages your backend has already rendered keep working.",
			),
		previous_valid_until: z.iso
			.datetime()
			.nullable()
			.describe(
				"When the secret this call replaced stops checking a proof, 24 hours after the rotation (#83). A second rotation before then replaces it with the secret that rotation replaces. Null when no secret was replaced, and when the rotation dropped it.",
			),
	})
	.meta({ id: "IdentifySecret" });

const rotationQuery = z.object({
	previous: z
		.enum(["keep", "drop"])
		.optional()
		.describe(
			"`keep`, the default, lets the secret this call replaces check a proof for 24 hours more, so pages already rendered keep working. `drop` makes it stop at once, as does any earlier previous secret, for a secret that leaked. Then only the new secret checks a proof, and a backend that still signs with the old one fails until it has the new one.",
		),
});

export const identifySecretRoute = createRoute({
	method: "post",
	path: "/sites/{id}/identify-secret",
	summary: "Make or rotate a site's identify secret",
	description: `Only Extended analytics can issue this credential. Makes a new identify secret for the site, in place of any earlier one, and answers it once. The site's backend makes the proof of a browser identify with it (#83). By default the secret it replaces still checks a proof for 24 hours, so pages already rendered keep working, and so would a secret that leaked. A rotation with \`?previous=drop\` makes the replaced secret stop at once. The choice is in the query and not in a body, so a caller that sends an empty JSON body, as before, is not refused. The secret is stored encrypted with AES-256-GCM under METRICS_ENCRYPTION_KEY, not hashed, because the server has to read it back to check a proof. Whoever can call this route can read a new secret and sign any user id on the site, so a \`manage\` key for a site is that site's administrator. A key restricted to another site gets 404. ${MANAGE_NOTE}`,
	request: { params: siteIdParam, query: rotationQuery },
	responses: {
		200: {
			description: "The new secret. Shown once.",
			content: { "application/json": { schema: identifySecretSchema } },
			headers: noStoreHeaders,
		},
		400: validationResponse,
		401: unauthorizedResponse,
		403: errorResponse(
			"Unavailable in Privacy mode. The CSRF token is missing or wrong, or the key lacks `manage`.",
		),
		404: errorResponse(
			"No site has this id, or a key restricted to another site asked for it.",
		),
		500: internalResponse,
	},
});

export interface KeyRouteDeps {
	keys: KeyStore;
	sites: SiteStore;
	/** METRICS_ENCRYPTION_KEY, 64 lower case hex characters. */
	encryptionKey: string;
	now: () => Date;
}

/** Scopes once each, in the fixed order of SCOPES. */
function canonical(scopes: readonly Scope[]): Scope[] {
	return SCOPES.filter((scope) => scopes.includes(scope));
}

function present(key: ApiKey) {
	return {
		id: key.id,
		name: key.name,
		scopes: canonical(key.scopes),
		site_id: key.siteId,
		created_by_key_id: key.createdByKeyId,
		created_at: key.createdAt.toISOString(),
		last_used_at: key.lastUsedAt === null ? null : key.lastUsedAt.toISOString(),
		revoked_at: key.revokedAt === null ? null : key.revokedAt.toISOString(),
	};
}

/** Tries again with a new key when the random id is taken. Twelve characters make that rare. */
const CREATE_ATTEMPTS = 3;

export function mountKeyRoutes(v1: OpenAPIHono<AppEnv>, deps: KeyRouteDeps) {
	// Checked at boot, so a bad key stops the server and not a request.
	const box = createSecretBox(deps.encryptionKey);

	v1.openapi(createKeyRoute, async (c) => {
		const body = c.req.valid("json");
		const scopes = canonical(body.scopes);
		const access = accessOf(c);
		const allowed = mayCreateKey(access, {
			scopes,
			siteId: body.site_id,
		});
		if (allowed !== "ok") return sendError(c, allowed);
		let siteId: string | null = null;
		if (body.site_id !== null) {
			const site = await deps.sites.get(body.site_id);
			if (site === null) return sendError(c, "not_found");
			siteId = site.id;
		}
		const now = deps.now();
		for (let attempt = 1; ; attempt += 1) {
			const made = newApiKey();
			try {
				const key = await deps.keys.createKey(
					{
						id: made.id,
						name: body.name,
						keyHash: hashApiKey(made.key),
						scopes,
						siteId,
						createdByKeyId:
							access.kind === "key" ? (access.keyId ?? null) : null,
					},
					now,
				);
				c.header("cache-control", "no-store");
				return c.json(
					{
						id: key.id,
						name: key.name,
						key: made.key,
						scopes: canonical(key.scopes),
						site_id: key.siteId,
						created_at: key.createdAt.toISOString(),
					},
					201,
				);
			} catch (error) {
				// The key asking was revoked while it asked. It is refused as a
				// revoked key is, and nothing was stored.
				if (error instanceof KeyCreatorRevokedError) {
					return sendError(c, "unauthorized");
				}
				if (!(error instanceof KeyIdTakenError) || attempt >= CREATE_ATTEMPTS) {
					throw error;
				}
			}
		}
	});

	v1.openapi(listKeysRoute, async (c) => {
		const keys = await deps.keys.listKeys(onlySiteOf(c));
		return c.json({ keys: keys.map(present) }, 200);
	});

	v1.openapi(revokeKeyRoute, async (c) => {
		const target = await deps.keys.findKey(c.req.valid("param").id);
		const only = onlySiteOf(c);
		// A key restricted to a site sees no key outside that site.
		if (target === null || (only !== null && target.siteId !== only)) {
			return sendError(c, "not_found");
		}
		// A key may revoke only a key it could have made (#165).
		const allowed = mayCreateKey(accessOf(c), {
			scopes: target.scopes,
			siteId: target.siteId,
		});
		if (allowed !== "ok") return sendError(c, allowed);
		const result = await deps.keys.revokeKey(target.id, deps.now());
		if (result === null) return sendError(c, "not_found");
		return c.json(
			{ ...present(result.key), revoked_count: result.revoked },
			200,
		);
	});

	v1.openapi(identifySecretRoute, async (c) => {
		// The gate already answered 404 to a key restricted to another site.
		const site = await deps.sites.get(c.req.valid("param").id);
		if (site === null) return sendError(c, "not_found");
		const { previous } = c.req.valid("query");
		if (site.settings.analytics_mode !== "extended")
			return sendPrivacyRefusal(c);
		const secret = newIdentifySecret();
		const stored = await deps.keys.setIdentifySecret(
			site.id,
			box.seal(secret, site.id),
			deps.now(),
			{ previous: previous ?? "keep" },
		);
		c.header("cache-control", "no-store");
		return c.json(
			{
				site_id: site.id,
				secret,
				rotated_at: stored.rotatedAt.toISOString(),
				replaced: stored.replaced,
				previous_valid_until:
					stored.previousUntil === null
						? null
						: stored.previousUntil.toISOString(),
			},
			200,
		);
	});
}
