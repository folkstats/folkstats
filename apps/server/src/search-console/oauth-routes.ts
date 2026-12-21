import { errorBodySchema, searchPropertySchema } from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context as HttpContext } from "hono";
import type { AppEnv } from "../app.js";
import { sendError } from "../errors.js";
import {
	type Context,
	type OAuthStart,
	oauthStart,
	ScopeError,
	type Status,
} from "../store/pg-search-console.js";

const path = "/sites/{id}/search-console/oauth";
const params = z.object({ id: z.uuid().toLowerCase() });
const flowId = z.object({ flow_id: z.uuid() }).strict();
const selection = flowId.extend({
	property: searchPropertySchema,
	schedule: z.enum(["manual", "daily"]),
	refresh_days: z.number().int().min(1).max(7),
});
const readiness = z
	.object({
		site_id: z.uuid(),
		enabled: z.boolean(),
		property: searchPropertySchema.nullable(),
		schedule: selection.shape.schedule,
		refresh_days: selection.shape.refresh_days,
		method: z.enum(["oauth", "service_account"]).nullable(),
		state: z.enum([
			"idle",
			"pending",
			"ready",
			"denied",
			"no_matches",
			"expired",
			"failed",
			"stale",
		]),
		flow_id: z.uuid().nullable(),
		properties: z.array(searchPropertySchema),
		hosts: z.array(z.string()),
		expires_at: z.iso.datetime().nullable(),
	})
	.strict()
	.meta({ id: "SearchOAuthStatus" });
const destination = z
	.object({ url: z.url(), flow_id: z.uuid(), site_id: z.uuid() })
	.strict()
	.meta({ id: "SearchOAuthStart" });
const response = <T extends z.ZodType>(schema: T, description: string) => ({
	description,
	content: { "application/json": { schema } },
	headers: z.object({ "x-request-id": z.string() }),
});
const errors = {
	400: response(errorBodySchema, "Invalid fields."),
	401: response(errorBodySchema, "Sign in."),
	403: response(
		errorBodySchema,
		"Owner session required. Writes require CSRF.",
	),
	404: response(errorBodySchema, "Site not found."),
	409: response(
		errorBodySchema,
		"Review site, property, pending request and revision.",
	),
	503: response(errorBodySchema, "The connection is unavailable."),
};
const write = <T extends z.ZodType>(schema: T) => ({
	params,
	body: { required: true, content: { "application/json": { schema } } },
});
type Http = HttpContext<AppEnv>;
const sessionKey = (c: Http) => c.get("session")?.tokenHash.toString("hex");
const safe = (result: { success: boolean }, c: Http) => {
	if (!result.success) return sendError(c, "bad_request");
};

