import { MAX_USER_ID_LENGTH } from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { AppEnv } from "../app.js";
import { accessOf } from "../auth/access.js";
import { isFormPost } from "../auth/origin.js";
import { sameOriginForms } from "../auth/routes.js";
import { sendError, sendPrivacyRefusal } from "../errors.js";
import {
	forbiddenResponse,
	idParamSchema,
	internalResponse,
	notFoundResponse,
	requestIdHeader,
	unauthorizedResponse,
	validationResponse,
} from "../query/routes.js";
import type { ActorOverride, EventStore } from "../store/event-store.js";
import type { SiteStore } from "../store/site-store.js";

const target = z.strictObject({
	type: z.enum(["user", "visitor"]),
	actor: z
		.string()
		.min(1)
		.max(MAX_USER_ID_LENGTH)
		.refine((v) => !/[\p{Cc}\p{Cs}]/u.test(v))
		.describe(
			"A user id or a daily visitor id of 32 lower case hex digits, as in a journey.",
		),
});
const valid = (body: z.infer<typeof target>) =>
	body.type === "user" || /^[a-f0-9]{32}$/.test(body.actor);
const kind = z.enum(["person", "bot"]);
const response = z
	.object({
		override: z
			.object({
				kind,
				by: z.enum(["owner", "key"]),
				key_id: z.string().nullable(),
				at: z.iso.datetime(),
			})
			.nullable(),
	})
	.meta({ id: "ActorOverride" });
function reply(value: ActorOverride | null): z.infer<typeof response> {
	return {
		override: value
			? {
					kind: value.kind,
					by: value.keyId === null ? "owner" : "key",
					key_id: value.keyId,
					at: value.at.toISOString(),
				}
			: null,
	};
}
const base = {
	path: "/sites/{id}/traffic-override",
	description:
		"Only the named site's sessions. A user owns linked sessions and a visitor owns unlinked sessions of that exact id. A decision covers closed and later sessions and beats automatic kinds until cleared. Clearing restores the underlying decisions including later proofs and payments. A user decision also covers that user's server events, retaining each underlying mark. A read needs read, a set or clear needs manage. A null result means no override.",
	responses: {
		200: {
			description: "Current decision after this request.",
			headers: requestIdHeader,
			content: { "application/json": { schema: response } },
		},
		400: validationResponse,
		401: unauthorizedResponse,
		403: forbiddenResponse,
		404: notFoundResponse,
		500: internalResponse,
	},
};
const request = {
	params: idParamSchema,
	body: {
		required: true,
		content: { "application/json": { schema: target.refine(valid) } },
	},
};
const read = createRoute({
	...base,
	method: "post",
	summary: "Read one actor's traffic override",
	request,
});
const set = createRoute({
	...base,
	method: "put",
	summary: "Override the kind of one actor's sessions",
	request: {
		params: idParamSchema,
		body: {
			required: true,
			content: {
				"application/json": { schema: target.extend({ kind }).refine(valid) },
			},
		},
	},
});
const clear = createRoute({
	...base,
	method: "delete",
	summary: "Clear one actor's traffic override",
	request,
});

// Keep the read-only POST free of side effects. A page may only submit
// the owner's decision to this separate action, never a return address.
const decision = createRoute({
	method: "post",
	path: "/sites/{id}/traffic-override/decision",
	middleware: [sameOriginForms],
	summary: "Apply an actor override from an owner form",
	description:
		"Same-origin owner form with a CSRF token. Use PUT or DELETE on traffic-override for an API key.",
	request: {
		params: idParamSchema,
		body: {
			required: true,
			content: {
				"application/x-www-form-urlencoded": {
					schema: target
						.extend({
							kind: z.enum(["person", "bot", "clear"]),
							mode: z.literal("test").optional(),
							csrf_token: z.string().min(1),
						})
						.refine(valid),
				},
			},
		},
	},
	responses: {
		303: { description: "The selected actor's timeline or the sign-in page." },
		400: validationResponse,
		401: unauthorizedResponse,
		403: forbiddenResponse,
		404: notFoundResponse,
		500: internalResponse,
	},
});
export function mountOverrides(
	v1: OpenAPIHono<AppEnv>,
	sites: SiteStore,
	store: EventStore,
) {
	v1.openapi(decision, async (c) => {
		if (accessOf(c).kind !== "owner") return sendError(c, "forbidden");
		if (!isFormPost(c.req.header("content-type")))
			return sendError(c, "bad_request");
		const site = await sites.get(c.req.valid("param").id);
		if (!site) return sendError(c, "not_found");
		if (site.settings.analytics_mode !== "extended")
			return sendPrivacyRefusal(c);
		const { actor, type, kind, mode } = c.req.valid("form");
		await store.writeOverride(
			site.id,
			{ actor, type },
			kind === "clear" ? null : kind,
			null,
		);
		return c.redirect(
			`/s/${encodeURIComponent(site.slug)}/timeline?${new URLSearchParams({ type, actor, ...(mode ? { mode } : {}) })}`,
			303,
		);
	});
	v1.openapi(read, async (c) => {
		const site = await sites.get(c.req.valid("param").id);
		if (!site) return sendError(c, "not_found");
		if (site.settings.analytics_mode !== "extended")
			return sendPrivacyRefusal(c);
		return c.json(
			reply(await store.readOverride(site.id, c.req.valid("json"))),
			200,
		);
	});
	v1.openapi(set, async (c) => {
		const site = await sites.get(c.req.valid("param").id);
		if (!site) return sendError(c, "not_found");
		if (site.settings.analytics_mode !== "extended")
			return sendPrivacyRefusal(c);
		const access = accessOf(c);
		if (access.kind === "key" && !access.keyId)
			return sendError(c, "forbidden");
		const { kind, ...actor } = c.req.valid("json");
		return c.json(
			reply(
				await store.writeOverride(
					site.id,
					actor,
					kind,
					access.kind === "key" ? (access.keyId ?? null) : null,
				),
			),
			200,
		);
	});
	v1.openapi(clear, async (c) => {
		const site = await sites.get(c.req.valid("param").id);
		if (!site) return sendError(c, "not_found");
		if (site.settings.analytics_mode !== "extended")
			return sendPrivacyRefusal(c);
		return c.json(
			reply(
				await store.writeOverride(site.id, c.req.valid("json"), null, null),
			),
			200,
		);
	});
}
