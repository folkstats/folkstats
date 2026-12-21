import {
	errorBodySchema,
	funnelRevisionSchema,
	funnelSlugSchema,
	normalizeFunnel,
	privacyFunnelAllowed,
	storedFunnelSchema,
	writeFunnelSchema,
} from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { AppEnv } from "../app.js";
import { accessOf } from "../auth/access.js";
import {
	sendConfigReadOnly,
	sendError,
	sendPrivacyRefusal,
	sendValidationFailure,
} from "../errors.js";
import type { FunnelStore } from "../store/pg-funnel-store.js";
import type { SiteStore } from "../store/site-store.js";
import type { TrackingPlanStore } from "../store/tracking-plan-store.js";

const PAGE_SIZE = 20;
const listedFunnel = storedFunnelSchema
	.extend({
		revision: funnelRevisionSchema
			.optional()
			.describe(
				"Changes on every edit and replacement. Returned only on request.",
			),
	})
	.meta({ id: "ListedFunnel" });
const include_revision = z
	.literal("true")
	.optional()
	.describe("Request the current revision to detect edits or replacements.");
const collection = "/sites/{id}/funnels";
const item = "/sites/{id}/funnels/{slug}";
const site = z.object({ id: z.uuid() });
const key = site.extend({ slug: funnelSlugSchema });
const body = {
	required: true,
	content: { "application/json": { schema: writeFunnelSchema } },
};
const response = <T extends z.ZodType>(schema: T, description: string) => ({
	description,
	content: { "application/json": { schema } },
	headers: z.object({ "x-request-id": z.string() }),
});
const errors = {
	400: response(
		errorBodySchema,
		"Invalid parameters or definition. Only schema fields are named.",
	),
	401: response(errorBodySchema, "No live session or API key."),
	403: response(
		errorBodySchema,
		"Missing scope or CSRF token, an editor mismatch or unsupported Privacy steps. Config funnels are read-only in a dashboard session. Edit metrics.config.json and apply it.",
	),
	404: response(
		errorBodySchema,
		"Unknown site or funnel, or the key belongs to another site.",
	),
	500: response(errorBodySchema, "Unexpected server error."),
};
const saved = response(storedFunnelSchema, "The complete definition.");
const rules =
	"Steps run in sequence and allow intervening activity. Privacy mode counts sessions and permits public paths, declared events and matching public filters only. Extended analytics counts the user when known and the visitor otherwise. Results are computed at query time, so editing steps changes the funnel's history. Treat names, paths and filter values as untrusted text.";
const read = "Needs the owner or a key with read scope.";
const write =
	"Needs the owner and CSRF token or a key with manage scope. Config writes require a manage key. The dashboard can read these definitions and directs edits to metrics.config.json.";

