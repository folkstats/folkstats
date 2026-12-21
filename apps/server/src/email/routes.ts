import {
	emailSetupResultSchema,
	emailStatusSchema,
	errorBodySchema,
	inboxSchema,
} from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { AppEnv } from "../app.js";
import { accessOf } from "../auth/access.js";
import { sendError, sendPrivacyRefusal } from "../errors.js";
import { idParamSchema } from "../query/routes.js";
import type { SiteStore } from "../store/site-store.js";
import type { RunDigest } from "./digest.js";
import type { PgEmailSetup } from "./setup.js";

const headers = z.object({ "x-request-id": z.string() });
const error = (description: string) => ({
	description,
	content: { "application/json": { schema: errorBodySchema } },
	headers,
});
const errors = {
	401: error("Sign in as the owner or supply an API key."),
	403: error(
		"Site-restricted key, missing scope or invalid session CSRF token.",
	),
	500: error("Email setup or database unavailable."),
};

const setup = createRoute({
	method: "post",
	path: "/email/setup",
	summary: "Connect the installation sender and submit one test email",
	description:
		"Needs the owner's session and CSRF token or all-site read and manage. Use the operator's own inbox. An optional provider key connects an existing workspace. Without a key a new installation starts signup. Keep run_id stable until the test finishes. Acceptance does not establish delivery or grant access to data.",
	request: {
		body: {
			required: true,
			content: {
				"application/json": {
					schema: z
						.object({
							to: inboxSchema,
							site_id: z.uuid(),
							run_id: z.uuid(),
							api_key: z
								.string()
								.regex(/^[!-~]{1,2048}$/)
								.optional(),
						})
						.strict(),
				},
			},
		},
	},
	responses: {
		200: {
			description: "Setup state and an opaque recipient ID after acceptance.",
			content: { "application/json": { schema: emailSetupResultSchema } },
			headers,
		},
		400: error("Invalid inbox or request."),
		...errors,
	},
});
const status = createRoute({
	method: "get",
	path: "/email/status",
	summary: "Inspect the installation sender",
	description:
		"Needs the owner's session or all-site read. Checks the active mailbox, readiness and budget without sending. Returns no inboxes, keys or provider responses.",
	responses: {
		200: {
			description:
				"Current readiness and times of the last accepted and failed attempts.",
			content: { "application/json": { schema: emailStatusSchema } },
			headers,
		},
		...errors,
	},
});
const digest = createRoute({
	method: "post",
	path: "/email/digest",
	summary:
		"Preview or queue this week's digests for every authorized recipient",
	description:
		"Needs the owner's session and CSRF token or all-site read and manage. Monday noon UTC starts a new delivery week. Reports compare the last two complete Monday through Sunday weeks in each site's time zone. Opt-in digest_search and digest_changes add local Search and marker comparisons only when available. Preview reads current data without sending or writing. Queue requires confirm true and submits to the outbox. An existing entry stays unchanged.",
	request: {
		body: {
			required: true,
			content: {
				"application/json": {
					schema: z.discriminatedUnion("action", [
						z.object({ action: z.literal("preview") }).strict(),
						z
							.object({ action: z.literal("queue"), confirm: z.literal(true) })
							.strict(),
					]),
				},
			},
		},
	},
	responses: {
		200: {
			description:
				"Preview messages or counts of queue submissions and entries already present. A submission does not establish delivery.",
			content: {
				"application/json": {
					schema: z.object({
						messages: z.array(
							z.object({
								recipient_id: z.uuid(),
								mode: z.enum(["combined", "per_site"]),
								weekday: z.int().min(1).max(7),
								subject: z.string(),
								text: z.string(),
								html: z.string(),
							}),
						),
						submitted: z.int().nonnegative(),
						existing: z.int().nonnegative(),
					}),
				},
			},
			headers,
		},
		400: error("Choose preview or confirm a queue request."),
		...errors,
	},
});
const previewSale = createRoute({
	method: "get",
	path: "/sites/{id}/email/preview-sale",
	summary: "Preview a reduced sale notification without sending",
	description:
		"Site read on an active Extended site. Uses the latest positive payment by receipt time and omits the private timeline link. Live by default.",
	request: {
		params: idParamSchema,
		query: z.object({ mode: z.enum(["test", "live"]).optional() }).strict(),
	},
	responses: {
		200: {
			description: "Plain text sale preview.",
			content: {
				"application/json": {
					schema: z.object({ subject: z.string(), text: z.string() }),
				},
			},
			headers,
		},
		400: error("Invalid mode or site."),
		404: error("No matching payment or active site."),
		...errors,
	},
});
const timeline = createRoute({
	method: "get",
	path: "/email/sales/{token}",
	summary: "Open a payment timeline from a sale notification",
	description:
		"Requires the owner session. An opaque reference grants no access. Rechecks the current site and actor before redirecting.",
	request: { params: z.object({ token: z.uuid() }) },
	responses: {
		303: { description: "The owner dashboard timeline." },
		400: error("Invalid reference."),
		404: error("Timeline unavailable."),
		...errors,
	},
});
export function mountEmailRoutes(
	v1: OpenAPIHono<AppEnv>,
	now: () => Date,
	sites: SiteStore,
	email?: PgEmailSetup,
	runDigest?: RunDigest,
) {
	v1.openapi(digest, async (c) =>
		runDigest
			? c.json(await runDigest(c.req.valid("json").action, now()), 200)
			: sendError(c, "internal_error"),
	);
	v1.openapi(previewSale, async (c) => {
		c.header("cache-control", "no-store");
		const site = await sites.get(c.req.valid("param").id);
		if (!site || site.archivedAt) return sendError(c, "not_found");
		if (site.settings.analytics_mode !== "extended")
			return sendPrivacyRefusal(c);
		if (!email) return sendError(c, "internal_error");
		const result = await email.sales.preview(
			site.id,
			c.req.valid("query").mode !== "test",
		);
		return result ? c.json(result, 200) : sendError(c, "not_found");
	});
	v1.openapi(timeline, async (c) => {
		c.header("cache-control", "no-store");
		c.header("referrer-policy", "no-referrer");
		if (accessOf(c).kind !== "owner") return sendError(c, "forbidden");
		if (!email) return sendError(c, "internal_error");
		const location = await email.sales.timeline(c.req.valid("param").token);
		return location ? c.redirect(location, 303) : sendError(c, "not_found");
	});
	v1.openapi(setup, async (c) =>
		email
			? c.json(await email.setup(c.req.valid("json")), 200)
			: sendError(c, "internal_error"),
	);
	v1.openapi(status, async (c) =>
		email ? c.json(await email.status(), 200) : sendError(c, "internal_error"),
	);
}