export type OAuthPhase = z.infer<typeof readiness>["state"];
export interface OAuthActions {
	readonly callbackHost: string | undefined;
	show(session: string, start: OAuthStart): Promise<unknown>;
	start(session: string, start: OAuthStart): Promise<unknown>;
	cancel(session: string, id: string, flow: string): Promise<void>;
	confirm(
		session: string,
		id: string,
		choice: z.infer<typeof selection>,
	): Promise<Status>;
	redeem(session: string, query: URLSearchParams): Promise<string>;
}
export function mountOAuth(
	v1: OpenAPIHono<AppEnv>,
	ctx: Context | undefined,
	status: z.ZodType<Status>,
	actions: OAuthActions | undefined,
) {
	const invoke = async <T extends z.ZodType>(
		c: Http,
		schema: T,
		work: (
			x: Context,
			session: string,
			handler: OAuthActions,
		) => Promise<unknown>,
	) => {
		c.header("cache-control", "private, no-store");
		c.header("referrer-policy", "no-referrer");
		const session = sessionKey(c);
		if (!session) return sendError(c, "forbidden");
		if (!ctx || !actions) return sendError(c, "busy");
		try {
			return c.json(schema.parse(await work(ctx, session, actions)), 200);
		} catch (error) {
			if (error instanceof ScopeError)
				return error.missing
					? sendError(c, "not_found")
					: sendError(c, "conflict");
			return sendError(c, "busy");
		}
	};
	v1.openapi(
		createRoute({
			method: "get",
			path,
			summary: "Check this owner's pending Google authorization",
			description:
				"Owner session only. Returns eligible properties for this site and session only. No Google request.",
			request: { params },
			responses: {
				200: response(readiness, "Current phase and eligible choices."),
				...errors,
			},
		}),
		(c) =>
			invoke(c, readiness, async (x, session, handler) =>
				handler.show(session, await oauthStart(x, c.req.valid("param").id)),
			),
		safe,
	);
	v1.openapi(
		createRoute({
			method: "post",
			path: `${path}/start`,
			summary: "Start Google authorization for this site",
			description:
				"Owner session and CSRF only. Follow the returned Google URL in this browser. Does not replace a grant.",
			request: write(z.object({}).strict()),
			responses: {
				200: response(destination, "One-use Google consent destination."),
				...errors,
			},
		}),
		(c) =>
			invoke(c, destination, async (x, session, handler) => {
				if (!x.oauth) throw new ScopeError();
				const start = await oauthStart(x, c.req.valid("param").id);
				return handler.start(session, start);
			}),
		safe,
	);
	v1.openapi(
		createRoute({
			method: "post",
			path: `${path}/cancel`,
			summary: "Forget a pending Google choice",
			description:
				"Owner session and CSRF only. Keeps the current grant and stored reports.",
			request: write(flowId),
			responses: {
				200: response(readiness, "The pending request was removed."),
				...errors,
			},
		}),
		(c) =>
			invoke(c, readiness, async (x, session, handler) => {
				const { id } = c.req.valid("param");
				await handler.cancel(session, id, c.req.valid("json").flow_id);
				return handler.show(session, await oauthStart(x, id));
			}),
		safe,
	);
	v1.openapi(
		createRoute({
			method: "post",
			path: `${path}/confirm`,
			summary: "Confirm one Google property and schedule",
			description:
				"Owner session and CSRF only. Checks current site and Google access. Only connected means the selected grant was saved.",
			request: write(selection),
			responses: {
				200: response(status, "Check state even on success."),
				...errors,
			},
		}),
		(c) =>
			invoke(c, status, (_x, session, handler) =>
				handler.confirm(session, c.req.valid("param").id, c.req.valid("json")),
			),
		safe,
	);

	v1.openapi(
		createRoute({
			method: "get",
			path: "/search-console/oauth/callback",
			summary: "Return from Google to the owner dashboard",
			description:
				"Owner browser only. One-use state and PKCE. No imported data or saved grant until explicit confirmation.",
			request: {
				query: z.object({
					state: z.string().optional(),
					code: z.string().optional(),
					error: z.string().optional(),
					iss: z.string().optional(),
				}),
			},
			responses: {
				303: {
					description: "Clean same-origin dashboard location.",
					headers: z.object({
						location: z.string(),
						"x-request-id": z.string(),
					}),
				},
				...errors,
			},
		}),
		async (c) => {
			c.header("cache-control", "private, no-store");
			c.header("referrer-policy", "no-referrer");
			const session = sessionKey(c);
			if (
				!session ||
				!ctx?.oauth ||
				!actions?.callbackHost ||
				c.req.method !== "GET" ||
				c.req.header("host")?.toLowerCase() !== actions.callbackHost
			)
				return c.redirect("/", 303);
			try {
				const location = await actions.redeem(
					session,
					new URL(c.req.url).searchParams,
				);
				return c.redirect(location, 303);
			} catch {
				return c.redirect("/", 303);
			}
		},
		(_result, c) => {
			if (!_result.success) return c.redirect("/", 303);
		},
	);
}
