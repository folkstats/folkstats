import { timingSafeEqual } from "node:crypto";
import { errorBodySchema } from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context, MiddlewareHandler } from "hono";
import type { AppEnv } from "../app.js";
import {
	clientAddress,
	createTrustedProxies,
	type TrustedProxies,
} from "../client-address.js";
import { failedFields, sendError, sendValidationFailure } from "../errors.js";
import { SEARCH_OAUTH_CALLBACK } from "../search-console/oauth-config.js";
import type { ApiKey, KeyStore, StoredApiKey } from "../store/key-store.js";
import type { OwnerSession, OwnerStore } from "../store/owner-store.js";
import { createKeyUseWriter, type KeyUseWriter } from "./key-use.js";
import {
	bearerKeyOf,
	hashApiKey,
	KEY_RULES,
	type KeyRule,
	keyRuleFor,
	namesApiKey,
	parseApiKey,
	scopeAllows,
} from "./keys.js";
import { fromOtherSite, isFormPost, provesSameOrigin } from "./origin.js";
import { hashPassword, strongEnough, verifyPassword } from "./password.js";
import {
	AUTH_LIMITS,
	type AuthLimits,
	createAttemptLimits,
} from "./rate-limit.js";
import {
	clearedSessionCookie,
	hashToken,
	newToken,
	readSessionToken,
	SESSION_DAYS,
	sameSecret,
	sessionCookie,
} from "./tokens.js";

/**
 * The claim, the owner's sign-in and sign-out, and the gate in front of every
 * other route under /v1 (#47).
 *
 * The routes that need no session are the four in PUBLIC_V1 and nothing else,
 * besides the Stripe webhook in SIGNED_V1, which its signature gates (#29).
 * A test walks the OpenAPI document and the app's route table and calls every
 * /v1 route without a cookie, so a new route cannot be left out of the gate.
 * There is no switch, header or flag that turns the gate off.
 *
 * Since #55 an API key is the second way in, in `Authorization: Bearer`.
 * A request whose header names a key (`Bearer mmk_...`) is decided by the key
 * alone, also when the key is bad, and its cookie is not read. Any other
 * `Authorization` header, such as `Basic` from a proxy, is not read for access
 * and the cookie decides, so a page can never lend its cookie to a request that
 * names a bad key. A key needs no CSRF token, because a browser does not
 * send the header across origins on its own, and the server allows no
 * cross-origin request to /v1.
 */

/** The only method and path pairs under /v1 that the gate lets through without a session. */
export const PUBLIC_V1: readonly (readonly [string, string])[] = [
	["GET", "/v1/claim"],
	["HEAD", "/v1/claim"],
	["POST", "/v1/claim"],
	["POST", "/v1/auth/sign-in"],
];

/**
 * The routes under /v1 that a signature gates instead of a session or a key
 * (#29). The Stripe and Polar webhooks need no session and
 * no key of this install. Every request must carry a signature made
 * with the site's signing secret, which the route checks itself. The gate
 * lets these through and nothing else about them is open. Each pattern has an exact depth. The route walk
 * checks that each answers 400 without a signature.
 */
export const SIGNED_V1: readonly (readonly [string, RegExp])[] = [
	["POST", /^\/v1\/integrations\/stripe\/[^/]+$/],
	["POST", /^\/v1\/integrations\/polar\/[^/]+\/[^/]+$/],
];

export function isSignedV1(method: string, path: string): boolean {
	return SIGNED_V1.some(([m, p]) => m === method && p.test(path));
}

const WRITES = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** The fixed pages a form post is sent back to. Nothing from the request goes into one. */
export const FORM_REDIRECTS = {
	signedIn: "/",
	signIn: "/sign-in",
	claimRefused: "/sign-in?error=claim",
	signInRefused: "/sign-in?error=sign-in",
	invalid: "/sign-in?error=invalid",
	busy: "/sign-in?error=busy",
	/** The Sites page, after a pin or an unpin from its form (#147). */
	sites: "/",
} as const;