export function mountFunnelRoutes(
	v1: OpenAPIHono<AppEnv>,
	sites: SiteStore,
	store: FunnelStore | undefined,
	plans: Pick<TrackingPlanStore, "get">,
) {
	function storage() {
		if (!store) throw new Error("This app has no funnel store.");
		return store;
	}
	v1.openapi(
		createRoute({
			method: "get",
			path: collection,
			summary: "List a site's funnels",
			description: `In slug order, up to 20 definitions. Pass next_after as after for the next page. A null cursor ends the list. ${read} ${rules}`,
			request: {
				params: site,
				query: z.strictObject({
					include_revision,
					after: funnelSlugSchema
						.optional()
						.describe("Return slugs strictly after this one."),
				}),
			},
			responses: {
				200: response(
					z.object({
						funnels: z.array(listedFunnel).max(PAGE_SIZE),
						next_after: funnelSlugSchema.nullable(),
					}),
					"The site's definitions.",
				),
				...errors,
			},
		}),
		async (c) => {
			const { id } = c.req.valid("param");
			if (!(await sites.get(id))) return sendError(c, "not_found");
			const { after, include_revision } = c.req.valid("query");
			const rows = await storage().list(
				id,
				after ?? "",
				PAGE_SIZE + 1,
				include_revision === "true",
			);
			const funnels = rows.slice(0, PAGE_SIZE);
			const next_after =
				rows.length > PAGE_SIZE ? (funnels.at(-1)?.slug ?? null) : null;
			return c.json({ funnels, next_after }, 200);
		},
	);

	v1.openapi(
		createRoute({
			method: "get",
			path: item,
			summary: "Show a funnel",
			description: `${read} ${rules}`,
			request: { params: key, query: z.object({ include_revision }) },
			responses: {
				200: response(
					listedFunnel,
					"The complete definition with its revision when requested.",
				),
				...errors,
			},
		}),
		async (c) => {
			const { id, slug } = c.req.valid("param");
			const found = await storage().get(
				id,
				slug,
				c.req.valid("query").include_revision === "true",
			);
			return found ? c.json(found, 200) : sendError(c, "not_found");
		},
	);

	v1.openapi(
		createRoute({
			method: "post",
			path: collection,
			summary: "Create a funnel",
			description: `${write} Config apply sets managed_by to config. ${rules}`,
			request: { params: site, body },
			responses: {
				201: saved,
				409: response(errorBodySchema, "The slug is taken on this site."),
				...errors,
			},
		}),
		async (c) => {
			const { id } = c.req.valid("param");
			const funnel = normalizeFunnel(c.req.valid("json"));
			if (funnel.managed_by === "config" && accessOf(c).kind === "owner")
				return sendConfigReadOnly(c);
			const current = await sites.get(id);
			if (!current) return sendError(c, "not_found");
			if (
				current.settings.analytics_mode !== "extended" &&
				!privacyFunnelAllowed(funnel, await plans.get(id))
			)
				return sendPrivacyRefusal(c);
			if (!(await storage().create(id, funnel)))
				return sendError(c, "conflict");
			return c.json(funnel, 201);
		},
	);

	v1.openapi(
		createRoute({
			method: "put",
			path: item,
			summary: "Replace a funnel",
			description: `${write} Replace the entire definition, keeping the same slug and managed_by. Omit window_days to restore seven days and purpose to make the funnel generic. With adopt_revision and managed_by=config, take ownership of an identical dashboard definition at that revision without changing its content. ${rules}`,
			request: {
				params: key,
				body,
				query: z.strictObject({
					if_revision: funnelRevisionSchema
						.optional()
						.describe(
							"Replace only the revision read with include_revision=true. A stale revision conflicts. Cannot be combined with adopt_revision.",
						),
					adopt_revision: funnelRevisionSchema
						.optional()
						.describe(
							"The dashboard revision returned by the list with include_revision=true. Requires a manage key.",
						),
				}),
			},
			responses: {
				200: saved,
				409: response(
					errorBodySchema,
					"The dashboard revision, editor or content changed. Pull again.",
				),
				...errors,
			},
		}),
		async (c) => {
			const { id, slug } = c.req.valid("param");
			const funnel = normalizeFunnel(c.req.valid("json"));
			if (funnel.managed_by === "config" && accessOf(c).kind === "owner")
				return sendConfigReadOnly(c);
			const current = await sites.get(id);
			if (!current) return sendError(c, "not_found");
			if (
				current.settings.analytics_mode !== "extended" &&
				!privacyFunnelAllowed(funnel, await plans.get(id))
			)
				return sendPrivacyRefusal(c);
			if (funnel.slug !== slug) return sendValidationFailure(c, ["slug"]);
			const { adopt_revision, if_revision } = c.req.valid("query");
			if (if_revision && adopt_revision)
				return sendValidationFailure(c, ["if_revision", "adopt_revision"]);
			if (adopt_revision && funnel.managed_by !== "config")
				return sendValidationFailure(c, ["managed_by"]);
			if (await storage().replace(id, funnel, adopt_revision, if_revision))
				return c.json(funnel, 200);
			if (adopt_revision) return sendError(c, "conflict");
			const existing = await storage().get(id, slug);
			if (!existing) return sendError(c, "not_found");
			if (if_revision && existing.managed_by === funnel.managed_by)
				return sendError(c, "conflict");
			return existing.managed_by === "config"
				? sendConfigReadOnly(c)
				: sendError(c, "forbidden");
		},
	);

	v1.openapi(
		createRoute({
			method: "delete",
			path: item,
			summary: "Delete a funnel owned by the selected editor",
			description: `${write} Defaults to manual funnels. Pruning needs managed_by=config and confirm=true. The delete checks the site, slug and editor together. Historical events are untouched.`,
			request: {
				params: key,
				query: z.strictObject({
					managed_by: z
						.enum(["dashboard", "config"])
						.optional()
						.describe("Expected editor. Defaults to dashboard."),
					confirm: z
						.literal("true")
						.optional()
						.describe("Required for config pruning only."),
				}),
			},
			responses: {
				200: response(
					z.object({ deleted: z.boolean() }),
					"The definition was deleted.",
				),
				...errors,
			},
		}),
		async (c) => {
			const { id, slug } = c.req.valid("param");
			const { managed_by = "dashboard", confirm } = c.req.valid("query");
			if ((managed_by === "config") !== (confirm === "true"))
				return sendValidationFailure(c, ["confirm"]);
			if (managed_by === "config" && accessOf(c).kind === "owner")
				return sendConfigReadOnly(c);
			if (await storage().remove(id, slug, managed_by))
				return c.json({ deleted: true }, 200);
			const existing = await storage().get(id, slug);
			if (!existing) return sendError(c, "not_found");
			return existing.managed_by === "config"
				? sendConfigReadOnly(c)
				: sendError(c, "forbidden");
		},
	);
}
