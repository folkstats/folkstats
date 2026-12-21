import { errorBodySchema, siteSlugSchema } from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { AppEnv } from "../app.js";
import { sendError, sendValidationFailure } from "../errors.js";
import {
	fingerprint,
	generation,
	HistoryError,
	type HistoryStore,
	historyChunk,
	historyStatus,
	historySubmission,
	verificationSchema,
} from "../store/history-store.js";

const site = z.object({ id: z.uuid() });
const key = site.extend({ import_id: z.uuid() });
const collection = "/sites/{id}/history";
const item = "/sites/{id}/history/{import_id}";
const body = <T extends z.ZodType>(schema: T) => ({
	required: true,
	content: { "application/json": { schema } },
});
const response = <T extends z.ZodType>(schema: T, description: string) => ({
	description,
	content: { "application/json": { schema } },
	headers: z.object({ "x-request-id": z.string() }),
});
const errors = {
	400: response(
		errorBodySchema,
		"Invalid manifest, batch or confirmation. Bodies are limited to 2 MiB.",
	),
	401: response(errorBodySchema, "No live session or key."),
	403: response(errorBodySchema, "Missing manage scope or CSRF token."),
	404: response(
		errorBodySchema,
		"Unknown import, archived or unknown site, or key restricted to another site.",
	),
	409: response(
		errorBodySchema,
		"Changed plan, conflicting retry, stale preview, mismatched site settings or incomplete upload. Check status again.",
	),
	500: response(errorBodySchema, "Unexpected server error."),
};
const id = z.object({ id: z.uuid() });
const preview = response(
	historyStatus.meta({ id: "HistoricalStatus" }),
	"Revision and current selection.",
);
const confirmed = z.strictObject({ confirm: z.literal(true), generation });
const access =
	"Needs the owner or a key with manage scope for this site. Writes using the owner session also need CSRF. Never send provider credentials or raw responses.";
async function managed<T extends object>(
	c: Context<AppEnv>,
	work: () => Promise<T>,
) {
	try {
		return c.json(await work(), 200);
	} catch (error) {
		if (!(error instanceof HistoryError)) throw error;
		switch (error.reason) {
			case "missing":
				return sendError(c, "not_found");
			case "invalid":
				return sendValidationFailure(c, []);
			case "unavailable":
				return sendError(c, "internal_error");
			default:
				return sendError(c, "conflict");
		}
	}
}