export interface AuthDeps {
	/** Hosted keys use a workspace and generation bound digest. */
	authenticate?: (authorization: string) => Promise<ApiKey | null>;
	owners: OwnerStore;
	/** API keys and identify secrets (#55). */
	keys: KeyStore;
	/**
	 * Writes a key's last-used time beside the request (#165). Defaults to one
	 * that logs nothing when a write fails. The server passes the one its
	 * shutdown hook drains.
	 */
	keyUses?: KeyUseWriter;
	/**
	 * The route rules for keys. Defaults to KEY_RULES. A test passes the
	 * app's rules with one for a route that exists only in the test.
	 */
	keyRules?: readonly KeyRule[];
	bootstrapToken?: string;
	limits?: AuthLimits;
	/** Whose X-Forwarded-For names the client. The same list ingest uses. */
	trusted?: TrustedProxies;
	now: () => Date;
}

export function isPublicV1(method: string, path: string): boolean {
	return PUBLIC_V1.some(([m, p]) => m === method && p === path);
}

/** The live session the request's cookie names, or null. */
export async function sessionOf(
	cookieHeader: string | undefined,
	owners: OwnerStore,
	now: Date,
): Promise<OwnerSession | null> {
	const token = readSessionToken(cookieHeader);
	if (token === null) return null;
	return await owners.findSession(hashToken(token), now);
}

/** The CSRF token a request carries, in the header or, for a form, in the field. */
async function csrfTokenOf(c: Context<AppEnv>): Promise<string | null> {
	const header = c.req.header("x-csrf-token");
	if (header !== undefined) return header;
	if (!isFormPost(c.req.header("content-type"))) return null;
	try {
		// A copy of the body, so the route can still read the original.
		const field = (await c.req.raw.clone().formData()).get("csrf_token");
		return typeof field === "string" ? field : null;
	} catch {
		return null;
	}
}

/** A key's last use is written at most this often, so a busy backend does not write on every request. */
const KEY_USED_EVERY_MS = 60_000;

/** A hash to compare against when no key has the id, so both cases do the same work. */
const STAND_IN_HASH = hashApiKey("mmk_");

/**
 * The live key an `Authorization` header names, or null. A header of another
 * shape, a key of another shape, an unknown id, a wrong secret and a revoked
 * key are all null, so they get the same answer. The hashes are compared in
 * constant time.
 */
export async function liveKeyOf(
	header: string,
	keys: KeyStore,
): Promise<StoredApiKey | null> {
	const given = bearerKeyOf(header);
	const parsed = given === null ? null : parseApiKey(given);
	if (parsed === null) return null;
	const stored = await keys.findKey(parsed.id);
	const hash = hashApiKey(parsed.key);
	const matches = timingSafeEqual(hash, stored?.keyHash ?? STAND_IN_HASH);
	if (stored === null || !matches || stored.revokedAt !== null) return null;
	return stored;
}

/**
 * The gate on /v1. A request that is not on the public list needs a live
 * session or, since #55, a live API key. A write made with the session's
 * cookie also needs the session's CSRF token, compared in constant time.
 */
export function authGate(deps: AuthDeps): MiddlewareHandler<AppEnv> {
	const rules = deps.keyRules ?? KEY_RULES;
	const keyUses =
		deps.keyUses ??
		createKeyUseWriter({ keys: deps.keys, logger: { log: () => {} } });
	return async (c, next) => {
		if (isPublicV1(c.req.method, c.req.path)) return await next();
		// Gated by its own signature, checked by the route (#29).
		if (isSignedV1(c.req.method, c.req.path)) return await next();
		const authorization = c.req.header("authorization");
		if (authorization !== undefined && namesApiKey(authorization)) {
			return await keyGate(c, next, authorization, deps, rules, keyUses);
		}
		const session = await sessionOf(
			c.req.header("cookie"),
			deps.owners,
			deps.now(),
		);
		if (session === null) {
			// A fixed name in the log, since the pattern here is only `/v1/*`.
			c.set("route", "(gate)");
			// Clear the browser address without carrying a code or state to
			// sign-in. Never dispatch the callback without a live session.
			if (
				c.req.method === "GET" &&
				c.req.path === SEARCH_OAUTH_CALLBACK &&
				(c.req.header("sec-fetch-mode") === "navigate" ||
					c.req.header("accept")?.includes("text/html"))
			) {
				return c.redirect(FORM_REDIRECTS.signIn, 303);
			}
			// A form from a page that is still open after its session ended goes
			// back to the sign-in page.
			if (c.req.method === "POST" && isFormPost(c.req.header("content-type"))) {
				return c.redirect(FORM_REDIRECTS.signIn, 303);
			}
			return sendError(c, "unauthorized");
		}
		if (WRITES.has(c.req.method)) {
			const given = await csrfTokenOf(c);
			if (given === null || !sameSecret(given, session.csrfToken)) {
				c.set("route", "(gate)");
				return sendError(c, "forbidden");
			}
		}
		c.set("session", session);
		c.set("access", { kind: "owner" });
		await next();
	};
}

