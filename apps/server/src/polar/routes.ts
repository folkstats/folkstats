import {
	errorBodySchema,
	POLAR_API_VERSION,
	polarResolvedSchema,
} from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type pg from "pg";
import type { AppEnv } from "../app.js";
import type { SecretBox } from "../auth/secret-box.js";
import type { TrustedProxies } from "../client-address.js";
import {
	failedFields,
	sendError,
	sendPrivacyRefusal,
	sendValidationFailure,
} from "../errors.js";
import type { Identifier } from "../identify.js";
import {
	changeConnection,
	connections,
	openKey,
	RESULTS,
	type Stored,
} from "../store/pg-polar.js";
import type { RevenueStore } from "../store/revenue-store.js";
import type { Site, SiteStore } from "../store/site-store.js";
import { polarKey } from "./signature.js";
import { webhook } from "./webhook.js";

export interface PolarDeps {
	pool: pg.Pool | undefined;
	sites: SiteStore;
	box: SecretBox;
	revenue: RevenueStore;
	identifier: Pick<Identifier, "fromPayment">;
	now: () => Date;
	publicUrl: string | undefined;
	trusted: TrustedProxies | undefined;
	bodyTimeLimitMs: number | undefined;
}

const params = z.object({ id: z.uuid() });
const byMode = params.extend({ mode: z.enum(["test", "live"]) });
const result = z.enum(RESULTS);
const mode = z
	.object({
		webhook_url: z
			.string()
			.nullable()
			.describe(
				"Expected endpoint on the configured HTTPS public origin, or null until configured.",
			),
		secret_held: z.boolean(),
		secret_opens: z.boolean(),
		last_verified_at: z
			.string()
			.nullable()
			.describe(
				"Latest authenticated, classified webhook attempt in this mode.",
			),
		last_result: result.nullable(),
		last_problem: z
			.enum(["pending", "unsupported"])
			.nullable()
			.describe(
				"Most recent delivery needing review for this connection, even after later success. Reconcile independently.",
			),
		last_problem_at: z.string().nullable(),
		revision: z
			.uuid()
			.nullable()
			.describe("Current local connection revision, null before connecting."),
	})
	.meta({ id: "PolarMode" });
const connection = z
	.object({
		site_id: z.uuid(),
		settings: polarResolvedSchema.nullable(),
		api_version: z.string(),
		event_types: z.array(z.string()),
		test: mode,
		live: mode,
	})
	.meta({ id: "PolarConnection" });
const put = z.strictObject({
	secret: z
		.string()
		.max(255)
		.refine((s) => polarKey(s) !== null)
		.describe(
			"New Standard Webhooks whsec_ signing secret, only for this site and mode.",
		),
	confirm: z.literal(true),
	revision: z.uuid().nullable(),
	webhook_url: z.string().max(2048),
	settings: polarResolvedSchema,
});
const remove = z.strictObject({ confirm: z.literal(true), revision: z.uuid() });
const headers = z.object({ "x-request-id": z.string() });
const error = (description: string) => ({
	description,
	content: { "application/json": { schema: errorBodySchema } },
	headers,
});
const responses = {
	200: {
		description:
			"Local connection and verified delivery health. No signing secret or provider payload.",
		content: { "application/json": { schema: connection } },
		headers,
	},
	400: error("Invalid request."),
	401: error("Sign in or supply a key."),
	403: error("Privacy mode or insufficient scope."),
	404: error("Site absent, archived or outside the grant."),
	500: error("Unexpected failure."),
};
const changes = {
	...responses,
	409: error("Scope, address, revision, or signing secret ownership conflict."),
};
const getRoute = createRoute({
	method: "get",
	path: "/sites/{id}/polar",
	summary: "Preview Polar setup and check delivery health",
	description:
		"Extended only. Needs the owner's session or read scope. Reads local state only. The operator creates a dedicated JSON endpoint in the selected Polar environment.",
	request: { params },
	responses,
});
const putRoute = createRoute({
	method: "put",
	path: "/sites/{id}/polar/{mode}",
	summary: "Connect a dedicated Polar endpoint locally",
	description:
		"Extended only. Needs the owner's session or both manage and revenue scopes. Confirm the preview address, exact scope and revision. Repeating the current secret keeps the revision. A different secret rotates only this mode. Disconnect both modes before changing selection or trust. No request goes to Polar.",
	request: {
		params: byMode,
		body: { required: true, content: { "application/json": { schema: put } } },
	},
	responses: changes,
});
const deleteRoute = createRoute({
	method: "delete",
	path: "/sites/{id}/polar/{mode}",
	summary: "Disconnect one Polar endpoint locally",
	description:
		"Extended only. Needs the owner's session or both manage and revenue scopes. Removes the current sealed secret and delivery status, retaining money and replay ownership. The operator must separately disable that endpoint at Polar.",
	request: {
		params: byMode,
		body: {
			required: true,
			content: { "application/json": { schema: remove } },
		},
	},
	responses: changes,
});
const webhookRoute = createRoute({
	method: "post",
	path: "/integrations/polar/{id}/{mode}",
	summary: "Receive a signed Polar delivery",
	description:
		"Requires Standard Webhooks webhook-id, webhook-timestamp and webhook-signature over the exact request bytes, within five minutes. JSON up to 1 MiB. Requires webhook-api-version and signed api_version 2026-10. Dedicated, separately keyed test and live routes. Extended sites only. An order owns its site before any refund counts. Retry pending refunds after the paid order. No request bodies are logged.",
	request: { params: z.object({ id: z.string(), mode: z.string() }) },
	responses: {
		200: {
			description:
				"Verified and classified. Only recorded writes new money or fills a missing value.",
			content: { "application/json": { schema: z.object({ result }) } },
			headers,
		},
		400: error("Delivery refused."),
		429: error("No available body slot."),
		500: error("Storage failure. Retry."),
		503: error("The verified paid order has not arrived. Retry."),
	},
});

