import { errorBodySchema, silenceStatusSchema } from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type pg from "pg";
import type { AppEnv } from "../app.js";
import { sendError } from "../errors.js";
import { inspectSilence } from "./silence.js";

const headers = z.object({ "x-request-id": z.string() });
const error = (description: string) => ({
	description,
	content: { "application/json": { schema: errorBodySchema } },
	headers,
});
const route = createRoute({
	method: "get",
	path: "/sites/{id}/silence",
	summary: "Check site activity against the two previous weeks",
	description:
		"Needs site read access. Preview another silence window without changing the saved setting, opening an episode or sending a message. The three stored event sources count together. Test events and retained declared crawler events never count.",
	request: {
		params: z.object({ id: z.uuid() }),
		query: z
			.object({
				window_minutes: z.coerce.number().int().min(5).max(1440).optional(),
			})
			.strict(),
	},
	responses: {
		200: {
			description:
				"Current silence state. Missing history prevents a reliable diagnosis.",
			headers,
			content: { "application/json": { schema: silenceStatusSchema } },
		},
		400: error("Invalid window or site."),
		401: error("Sign in first."),
		403: error("Site read access required."),
		404: error("No such accessible active site."),
		500: error("Silence evidence unavailable."),
	},
});
export function mountSilence(
	v1: OpenAPIHono<AppEnv>,
	pool: pg.Pool | undefined,
	now: () => Date,
) {
	v1.openapi(route, async (c) => {
		if (!pool) return sendError(c, "internal_error");
		const result = await inspectSilence(
			pool,
			c.req.valid("param").id,
			now(),
			c.req.valid("query").window_minutes,
		);
		c.header("cache-control", "private, no-store");
		return result ? c.json(result, 200) : sendError(c, "not_found");
	});
}
