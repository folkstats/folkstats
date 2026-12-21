import {
	errorBodySchema,
	MAX_PLAN_EVENTS,
	MAX_PROPERTIES,
	normalizeTrackingPlan,
	PROPERTY_TYPES,
	privacyPlanAllowed,
	trackingPlanShape,
} from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { AppEnv } from "../app.js";
import {
	sendError,
	sendPrivacyRefusal,
	sendValidationFailure,
	UNKNOWN_FIELD,
} from "../errors.js";
import type { TrackingPlans } from "../ingest.js";
import type { SiteStore } from "../store/site-store.js";
import type { TrackingPlanStore } from "../store/tracking-plan-store.js";

/**
 * The tracking plan of one site (#192). `GET` answers it and `PUT` replaces
 * it whole. The plan is written by the operator, from the config file or
 * through this route, and never by a visitor. Whether ingest holds events to
 * it is the site's `strict` setting, which `PATCH /v1/sites/{id}` changes.
 *
 * Events and properties are objects keyed by name, so a validation failure
 * could name a key the client chose. The route's own hook names each entry
 * of a map as `[]`, as a list index is named, and never the key.
 */

const requestIdHeader = z.object({
	"x-request-id": z.string().describe("Made by the server for each request."),
});

const errorResponse = (description: string) => ({
	description,
	content: { "application/json": { schema: errorBodySchema } },
	headers: requestIdHeader,
});

const propertySchema = z.object({
	type: z.enum(PROPERTY_TYPES),
	description: z.string(),
});

const propertiesSchema = z.record(z.string(), propertySchema);

const planSchema = z
	.object({
		site_id: z.uuid(),
		strict: z
			.boolean()
			.describe(
				"The site's `strict` setting, read only here. Set it with `PATCH /v1/sites/{id}` and `settings.strict`. When false the plan still marks conversions and ingest drops nothing for the plan.",
			),
		page_properties: propertiesSchema.describe(
			"The properties a page view may carry, by key. A page view is always declared.",
		),
		events: z
			.record(
				z.string(),
				z.object({
					description: z.string(),
					conversion: z
						.boolean()
						.optional()
						.describe("Present when this event counts as a conversion."),
					properties: propertiesSchema,
				}),
			)
			.describe("The declared custom events, by name."),
	})
	.meta({ id: "TrackingPlan" });

const putBodySchema = z
	.object({
		...trackingPlanShape,
		only_if_empty: z
			.literal(true)
			.optional()
			.describe(
				"Write only if the site has no declared events or page properties. Checked in the same transaction as the write. Omit to replace the plan unconditionally.",
			),
	})
	.strict()
	.meta({ id: "PutTrackingPlan" });

const idParamSchema = z.object({
	id: z.uuid().describe("The site's id, a UUID made by the database."),
});

const PLAN_NOTE = `Names and keys follow the rules of ingest. Names, keys and descriptions are the operator's text and are shown as text, never as HTML. A plan holds at most ${MAX_PLAN_EVENTS} events and ${MAX_PROPERTIES} properties for each event and for page views, and a description is at most 500 characters. Names and keys are answered in code point order.`;

const ACCESS_NOTE =
	"Needs the owner's session, or an API key with the `read` scope for a read and `manage` for a write. A write made with the session's cookie also needs its CSRF token in `x-csrf-token`. A key restricted to another site gets 404.";

const commonResponses = {
	401: errorResponse(
		"No live session of the owner and no live API key. Sign in first (#47), or send a key (#55).",
	),
	404: errorResponse(
		"No site has this id, or an API key restricted to another site asked for it.",
	),
	500: errorResponse("An unexpected error. Every route can answer this."),
};

export const getTrackingPlanRoute = createRoute({
	method: "get",
	path: "/sites/{id}/tracking-plan",
	summary: "Show a site's tracking plan",
	description: `The site's tracking plan, every declared custom event with its description and its properties, and the properties of page views, with the site's \`strict\` setting. A site with no plan answers an empty one. ${PLAN_NOTE} ${ACCESS_NOTE}`,
	request: { params: idParamSchema },
	responses: {
		200: {
			description: "The site's plan.",
			content: { "application/json": { schema: planSchema } },
			headers: requestIdHeader,
		},
		400: errorResponse("The id is not a UUID. `fields` names `id`."),
		403: errorResponse("An API key without the `read` scope."),
		...commonResponses,
	},
});

