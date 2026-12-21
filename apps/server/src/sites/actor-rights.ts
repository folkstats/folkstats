import { userIdSchema } from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { AppEnv, AppOptions } from "../app.js";
import { accessOf } from "../auth/access.js";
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

const target = z
	.strictObject({
		type: z.enum(["user", "visitor"]),
		actor: userIdSchema.describe(
			"Exact account ID or 32 lower case hex digits for a visitor.",
		),
		confirm: z.literal(true),
	})
	.refine(({ type, actor }) => type === "user" || /^[a-f0-9]{32}$/.test(actor))
	.meta({ id: "ActorAction" });
export function mountActorRights(v1: OpenAPIHono<AppEnv>, options: AppOptions) {
	for (const action of ["delete", "exclude"] as const) {
		const route = createRoute({
			method: "post",
			path: `/sites/{id}/actors/${action}` as const,
			summary:
				action === "delete"
					? "Delete one actor's history"
					: "Exclude one actor from collection",
			description:
				"Requires manage and explicit confirmation on an Extended site. Use the exact user or visitor ID from a verified request. " +
				(action === "delete"
					? "Deletes a user's linked sessions, server events and traits, or a visitor's unlinked sessions. Unlinks retained accounting. Covers all dates and money modes. Does not stop future collection."
					: "Declines matching account data or a currently valid persistent visitor credential. No removal of existing history. Daily IDs cannot be excluded. There is no undo."),
			request: {
				params: idParamSchema,
				body: {
					required: true,
					content: { "application/json": { schema: target } },
				},
			},
			responses: {
				200: {
					description: "Completed and audited.",
					headers: requestIdHeader,
					content: {
						"application/json": {
							schema: z.object({ outcome: z.enum(["deleted", "excluded"]) }),
						},
					},
				},
				400: validationResponse,
				401: unauthorizedResponse,
				403: forbiddenResponse,
				404: notFoundResponse,
				500: internalResponse,
			},
		});
		v1.openapi(route, async (c) => {
			const access = accessOf(c);
			if (access.kind === "key" && !access.keyId)
				return sendError(c, "forbidden");
			const site = await options.sites.get(c.req.valid("param").id);
			if (!site) return sendError(c, "not_found");
			if (site.settings.analytics_mode !== "extended")
				return sendPrivacyRefusal(c);
			const { type, actor } = c.req.valid("json");
			if (!options.store.actOnActor) return sendError(c, "internal_error");
			const sink = options.sink as Partial<
				import("../event-buffer.js").EventBuffer
			>;
			await sink.settle?.();
			const ended = await options.store.actOnActor({
				siteId: site.id,
				action,
				type,
				actor,
				keyId: access.kind === "key" ? (access.keyId ?? null) : null,
			});
			if (!ended) return sendError(c, "bad_request");
			const now = new Date();
			for (const session of ended) options.visitors.endSession(session, now);
			c.header("cache-control", "no-store");
			return c.json(
				{
					outcome:
						action === "delete" ? ("deleted" as const) : ("excluded" as const),
				},
				200,
			);
		});
	}
}