/**
 * A request with a key. The key must be live, the route must have a rule
 * for keys and the key must hold the rule's scope, or the answer is 401 for
 * the key and 403 for the rest. A key restricted to a site gets 404 for a
 * route of another site, the same answer as a site that does not exist, and
 * 403 for a route that acts on every site, such as creating one.
 */
async function keyGate(
	c: Context<AppEnv>,
	next: () => Promise<void>,
	authorization: string,
	deps: AuthDeps,
	rules: readonly KeyRule[],
	keyUses: KeyUseWriter,
) {
	const refuse = (code: "unauthorized" | "forbidden" | "not_found") => {
		c.set("route", "(gate)");
		return sendError(c, code);
	};
	const key = await (deps.authenticate
		? deps.authenticate(authorization)
		: liveKeyOf(authorization, deps.keys));
	if (key === null) return refuse("unauthorized");
	const rule = keyRuleFor(c.req.method, c.req.path, rules);
	if (
		rule === null ||
		!scopeAllows(key.scopes, rule.scope) ||
		!rule.also.every((scope) => scopeAllows(key.scopes, scope))
	) {
		return refuse("forbidden");
	}
	if (key.siteId !== null) {
		if (rule.everySite) return refuse("forbidden");
		if (
			rule.siteId !== null &&
			rule.siteId.toLowerCase() !== key.siteId.toLowerCase()
		) {
			return refuse("not_found");
		}
	}
	const now = deps.now();
	if (
		key.lastUsedAt === null ||
		now.getTime() - key.lastUsedAt.getTime() >= KEY_USED_EVERY_MS
	) {
		// Not awaited. A failed write is logged and never fails the request.
		keyUses.mark(key.id, now);
	}
	c.set("access", {
		kind: "key",
		keyId: key.id,
		scopes: key.scopes,
		siteId: key.siteId,
	});
	await next();
}

/**
 * Before the body is read. A request that a browser marks as made by a page
 * on another origin is refused, and a form must show that it came from this
 * one. See origin.ts. Every route that takes a form has it, the pin of a site
 * included (#147).
 */
export const sameOriginForms: MiddlewareHandler<AppEnv> = async (c, next) => {
	const headers = c.req.raw.headers;
	if (fromOtherSite(headers)) return sendError(c, "forbidden");
	if (isFormPost(c.req.header("content-type")) && !provesSameOrigin(headers)) {
		return sendError(c, "forbidden");
	}
	await next();
};

const requestIdHeader = z.object({
	"x-request-id": z.string().describe("Made by the server for each request."),
});

const errorResponse = (description: string) => ({
	description,
	content: { "application/json": { schema: errorBodySchema } },
	headers: requestIdHeader,
});

const redirectResponse = (description: string) => ({
	description,
	headers: z.object({
		"x-request-id": z.string().describe("Made by the server for each request."),
		location: z
			.string()
			.describe(
				"A fixed path of the dashboard. Nothing from the request is in it.",
			),
	}),
});

const internalResponse = errorResponse(
	"An unexpected error. Every route can answer this.",
);
const unauthorizedResponse = errorResponse(
	"No live session of the owner. Sign in first.",
);

const emailSchema = z
	.email()
	.max(254)
	.describe("The owner's email. Compared in lower case.");

const claimBody = z.object({
	token: z
		.string()
		.min(1)
		.max(512)
		.describe("The bootstrap token from the server's environment."),
	email: emailSchema,
	password: z
		.string()
		.min(12)
		.max(1024)
		.refine(strongEnough)
		.describe(
			"The owner's new password, with at least 12 characters that are not white space.",
		),
});

