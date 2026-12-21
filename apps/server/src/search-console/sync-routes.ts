import {
	searchPreviewSchema as availability,
	errorBodySchema,
	searchTermsSchema as queries,
	searchSyncSchema as sync,
} from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { AppEnv } from "../app.js";
import { sendError, sendPrivacyRefusal } from "../errors.js";
import { type Context, ScopeError } from "../store/pg-search-console.js";
import { Refused } from "./analytics.js";
import type { SearchRuntime } from "./routes.js";
import {
	preview,
	queueSync,
	removeSync,
	syncStatus,
	TermsUnavailable,
	terms,
} from "./worker.js";

const path = "/sites/{id}/search-console";
const params = z.object({ id: z.uuid().toLowerCase() });
const d = z.iso.date();
const _scope = z.enum(["overall", "generativeAi"]);
const selection = z.object({ revision: z.uuid() }).strict();
const range = selection.extend({ from: d, to: d });
const confirm = z.literal(true);
const result = <T extends z.ZodType>(schema: T, description: string) => ({
	description,
	content: { "application/json": { schema } },
	headers: z.object({ "x-request-id": z.string() }),
});
const responses = <T extends z.ZodType>(schema: T) => ({
	200: result(
		schema,
		"Inspect state and coverage. Overall includes the separate AI subset. Missing rows do not imply zero.",
	),
	400: result(errorBodySchema, "Invalid fields."),
	401: result(errorBodySchema, "Sign in."),
	403: result(errorBodySchema, "Access refused."),
	404: result(errorBodySchema, "No such site."),
	409: result(
		errorBodySchema,
		"Check the range, grant, active run and retry time.",
	),
	503: result(errorBodySchema, "Provider unavailable. Check sync status."),
});
const write = <T extends z.ZodType>(schema: T) => ({
	params,
	body: { required: true, content: { "application/json": { schema } } },
});
const owner =
	"Owner session and CSRF only. Use the current grant revision. Dates are inclusive completed Pacific days, up to 486 days back.";
export function mountSync(
	v1: OpenAPIHono<AppEnv>,
	runtime: SearchRuntime | undefined,
) {
	const invoke = async <T extends z.ZodObject>(
		c: import("hono").Context<AppEnv>,
		schema: T,
		work: (x: Context) => Promise<unknown>,
	) => {
		c.header("cache-control", "private, no-store");
		if (!runtime) return sendError(c, "busy");
		try {
			const session = c.get("session")?.tokenHash.toString("hex");
			return c.json(
				schema.parse(
					await work(session ? runtime.owner(session) : runtime.ctx),
				),
				200,
			);
		} catch (e) {
			if (e instanceof TermsUnavailable) return sendPrivacyRefusal(c);
			if (e instanceof Refused) return sendError(c, "busy");
			if (e instanceof ScopeError)
				return e.missing ? sendError(c, "not_found") : sendError(c, "conflict");
			throw e;
		}
	};
	v1.openapi(
		createRoute({
			method: "get",
			path: `${path}/sync`,
			summary: "Inspect stored Search Console coverage",
			description:
				"Read scope. No provider requests. Last success covers a finished run. Check each date and cap before comparing.",
			request: { params },
			responses: responses(sync),
		}),
		(c) => invoke(c, sync, (x) => syncStatus(x, c.req.valid("param").id)),
	);
	v1.openapi(
		createRoute({
			method: "post",
			path: `${path}/backfill`,
			summary: "Queue daily Search imports",
			description: `${owner} Confirm explicitly. The job resumes from next_day.`,
			request: write(range.extend({ confirm })),
			responses: responses(sync),
		}),
		(c) =>
			invoke(c, sync, (x) => {
				const { revision, from, to } = c.req.valid("json");
				return queueSync(x, c.req.valid("param").id, revision, { from, to });
			}),
	);
	v1.openapi(
		createRoute({
			method: "post",
			path: `${path}/refresh`,
			summary: "Queue recent Pacific days",
			description: `${owner} Confirm explicitly. Uses the site's refresh_days.`,
			request: write(selection.extend({ confirm })),
			responses: responses(sync),
		}),
		(c) =>
			invoke(c, sync, (x) =>
				queueSync(x, c.req.valid("param").id, c.req.valid("json").revision),
			),
	);
	v1.openapi(
		createRoute({
			method: "delete",
			path: `${path}/sync`,
			summary: "Erase cached results for one Search connection",
			description:
				"Owner session and CSRF only. Confirm the connection UUID from sync status. Removal pauses the current schedule until manual import. Does not revoke Google access.",
			request: write(z.object({ connection_id: z.uuid(), confirm }).strict()),
			responses: responses(sync),
		}),
		(c) =>
			invoke(c, sync, (x) =>
				removeSync(
					x,
					c.req.valid("param").id,
					c.req.valid("json").connection_id,
				),
			),
	);
	v1.openapi(
		createRoute({
			method: "post",
			path: `${path}/preview`,
			summary: "Preview reported Search dates",
			description: `${owner} Asks Google for available finalized dates only. No import.`,
			request: write(range),
			responses: responses(availability),
		}),
		(c) =>
			invoke(c, availability, (x) => {
				const { revision, from, to } = c.req.valid("json");
				return preview(x, c.req.valid("param").id, revision, { from, to });
			}),
	);
	v1.openapi(
		createRoute({
			method: "post",
			path: `${path}/terms`,
			summary: "Fetch up to 20 untrusted Search terms without saving them",
			description: `${owner} Extended only. Explicit confirmation and 31 days maximum. Overall web only. Compare adds the preceding equal number of days and click changes for exact labels with 100+ impressions in both returned samples. Missing terms are unknown. Never include terms in emails or embeds.`,
			request: write(
				range.extend({ confirm, compare: z.boolean().optional() }),
			),
			responses: responses(queries),
		}),
		(c) =>
			invoke(c, queries, (x) => {
				const { revision, from, to } = c.req.valid("json");
				return terms(
					x,
					c.req.valid("param").id,
					revision,
					{ from, to },
					c.req.valid("json").compare,
				);
			}),
	);
}
