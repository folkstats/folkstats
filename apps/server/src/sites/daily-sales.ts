import {
	dailySalesSchema,
	errorBodySchema,
	parseDailySales,
} from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { AppEnv } from "../app.js";
import { sendError, sendValidationFailure } from "../errors.js";
import { RANGE_PRESETS } from "../query/definitions.js";
import { rangeSchema } from "../query/routes.js";
import {
	type DailySalesPools,
	readDailySales,
	replaceDailySales,
} from "../store/daily-sales.js";

const response = <T extends z.ZodType>(schema: T, description: string) => ({
	description,
	content: { "application/json": { schema } },
	headers: z.object({ "x-request-id": z.string() }),
});
const errors = {
	400: response(
		errorBodySchema,
		"Invalid date, zone, amount, count, field, body, or range.",
	),
	401: response(errorBodySchema, "No live session or key."),
	403: response(
		errorBodySchema,
		"Extended analytics, wrong scope or missing CSRF token.",
	),
	404: response(errorBodySchema, "Unknown, archived or inaccessible site."),
	500: response(errorBodySchema, "Unexpected server error."),
};
const params = z.object({ id: z.uuid() });
const path = "/sites/{id}/daily-sales";
const date = z.iso.date();
const query = z.strictObject({
	from: date.optional(),
	to: date.optional(),
	preset: z.enum(RANGE_PRESETS).optional(),
});
const counts = {
	sales: z.int(),
	refunds: z.int(),
	gross_minor: z.int(),
	refunded_minor: z.int(),
	net_minor: z.int(),
};
const stamp = z.object({ day: date, revision: z.int() });
const report = z
	.object({
		source: z.literal("site"),
		time_zone: z.string(),
		from: date,
		to: date,
		days: z.int(),
		open_days: z.int(),
		currencies: z.array(
			z.object({
				currency: z.string(),
				minor_unit_digits: z.int(),
				reported_days: z.int(),
				other_zone_days: z.array(stamp),
				sales: z.int().nullable(),
				refunds: z.int().nullable(),
				gross_minor: z.int().nullable(),
				refunded_minor: z.int().nullable(),
				net_minor: z.int().nullable(),
				rows: z.array(stamp.extend(counts)),
			}),
		),
	})
	.meta({ id: "DailySalesReport" });
function refusal(
	c: Context<AppEnv>,
	error: "invalid" | "forbidden" | "not_found" | "conflict",
) {
	if (error === "invalid") return sendError(c, "bad_request");
	if (error === "forbidden") return sendError(c, "forbidden");
	if (error === "conflict") return sendError(c, "internal_error");
	return sendError(c, "not_found");
}
export function mountDailySalesRoutes(
	v1: OpenAPIHono<AppEnv>,
	pools: DailySalesPools | undefined,
	now: () => Date,
) {
	// Count the original bytes before Hono's UTF-8 decoder removes a
	// leading byte order mark. The schema accepts only literal ASCII.
	v1.use("/sites/:id/daily-sales", async (c, next) => {
		if (c.req.method === "PUT") {
			const bytes = new Uint8Array(await c.req.arrayBuffer());
			if (bytes.length > 1024 || bytes.some((b) => b > 127))
				return sendError(c, "bad_request");
		}
		return next();
	});
	v1.openapi(
		createRoute({
			method: "put",
			path,
			summary: "Supply one Privacy site's daily sales total",
			description:
				"Needs revenue scope for this site or the owner with CSRF. Supply one closed day in the exact site time zone, one ISO currency and the complete counts and amounts excluding tax. Refunds count on the day issued. Both amounts are nonnegative integer minor units, with net computed as gross less refunded. Flat JSON up to 1024 bytes with literal ASCII keys and labels, no duplicate keys, escapes, decimals or exponents. Start at revision 1. Increase by one to replace that day's entire currency total, never to add to it. A retry of the current submission writes nothing. Never send order or customer data.",
			request: {
				params,
				body: {
					required: true,
					content: {
						"application/json": {
							schema: dailySalesSchema.meta({ id: "DailySales" }),
						},
					},
				},
			},
			responses: {
				200: response(
					z.object({ outcome: z.enum(["stored", "replaced", "duplicate"]) }),
					"Write result.",
				),
				409: response(
					errorBodySchema,
					"Stale, conflicting or skipped revision.",
				),
				...errors,
			},
		}),
		async (c) => {
			// Hono retains the original JSON text. A parsed object alone cannot
			// establish uniqueness or distinguish rounded decimals from integers.
			const row = parseDailySales(await c.req.text());
			if (!row || new URL(c.req.url).search) return sendError(c, "bad_request");
			if (!pools) throw new Error("Missing daily sales store.");
			const result = await replaceDailySales(
				pools.write,
				c.req.valid("param").id,
				row,
				now(),
			);
			if ("error" in result && result.error === "conflict")
				return sendError(c, "conflict");
			return "error" in result
				? refusal(c, result.error)
				: c.json(result.value, 200);
		},
	);
	v1.openapi(
		createRoute({
			method: "get",
			path,
			summary: "Read daily sales and coverage for a Privacy site",
			description:
				"Needs read scope for this site or the owner. Choose a preset or inclusive local from and to dates spanning at most 366 days. These site-supplied calendar totals exclude attribution, traffic filters and rolling windows. Each currency lists only reported days. Absent days are missing, with the last open_days dates still open or in the future. Other-zone dates show only their revision for correction. Currency totals are null without a compatible report. Empty currencies means no reports in the range.",
			request: { params, query },
			responses: {
				200: response(
					report,
					"Site supplied totals, with coverage for each currency.",
				),
				...errors,
			},
		}),
		async (c) => {
			const keys = new URL(c.req.url).searchParams;
			const range = rangeSchema.safeParse(Object.fromEntries(keys));
			if (!range.success || keys.size !== Object.keys(range.data).length)
				return sendValidationFailure(c, ["from", "to", "preset"]);
			if (!pools) throw new Error("Missing daily sales store.");
			const result = await readDailySales(
				pools.read,
				c.req.valid("param").id,
				range.data,
				now(),
			);
			return "error" in result
				? refusal(c, result.error)
				: c.json(result.value, 200);
		},
	);
}