const signInBody = z.object({
	email: emailSchema,
	password: z.string().min(1).max(1024),
});

const FORM_NOTE =
	"It takes JSON, or a form from a page on this origin. A form must show where it came from with `Origin` or `Sec-Fetch-Site`, and is answered with a 303 to a fixed page of the dashboard instead of JSON. A request that a browser marks as sent by a page on another origin is refused with 403.";

const LIMIT_NOTE =
	"Attempts are limited to 10 a minute and 240 a day for each client, known in memory by a keyed hash of its address (of its /48 for IPv6) that is never stored or logged, and to 60 a minute and 1,440 a day for the whole install. The day is counted by the hour, so at most 1,440 failed attempts fit in any 23 hours and up to 2,880 in some 24 hours. A restart of the server forgets every count. Over any limit the answer is the same 429, whatever the body holds. A request whose Host is not a loopback name or the host of METRICS_PUBLIC_URL is refused with 403 before it gets here.";

export const claimStateRoute = createRoute({
	method: "get",
	path: "/claim",
	summary: "Whether the install can be claimed",
	description:
		"Answers 204 while no owner exists and the server has a bootstrap token, and 404 after the claim, forever. Needs no session.",
	responses: {
		204: {
			description: "The install can be claimed.",
			headers: requestIdHeader,
		},
		404: errorResponse(
			"The install has been claimed, or has no bootstrap token.",
		),
		500: internalResponse,
	},
});

export const claimRoute = createRoute({
	method: "post",
	path: "/claim",
	summary: "Claim the install and make its owner",
	description: `Makes the one owner, with an email and a password, when the token is the bootstrap token from the server's environment. The token is compared in constant time. It does not sign in. After the claim this route answers 404 forever, also with the right token. Needs no session. ${FORM_NOTE} ${LIMIT_NOTE} No answer holds the token, the email or the password.`,
	middleware: [sameOriginForms],
	request: {
		body: {
			required: false,
			content: {
				"application/json": { schema: claimBody },
				"application/x-www-form-urlencoded": { schema: claimBody },
			},
		},
	},
	responses: {
		204: { description: "The owner was made.", headers: requestIdHeader },
		303: redirectResponse(
			"A form was handled. `/sign-in` after a claim or when the install is already claimed, and `/sign-in?error=claim`, `?error=invalid` or `?error=busy` when it was refused.",
		),
		400: errorResponse(
			"The body is not JSON or a form, or does not match the schema. `fields` names schema fields only.",
		),
		401: errorResponse("The token is not the bootstrap token."),
		403: errorResponse("A form that did not come from this origin."),
		404: errorResponse(
			"The install has been claimed, or the server has no bootstrap token.",
		),
		429: errorResponse(
			"Too many attempts. The answer is the same for every limit, of the minute or of the day.",
		),
		500: internalResponse,
	},
});

const signInAnswer = z
	.object({
		csrf_token: z
			.string()
			.describe(
				"Send it in `x-csrf-token` with every write that uses this session's cookie.",
			),
		expires_at: z.iso
			.datetime()
			.describe(
				`When the session ends, ${SESSION_DAYS} days after the sign-in.`,
			),
	})
	.meta({ id: "SignInAnswer" });

export const signInRoute = createRoute({
	method: "post",
	path: "/auth/sign-in",
	summary: "Sign in as the owner",
	description: `Checks the email and the password and sets the session cookie \`mm_session\` with \`HttpOnly\`, \`Secure\`, \`SameSite=Lax\` and \`Path=/\`, for ${SESSION_DAYS} days. Only the SHA-256 of the token is stored. A wrong email and a wrong password get the same answer. Needs no session. ${FORM_NOTE} ${LIMIT_NOTE} A successful sign-in gives back its two daily counts after the session is created. Both minute limits still count it.`,
	middleware: [sameOriginForms],
	request: {
		body: {
			required: false,
			content: {
				"application/json": { schema: signInBody },
				"application/x-www-form-urlencoded": { schema: signInBody },
			},
		},
	},
	responses: {
		200: {
			description: "Signed in. The cookie is in `Set-Cookie`.",
			content: { "application/json": { schema: signInAnswer } },
			headers: z.object({
				"x-request-id": z
					.string()
					.describe("Made by the server for each request."),
				"set-cookie": z.string().describe("The session cookie."),
			}),
		},
		303: redirectResponse(
			"A form was handled. `/` with the cookie after a sign-in, and `/sign-in?error=sign-in`, `?error=invalid` or `?error=busy` when it was refused.",
		),
		400: errorResponse(
			"The body is not JSON or a form, or does not match the schema. `fields` names schema fields only.",
		),
		401: errorResponse(
			"The email or the password is wrong, or no owner exists yet.",
		),
		403: errorResponse("A form that did not come from this origin."),
		429: errorResponse(
			"Too many attempts. The answer is the same for every limit, of the minute or of the day.",
		),
		500: internalResponse,
	},
});