export const putTrackingPlanRoute = createRoute({
	method: "put",
	path: "/sites/{id}/tracking-plan",
	summary: "Replace a site's tracking plan",
	description: `Privacy requires safe declarations regardless of strict mode. Only string page_id on page views and string page_id, link_id and link_type on custom events are available. IDs use p_ or l_ and one to fifteen letters or digits. link_type is primary or secondary. Event names start with a letter and use up to 48 ASCII letters, digits, underscores or hyphens. Identifying and token-like labels are refused. Replaces the site's tracking plan whole, in one transaction. A part left out of the body is empty, so \`{}\` empties the plan. In strict mode the new plan reaches ingest at once in the server process that answered, and within 30 seconds in any other. ${PLAN_NOTE} ${ACCESS_NOTE}`,
	request: {
		params: idParamSchema,
		body: {
			required: true,
			content: { "application/json": { schema: putBodySchema } },
		},
	},
	responses: {
		200: {
			description: "The site's plan as it is now.",
			content: { "application/json": { schema: planSchema } },
			headers: requestIdHeader,
		},
		400: errorResponse(
			"The body does not match the schema. `fields` names schema fields only, and an entry of `events`, `page_properties` or an event's `properties` is named `[]`, never by its name or key.",
		),
		403: errorResponse(
			"An incompatible Privacy plan. Signed in with the cookie, but the CSRF token is missing or wrong, or an API key without the `manage` scope.",
		),
		409: errorResponse(
			"With `only_if_empty`, the site already has declared events or page properties. The plan is unchanged.",
		),
		...commonResponses,
	},
});

export const FIELD = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

/**
 * The fields of the plan's body that failed, with each key of a map written
 * as `[]`. The maps are `page_properties`, `events` and an event's
 * `properties`, so the key is the second part of a path under either, and
 * the fourth under an event's `properties`. A key that is not in the schema
 * is named by the entry that holds it and the fixed word `(unknown)`, or by
 * the word alone at the top of the body, never by the key itself (#305).
 *
 * It needs no cap like the 20 names of `failedFields`. Every map key is
 * written as `[]` and every other part is a field of the schema, so the
 * distinct names are bounded by the schema's own paths, however many
 * entries the body holds. 300 events with unknown keys give one name.
 */
export function planFields(
	issues: readonly { code: string; path: readonly PropertyKey[] }[],
): string[] {
	const names = new Set<string>();
	for (const issue of issues) {
		const path = issue.path;
		const parts: string[] = [];
		const unknown = issue.code === "unrecognized_keys";
		let usable = unknown || path.length > 0;
		for (let i = 0; i < path.length; i++) {
			const part = path[i];
			const mapKey =
				(i === 1 && (path[0] === "page_properties" || path[0] === "events")) ||
				(i === 3 && path[0] === "events" && path[2] === "properties");
			if (mapKey) {
				parts[parts.length - 1] = `${parts[parts.length - 1]}[]`;
			} else if (typeof part === "string" && FIELD.test(part)) {
				parts.push(part);
			} else {
				usable = false;
			}
		}
		if (unknown) parts.push(UNKNOWN_FIELD);
		if (usable) names.add(parts.join("."));
	}
	return [...names];
}

export function mountTrackingPlanRoutes(
	v1: OpenAPIHono<AppEnv>,
	deps: {
		sites: SiteStore;
		store: TrackingPlanStore;
		plans?: TrackingPlans | undefined;
	},
) {
	const answer = async (siteId: string, strict: boolean) => ({
		site_id: siteId,
		strict,
		...(await deps.store.get(siteId)),
	});

	v1.openapi(getTrackingPlanRoute, async (c) => {
		const site = await deps.sites.get(c.req.valid("param").id);
		if (site === null) return sendError(c, "not_found");
		return c.json(await answer(site.id, site.settings.strict), 200);
	});

	v1.openapi(
		putTrackingPlanRoute,
		async (c) => {
			const site = await deps.sites.get(c.req.valid("param").id);
			if (site === null) return sendError(c, "not_found");
			const body = c.req.valid("json");
			const plan = normalizeTrackingPlan(body);
			if (
				site.settings.analytics_mode !== "extended" &&
				!privacyPlanAllowed(plan)
			)
				return sendPrivacyRefusal(c);
			const result = await deps.store.replace(
				site.id,
				plan,
				body.only_if_empty,
			);
			if (result === "conflict") return sendError(c, "conflict");
			if (!result) return sendError(c, "not_found");
			// In this process the change reaches ingest before the answer. A
			// reload that fails is logged, and the timer catches up.
			await deps.plans?.reload?.(site.id);
			return c.json(await answer(site.id, site.settings.strict), 200);
		},
		(result, c) => {
			if (!result.success) {
				return sendValidationFailure(c, planFields(result.error.issues));
			}
		},
	);
}
