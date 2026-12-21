import {
	errorBodySchema,
	SEARCH_STATES,
	searchPropertySchema,
} from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { AppEnv } from "../app.js";
import { createSecretBox } from "../auth/secret-box.js";
import { sendError } from "../errors.js";
import {
	authorize,
	type Context,
	disconnect,
	readStatus,
	ScopeError,
	type SearchOptions,
	type Status,
} from "../store/pg-search-console.js";
import { localOAuth } from "./local-oauth.js";
import { mountOAuth, type OAuthActions } from "./oauth-routes.js";
import { credentialSchema } from "./provider.js";
import { mountSync } from "./sync-routes.js";

const path = "/sites/{id}/search-console";
const params = z.object({ id: z.uuid().toLowerCase() });
const select = z
	.object({
		property: searchPropertySchema,
		hosts: z.array(z.string().max(253)).min(1),
		revision: z.uuid().nullable(),
	})
	.strict();
const status = z
	.object({
		site_id: z.uuid(),
		property: searchPropertySchema.nullable(),
		hosts: z.array(z.string()),
		revision: z.uuid().nullable(),
		state: z.enum(SEARCH_STATES),
		checked_at: z.iso.datetime().nullable(),
	})
	.strict()
	.meta({ id: "SearchConsoleStatus" });
const response = <T extends z.ZodType>(schema: T, description: string) => ({
	description,
	content: { "application/json": { schema } },
	headers: z.object({ "x-request-id": z.string() }),
});
const responses = {
	200: response(
		status,
		"Only connected indicates a successful check. Check state even on HTTP success. A rejected replacement retains the previous grant.",
	),
	400: response(errorBodySchema, "Invalid fields."),
	401: response(errorBodySchema, "Sign in."),
	403: response(errorBodySchema, "Missing permission or CSRF token."),
	404: response(errorBodySchema, "Site not found."),
	409: response(errorBodySchema, "Scope, revision or authorization mismatch."),
	503: response(errorBodySchema, "Unavailable."),
};
const write = <T extends z.ZodType>(schema: T) => ({
	params,
	body: { required: true, content: { "application/json": { schema } } },
});
const owner =
	"Owner session and CSRF only. No API key. Name the exact public property, all site hosts and the current revision. Never send a credential over an untrusted connection.";
export interface SearchRuntime {
	readonly ctx: Context;
	readonly actions: OAuthActions;
	owner(session: string): Context;
}

// The standalone application only accepts the installation's Google client.
// It never loads an adapter from a request, site setting or credential.
export function mountSearchConsole(
	v1: OpenAPIHono<AppEnv>,
	options: SearchOptions | undefined,
	encryptionKey: string,
	now: () => Date,
	publicUrl: string | undefined,
) {
	const ctx = options && {
		pool: options.pool,
		send: options.send,
		oauth: options.oauth,
		box: createSecretBox(encryptionKey),
		now,
	};
	mountSearchRoutes(
		v1,
		ctx && { ctx, actions: localOAuth(ctx, publicUrl), owner: () => ctx },
	);
}

export function mountSearchRoutes(
	v1: OpenAPIHono<AppEnv>,
	runtime: SearchRuntime | undefined,
) {
	const ctx = runtime?.ctx;
	mountSync(v1, runtime);
	mountOAuth(v1, ctx, status, runtime?.actions);
	const invoke = async (
		c: import("hono").Context<AppEnv>,
		call: (x: Context) => Promise<Status>,
	) => {
		c.header("cache-control", "private, no-store");
		if (!runtime) return sendError(c, "busy");
		try {
			const session = c.get("session")?.tokenHash.toString("hex");
			return c.json(
				await call(session ? runtime.owner(session) : runtime.ctx),
				200,
			);
		} catch (e) {
			if (e instanceof ScopeError)
				return e.missing ? sendError(c, "not_found") : sendError(c, "conflict");
			throw e;
		}
	};
	v1.openapi(
		createRoute({
			method: "get",
			path,
			summary: "Inspect this site's Search Console grant",
			description:
				"Read scope. Cached observations only. Never lists the provider's properties.",
			request: { params },
			responses,
		}),
		(c) => invoke(c, (x) => readStatus(x, c.req.valid("param").id)),
	);
	if (!ctx?.policy || ctx.policy.serviceAccounts)
		v1.openapi(
			createRoute({
				method: "put",
				path,
				summary: "Check and authorize one Search Console property",
				description: `${owner} Use null revision for first connection. Only the service account type, client_email and private_key belong in credential. Only the read-only scope is requested.`,
				request: write(select.extend({ credential: credentialSchema })),
				responses,
			}),
			(c) =>
				invoke(c, (x) => {
					const body = c.req.valid("json");
					return authorize(x, c.req.valid("param").id, body, body.credential);
				}),
		);
	v1.openapi(
		createRoute({
			method: "post",
			path,
			summary: "Probe the granted property at Google",
			description: `${owner} Refreshes local health without writing to Google.`,
			request: write(select),
			responses,
		}),
		(c) =>
			invoke(c, (x) =>
				authorize(x, c.req.valid("param").id, c.req.valid("json")),
			),
	);
	v1.openapi(
		createRoute({
			method: "delete",
			path,
			summary: "Forget the local grant",
			description: `${owner} Does not revoke upstream permission or remove historical results.`,
			request: write(select),
			responses,
		}),
		(c) =>
			invoke(c, (x) =>
				disconnect(x, c.req.valid("param").id, c.req.valid("json")),
			),
	);
}