export const signOutRoute = createRoute({
	method: "post",
	path: "/auth/sign-out",
	summary: "Sign out",
	description:
		"Deletes the session, so its cookie is refused from then on, and clears the cookie. Needs the session and its CSRF token, in `x-csrf-token` or, for a form (`application/x-www-form-urlencoded`), in the field `csrf_token`. Nothing else in a body is read. A form must come from this origin and is answered with a 303 to `/sign-in`.",
	middleware: [sameOriginForms],
	responses: {
		204: {
			description: "Signed out. `Set-Cookie` clears the cookie.",
			headers: z.object({
				"x-request-id": z
					.string()
					.describe("Made by the server for each request."),
				"set-cookie": z.string().describe("The cleared session cookie."),
			}),
		},
		303: redirectResponse("A form was handled. Always `/sign-in`."),
		401: unauthorizedResponse,
		403: errorResponse(
			"The CSRF token is missing or wrong, a form did not come from this origin, or the request carried an API key, which never reaches the session routes.",
		),
		500: internalResponse,
	},
});

const sessionAnswer = z
	.object({
		email: z.string().describe("The owner's email."),
		csrf_token: z
			.string()
			.describe(
				"Send it in `x-csrf-token` with every write that uses this session's cookie.",
			),
		expires_at: z.iso.datetime(),
	})
	.meta({ id: "OwnerSession" });

export const sessionRoute = createRoute({
	method: "get",
	path: "/auth/session",
	summary: "The owner's session",
	description:
		"The owner's email, the session's CSRF token and when the session ends, for the owner's own session. The dashboard reads the CSRF token here for its sign-out form.",
	responses: {
		200: {
			description: "The session.",
			content: { "application/json": { schema: sessionAnswer } },
			headers: requestIdHeader,
		},
		401: unauthorizedResponse,
		403: errorResponse(
			"An API key. A key never reaches the session routes, only the owner's session does.",
		),
		500: internalResponse,
	},
});

/** A form gets a redirect where JSON gets an error. */
export function isJson(contentType: string | undefined): boolean {
	return (
		contentType !== undefined &&
		/^application\/([a-z.-]+\+)?json/i.test(contentType)
	);
}

/** The validation failure of a route that takes forms. A form is sent back to the sign-in page. */
function formHook(
	result: {
		success: boolean;
		error?: {
			issues: readonly { code: string; path: readonly PropertyKey[] }[];
		};
	},
	c: Context<AppEnv>,
) {
	if (result.success) return;
	if (isFormPost(c.req.header("content-type"))) {
		return c.redirect(FORM_REDIRECTS.invalid, 303);
	}
	return sendValidationFailure(c, failedFields(result.error?.issues ?? []));
}

/** One hash to check a password against when there is no owner, so both cases cost the same. */
let stand: Promise<string> | undefined;
const standInHash = () => {
	stand ??= hashPassword(newToken());
	return stand;
};