export function mountHistoryRoutes(
	v1: OpenAPIHono<AppEnv>,
	store: HistoryStore | undefined,
) {
	function storage() {
		if (!store) throw new Error("No history store.");
		return store;
	}
	v1.openapi(
		createRoute({
			method: "get",
			path: `${item}/verify`,
			summary: "Verify an import against its stored aggregates",
			description: `${access} Read one snapshot of actual staged or active rows, including missing coverage. Refuse more than 5000 slices or 20000 rows. Each SHA-256 digest covers a compact JSON array of [labels,visitors,visits,pageviews,events,page_id,link_id] tuples, null for absent fields, sorted by compact JSON in UTF-16 code unit order. No labels or provider data in the response. This snapshot changes on edits, uploads, activation or rollback.`,
			request: { params: key },
			responses: {
				200: response(
					verificationSchema.meta({ id: "HistoricalVerification" }),
					"Actual slice counts and digests.",
				),
				...errors,
			},
		}),
		async (c) =>
			managed(c, () => {
				const { id, import_id } = c.req.valid("param");
				return storage().verify(id, import_id);
			}),
	);
	v1.openapi(
		createRoute({
			method: "post",
			path: collection,
			summary: "Stage or resume a Plausible import",
			description: `${access} Confirm the destination slug and reporting zone. Use the reviewed plan SHA-256 fingerprint and an inclusive interval of closed local days strictly before the cutoff. The same manifest and plan return the same id, even after another activation. Read its status before resuming. Changed inputs require a new plan. Each slice gives an ordered array of chunk digests. Missing coverage remains unknown. No partial slice can be activated. Up to 3,660 days, 50,000 slices, 100,000 rows per slice and two million rows per revision.`,
			request: {
				params: site,
				body: body(historySubmission.meta({ id: "HistoricalManifest" })),
			},
			responses: { 200: response(id, "New or resumed import id."), ...errors },
		}),
		async (c) =>
			managed(c, async () => ({
				id: await storage().begin(c.req.valid("param").id, c.req.valid("json")),
			})),
	);
	v1.openapi(
		createRoute({
			method: "post",
			path: `${item}/chunks`,
			summary: "Stage one verified aggregate batch",
			description: `${access} Privacy and any batch carrying a mapped ID reject labels containing a sensitive directory such as /users/ in a page, destination, source or other label. This leaves the revision incomplete until removed. A row for a public page may include a declared page_id. A page_destination row for that page may also include link_id. Use p_ or l_ with 1 to 15 public letters or digits. Include those optional fields after the counts, page_id first. These labels give no access. Never send owner references. Start each report and day at index zero. Send 500 ordered rows except the last batch. The declared SHA-256 hex is over compact UTF-8 JSON of the rows array in schema field order, labels then visitors then either visits and pageviews or events. An identical retry is a duplicate. Never add duplicate rows.`,
			request: {
				params: key,
				body: body(historyChunk.meta({ id: "HistoricalChunk" })),
			},
			responses: {
				200: response(
					z.object({ outcome: z.enum(["stored", "duplicate"]) }),
					"Durable batch receipt.",
				),
				...errors,
			},
		}),
		async (c) =>
			managed(c, async () => {
				const { id, import_id } = c.req.valid("param");
				return {
					outcome: await storage().stage(id, import_id, c.req.valid("json")),
				};
			}),
	);
	v1.openapi(
		createRoute({
			method: "get",
			path: collection,
			summary: "Recover an import id by its reviewed plan fingerprint",
			description: `${access} Use the exact plan fingerprint for this site after losing a response, even if the source has changed. Returns one matching receipt including inactive and stale revisions, or 404. Does not read the provider or enumerate imports.`,
			request: { params: site, query: z.strictObject({ plan: fingerprint }) },
			responses: { 200: preview, ...errors },
		}),
		async (c) =>
			managed(c, () =>
				storage().statusByPlan(
					c.req.valid("param").id,
					c.req.valid("query").plan,
				),
			),
	);
	v1.openapi(
		createRoute({
			method: "get",
			path: item,
			summary: "Check progress or preview an import change",
			description: `${access} Shows counts and the selected revision without page labels. Check matches before activation. A changed slug or zone prevents activation. A zone change hides historical days. Refresh this preview after any switch or uploaded batch before removal or rollback.`,
			request: { params: key },
			responses: {
				200: preview,
				...errors,
			},
		}),
		async (c) =>
			managed(c, async () => {
				const { id, import_id } = c.req.valid("param");
				return storage().status(id, import_id);
			}),
	);
	v1.openapi(
		createRoute({
			method: "post",
			path: `${item}/activate`,
			summary: "Select a ready historical revision",
			description: `${access} Confirm the destination slug, reviewed plan fingerprint and independently computed manifest_hash. Use SHA-256 over compact UTF-8 JSON with fields in this order. The manifest contains source, api, zone, from, to, cutoff, plan, slices, target. Each ordered slice contains report, day, coverage, rows, imports, digests. Atomically replace all historical coverage before the exclusive local cutoff. Native reporting starts on that day. Serving the selected historical results is separate. A concurrent selection invalidates older staging. An identical retry while active is safe.`,
			request: {
				params: key,
				body: body(
					z.strictObject({
						plan: fingerprint,
						manifest_hash: fingerprint,
						target: siteSlugSchema,
						confirm: z.literal(true),
					}),
				),
			},
			responses: { 200: response(id, "Selected import id."), ...errors },
		}),
		async (c) =>
			managed(c, async () => {
				const { id, import_id } = c.req.valid("param");
				const { plan, target, manifest_hash } = c.req.valid("json");
				await storage().activate(id, import_id, plan, target, manifest_hash);
				return { id: import_id };
			}),
	);
	v1.openapi(
		createRoute({
			method: "post",
			path: `${item}/rollback`,
			summary: "Restore a previously published import or native coverage",
			description: `${access} Name the active import and pass its preview generation. Confirm the change to another published import on the same site, or null for native only. Nothing is deleted.`,
			request: {
				params: key,
				body: body(confirmed.extend({ target: z.uuid().nullable() })),
			},
			responses: {
				200: response(
					z.object({ id: z.uuid().nullable() }),
					"Selected import id, or null for native only.",
				),
				...errors,
			},
		}),
		async (c) =>
			managed(c, async () => {
				const { id, import_id } = c.req.valid("param");
				const { target, generation } = c.req.valid("json");
				await storage().rollback(id, import_id, target, generation);
				return { id: target };
			}),
	);
	v1.openapi(
		createRoute({
			method: "delete",
			path: item,
			summary: "Permanently remove one inactive historical revision",
			description: `${access} Preview the impact with GET and pass the same generation. Roll back or replace an active import first. Removal deletes its stages and counts. Native data stays untouched.`,
			request: { params: key, body: body(confirmed) },
			responses: { 200: response(id, "Removed import id."), ...errors },
		}),
		async (c) =>
			managed(c, async () => {
				const { id, import_id } = c.req.valid("param");
				await storage().remove(id, import_id, c.req.valid("json").generation);
				return { id: import_id };
			}),
	);
}