export function mountPolar(v1: OpenAPIHono<AppEnv>, deps: PolarDeps) {
	const origin = deps.publicUrl ? new URL(deps.publicUrl) : null;
	const address = (id: string, live: boolean) =>
		origin?.protocol === "https:"
			? `${origin.origin}/v1/integrations/polar/${id}/${live ? "live" : "test"}`
			: null;
	const status = async (site: Site) => {
		const rows = await connections(deps.pool, site.id);
		const state = (live: boolean) => {
			const row: Stored | undefined = rows.find((r) => r.livemode === live);
			return {
				webhook_url: address(site.id, live),
				secret_held: !!row,
				secret_opens: !!row && openKey(row, deps.box) !== null,
				revision: row?.revision ?? null,
				last_verified_at: row?.last_verified_at?.toISOString() ?? null,
				last_result: row?.last_result ?? null,
				last_problem: row?.last_problem ?? null,
				last_problem_at: row?.last_problem_at?.toISOString() ?? null,
			};
		};
		return {
			site_id: site.id,
			settings: site.settings.polar ?? null,
			api_version: POLAR_API_VERSION,
			event_types: [
				"order.paid",
				"order.refunded",
				"refund.created",
				"refund.updated",
			],
			test: state(false),
			live: state(true),
		};
	};
	v1.openapi(
		getRoute,
		async (c) => {
			const site = await deps.sites.get(c.req.valid("param").id);
			if (!site || site.archivedAt) return sendError(c, "not_found");
			if (site.settings.analytics_mode !== "extended")
				return sendPrivacyRefusal(c);
			return c.json(await status(site), 200);
		},
		(r, c) => {
			if (!r.success)
				return sendValidationFailure(c, failedFields(r.error.issues));
		},
	);
	v1.openapi(
		putRoute,
		async (c) => {
			const { id, mode } = c.req.valid("param"),
				body = c.req.valid("json"),
				live = mode === "live";
			const site = await deps.sites.get(id);
			if (!site || site.archivedAt) return sendError(c, "not_found");
			if (site.settings.analytics_mode !== "extended")
				return sendPrivacyRefusal(c);
			if (
				!deps.pool ||
				body.webhook_url !== address(site.id, live) ||
				!(await changeConnection(deps.pool, deps.box, site.id, live, body))
			)
				return sendError(c, "conflict");
			return c.json(await status(site), 200);
		},
		(r, c) => {
			if (!r.success)
				return sendValidationFailure(c, failedFields(r.error.issues));
		},
	);
	v1.openapi(
		deleteRoute,
		async (c) => {
			const { id, mode } = c.req.valid("param"),
				body = c.req.valid("json");
			const site = await deps.sites.get(id);
			if (!site || site.archivedAt) return sendError(c, "not_found");
			if (site.settings.analytics_mode !== "extended")
				return sendPrivacyRefusal(c);
			if (
				!deps.pool ||
				!(await changeConnection(
					deps.pool,
					deps.box,
					site.id,
					mode === "live",
					body,
				))
			)
				return sendError(c, "conflict");
			return c.json(await status(site), 200);
		},
		(r, c) => {
			if (!r.success)
				return sendValidationFailure(c, failedFields(r.error.issues));
		},
	);
	v1.openapi(webhookRoute, webhook(deps));
}
