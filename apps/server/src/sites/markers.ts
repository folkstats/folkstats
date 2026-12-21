import {
	createMarkerSchema,
	deliverMarkerSchema,
	editMarkerSchema,
	errorBodySchema,
	markerRevision,
	siteMarkerSchema,
} from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { AppEnv } from "../app.js";
import { accessOf } from "../auth/access.js";
import { sendError } from "../errors.js";
import { daysBetween, isCalendarDate } from "../query/range.js";
import {
	changeMarker,
	listMarkers,
	type MarkerPools,
	type MarkerWrite,
} from "../store/markers.js";

const path = "/sites/{id}/markers";
const one = "/sites/{id}/markers/{marker}";
const params = z.object({ id: z.uuid() });
const single = params.extend({ marker: z.uuid() });
const date = z.iso.date().refine(isCalendarDate);
const headers = z.object({ "x-request-id": z.string() });
const response = <T extends z.ZodType>(schema: T, description: string) => ({
	description,
	content: { "application/json": { schema } },
	headers,
});
const body = <T extends z.ZodType>(schema: T) => ({
	required: true,
	content: { "application/json": { schema } },
});
const errors = {
	400: response(
		errorBodySchema,
		"Invalid fields, time, date range, cursor or revision.",
	),
	401: response(errorBodySchema, "No live key or session."),
	403: response(
		errorBodySchema,
		"Missing permission, missing CSRF token or disabled delivery.",
	),
	404: response(
		errorBodySchema,
		"Missing or archived site, wrong site or unknown marker.",
	),
	500: response(errorBodySchema, "Unexpected server error."),
};
const writeErrors = {
	...errors,
	409: response(errorBodySchema, "Reference conflict or stale revision."),
};
const saved = response(
	z.object({ marker: siteMarkerSchema }),
	"Saved marker. The label is untrusted.",
);
const bounds = z.strictObject({
	from: date,
	to: date,
	limit: z
		.string()
		.regex(/^(?:[1-9][0-9]?|100)$/)
		.optional(),
	cursor: z
		.string()
		.regex(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.[A-Za-z0-9_-]{43}$/)
		.optional(),
});
const page = z.object({
	site_id: z.uuid(),
	time_zone: z.string(),
	from: date,
	to: date,
	markers: z.array(siteMarkerSchema).max(100),
	next_cursor: z.string().nullable(),
});
const wire =
	"Use flat JSON up to 1024 bytes with literal ASCII text and no duplicate fields or escapes. Send public captions only. Never copy visitor information, links, authors or commit messages. No analytics event is created.";
