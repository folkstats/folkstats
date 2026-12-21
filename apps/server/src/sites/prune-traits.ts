import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { AppEnv, AppOptions } from "../app.js";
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

const route = createRoute({
	method: "post",
	path: "/sites/{id}/traits/prune",
	summary: "Permanently delete disallowed traits",
	description:
		"Requires manage and explicit confirmation for one Extended site. Removes stored values outside its current trait key and email policy. A settings change alone never deletes traits.",
	request: {
		params: idParamSchema,
		body: {
			required: true,
			content: {
				"application/json": {
					schema: z.strictObject({ confirm: z.literal(true) }),
				},
			},
		},
	},
	responses: {
		200: {
			description: "Number of stored trait rows removed.",
			headers: requestIdHeader,
			content: {
				"application/json": {
					schema: z.object({ removed: z.number().int().nonnegative() }),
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

export function mountPruneTraits(v1: OpenAPIHono<AppEnv>, options: AppOptions) {
	v1.openapi(route, async (c) => {
		const site = await options.sites.get(c.req.valid("param").id);
		if (!site) return sendError(c, "not_found");
		if (site.settings.analytics_mode !== "extended")
			return sendPrivacyRefusal(c);
		const removed = await options.store.pruneTraits(site.id);
		c.header("cache-control", "no-store");
		return c.json({ removed }, 200);
	});
}