export function mountAuthRoutes(v1: OpenAPIHono<AppEnv>, deps: AuthDeps) {
	const claimLimit = createAttemptLimits(deps.limits ?? AUTH_LIMITS);
	const signInLimit = createAttemptLimits(deps.limits ?? AUTH_LIMITS);
	// The client's address, by the rules of client-address.ts. It goes
	// straight into a limit, which keeps only a keyed hash of it.
	const trusted = deps.trusted ?? createTrustedProxies([]);
	const addressOf = (c: Context<AppEnv>) =>
		clientAddress(
			c.env.incoming.socket.remoteAddress,
			c.req.header("x-forwarded-for"),
			trusted,
		);
	const claimOpen = async () =>
		deps.bootstrapToken !== undefined &&
		deps.bootstrapToken !== "" &&
		!(await deps.owners.hasOwner());

	v1.openapi(claimStateRoute, async (c) => {
		if (!(await claimOpen())) return sendError(c, "not_found");
		return c.body(null, 204);
	});

	v1.openapi(
		claimRoute,
		async (c) => {
			const contentType = c.req.header("content-type");
			const form = isFormPost(contentType);
			if (!form && !isJson(contentType)) return sendError(c, "bad_request");
			const body = form ? c.req.valid("form") : c.req.valid("json");
			const refuse = (
				code: "not_found" | "rate_limited" | "unauthorized",
				page: string,
			) => (form ? c.redirect(page, 303) : sendError(c, code));
			if (!(await claimOpen()))
				return refuse("not_found", FORM_REDIRECTS.signIn);
			if (!claimLimit.take(addressOf(c)))
				return refuse("rate_limited", FORM_REDIRECTS.busy);
			if (!sameSecret(body.token, deps.bootstrapToken ?? "")) {
				return refuse("unauthorized", FORM_REDIRECTS.claimRefused);
			}
			const made = await deps.owners.createOwner({
				email: body.email.toLowerCase(),
				passwordHash: await hashPassword(body.password),
			});
			if (!made) return refuse("not_found", FORM_REDIRECTS.signIn);
			return form ? c.redirect(FORM_REDIRECTS.signIn, 303) : c.body(null, 204);
		},
		formHook,
	);

	v1.openapi(
		signInRoute,
		async (c) => {
			const contentType = c.req.header("content-type");
			const form = isFormPost(contentType);
			if (!form && !isJson(contentType)) return sendError(c, "bad_request");
			const body = form ? c.req.valid("form") : c.req.valid("json");
			const refundDay = signInLimit.reserve(addressOf(c));
			if (refundDay === null) {
				return form
					? c.redirect(FORM_REDIRECTS.busy, 303)
					: sendError(c, "rate_limited");
			}
			const owner = await deps.owners.getOwner();
			// The password is checked whether or not the email matches, so a wrong
			// email takes as long as a wrong password.
			const passwordOk = await verifyPassword(
				body.password,
				owner?.passwordHash ?? (await standInHash()),
			);
			const emailOk =
				owner !== null && sameSecret(body.email.toLowerCase(), owner.email);
			if (owner === null || !emailOk || !passwordOk) {
				return form
					? c.redirect(FORM_REDIRECTS.signInRefused, 303)
					: sendError(c, "unauthorized");
			}
			const now = deps.now();
			const token = newToken();
			const csrfToken = newToken();
			const expiresAt = new Date(now.getTime() + SESSION_DAYS * 86_400_000);
			await deps.owners.createSession(
				{ tokenHash: hashToken(token), csrfToken, expiresAt },
				now,
			);
			refundDay();
			c.header("set-cookie", sessionCookie(token));
			c.header("cache-control", "no-store");
			if (form) return c.redirect(FORM_REDIRECTS.signedIn, 303);
			return c.json(
				{ csrf_token: csrfToken, expires_at: expiresAt.toISOString() },
				200,
			);
		},
		formHook,
	);

	v1.openapi(signOutRoute, async (c) => {
		const contentType = c.req.header("content-type");
		const form = isFormPost(contentType);
		const session = c.get("session");
		// The gate put the session here. Without it the request never got this far.
		if (session === undefined) return sendError(c, "unauthorized");
		await deps.owners.deleteSession(session.tokenHash);
		c.header("set-cookie", clearedSessionCookie());
		if (form) return c.redirect(FORM_REDIRECTS.signIn, 303);
		return c.body(null, 204);
	});

	v1.openapi(sessionRoute, async (c) => {
		const session = c.get("session");
		if (session === undefined) return sendError(c, "unauthorized");
		c.header("cache-control", "no-store");
		return c.json(
			{
				email: session.email,
				csrf_token: session.csrfToken,
				expires_at: session.expiresAt.toISOString(),
			},
			200,
		);
	});
}