// Hono already validated the flat shape. Check the original text to
// reject duplicate keys (including success/environment) and decimal revisions.
async function valid(
	c: Context<AppEnv>,
	parsed: object,
	at: string,
	now: Date,
) {
	if (new URL(c.req.url).search || Date.parse(at) > now.getTime() + 300000)
		return false;
	const text = await c.req.text();
	const structure = text.replace(/"[A-Za-z0-9_+:. -]+"/g, '""');
	return (
		text.length <= 1024 &&
		/^[\s{}":,0-9]+$/.test(structure) &&
		structure.split(":").length === Object.keys(parsed).length + 1
	);
}

export function mountMarkerRoutes(
	v1: OpenAPIHono<AppEnv>,
	pools: MarkerPools | undefined,
	now: () => Date,
) {
	function store() {
		if (!pools) throw new Error("Missing marker store");
		return pools;
	}
	const write = async (id: string, request: MarkerWrite) =>
		changeMarker(store().write, id, request);
	v1.openapi(
		createRoute({
			method: "get",
			path,
			summary: "List changes on one site",
			description:
				"Owner or read scope. Inclusive local dates, 2000–2100, at most 366 days. Ordered by UTC instant then ID, 50 by default, up to 100. Repeat the dates with next_cursor. If the site or markers change restart the list. Labels are untrusted text.",
			request: { params, query: bounds },
			responses: {
				200: response(
					page,
					"Site changes with the current local day for each UTC instant.",
				),
				...errors,
			},
		}),
		async (c) => {
			const q = c.req.valid("query");
			if (
				q.to < q.from ||
				daysBetween(q.from, q.to) >= 366 ||
				new URL(c.req.url).searchParams.size !== Object.keys(q).length
			)
				return sendError(c, "bad_request");
			const result = await listMarkers(store().read, c.req.valid("param").id, {
				...q,
				limit: Number(q.limit ?? 50),
			});
			if ("error" in result)
				return result.error === "not_found"
					? sendError(c, "not_found")
					: sendError(c, "bad_request");
			return c.json(result.value, 200);
		},
	);
	v1.openapi(
		createRoute({
			method: "post",
			path,
			summary: "Add a manual site change",
			description: `Owner with CSRF or manage scope. Supply a stable optional reference for safe retries. Without one each request creates a new note. Default source manual. ${wire}`,
			request: { params, body: body(createMarkerSchema) },
			responses: { 200: saved, ...writeErrors },
		}),
		async (c) => {
			const { reference, ...data } = c.req.valid("json");
			if (!(await valid(c, c.req.valid("json"), data.occurred_at, now())))
				return sendError(c, "bad_request");
			const result = await write(c.req.valid("param").id, {
				op: "create",
				reference,
				automatic: false,
				data: { ...data, source: data.source ?? "manual" },
			});
			if ("error" in result) return sendError(c, result.error);
			if (!result.value.marker) throw Error("Missing manual marker");
			return c.json({ marker: result.value.marker }, 200);
		},
	);
	v1.openapi(
		createRoute({
			method: "post",
			path: "/sites/{id}/markers/deliver",
			summary: "Record a successful production deployment",
			description: `Requires the site's standalone markers key and site.settings.marker_automation enabled. The trusted job attests success in production. Preserve the reference, timestamp, source and caption on retry. Default source ci. A changed, corrected or deleted delivery conflicts. ${wire}`,
			request: { params, body: body(deliverMarkerSchema) },
			responses: {
				200: response(
					z.object({ result: z.enum(["created", "replayed"]) }),
					"Delivery receipt only.",
				),
				...writeErrors,
			},
		}),
		async (c) => {
			const access = accessOf(c);
			if (
				access.kind !== "key" ||
				!access.siteId ||
				access.scopes.length !== 1 ||
				access.scopes[0] !== "markers"
			)
				return sendError(c, "forbidden");
			const data = c.req.valid("json");
			if (!(await valid(c, data, data.occurred_at, now())))
				return sendError(c, "bad_request");
			const result = await write(c.req.valid("param").id, {
				op: "create",
				reference: data.reference,
				automatic: true,
				data: { ...data, source: data.source ?? "ci" },
			});
			if ("error" in result) return sendError(c, result.error);
			return c.json(
				{
					result:
						result.value.result === "created"
							? ("created" as const)
							: ("replayed" as const),
				},
				200,
			);
		},
	);
	v1.openapi(
		createRoute({
			method: "put",
			path: one,
			summary: "Correct a site change",
			description: `Owner with CSRF or manage scope. Replace the metadata at its current revision, default source manual. Keeps the reference and automation origin. ${wire}`,
			request: { params: single, body: body(editMarkerSchema) },
			responses: { 200: saved, ...writeErrors },
		}),
		async (c) => {
			const { id, marker } = c.req.valid("param");
			const data = c.req.valid("json");
			if (!(await valid(c, data, data.occurred_at, now())))
				return sendError(c, "bad_request");
			const result = await write(id, {
				op: "edit",
				id: marker,
				revision: data.revision,
				data: { ...data, source: data.source ?? "manual" },
			});
			if ("error" in result) return sendError(c, result.error);
			if (!result.value.marker) throw Error("Missing edited marker");
			return c.json({ marker: result.value.marker }, 200);
		},
	);
	v1.openapi(
		createRoute({
			method: "delete",
			path: one,
			summary: "Remove a site change",
			description:
				"Owner with CSRF or manage scope. Pass the current revision. A reference digest receipt prevents later replay.",
			request: {
				params: single,
				query: z.strictObject({
					revision: z.string().regex(/^[1-9][0-9]{0,9}$/),
				}),
			},
			responses: { 204: { description: "Removed.", headers }, ...writeErrors },
		}),
		async (c) => {
			const revision = markerRevision.safeParse(
				Number(c.req.valid("query").revision),
			);
			if (!revision.success || new URL(c.req.url).searchParams.size !== 1)
				return sendError(c, "bad_request");
			const { id, marker } = c.req.valid("param");
			const result = await write(id, {
				op: "remove",
				id: marker,
				revision: revision.data,
			});
			return "error" in result ? sendError(c, result.error) : c.body(null, 204);
		},
	);
}
