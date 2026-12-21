import {
	MAX_RECONCILE_ROWS,
	type Movement,
	movementKey,
	movementSchema,
	polarMovementSchema,
	providerMovementSchema,
	type Statement,
	statementSchema,
} from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { AppEnv } from "../app.js";
import { sendError, sendPrivacyRefusal } from "../errors.js";
import type { RevenueQueryDeps } from "./revenue-routes.js";
import {
	ACCESS_NOTE,
	busyResponse,
	forbiddenResponse,
	guarded,
	idParamSchema,
	internalResponse,
	notFoundResponse,
	requestIdHeader,
	timeoutResponse,
	unauthorizedResponse,
	validationResponse,
} from "./routes.js";

const currency = z.object({
	currency: z.string(),
	provider_minor: z.int(),
	stored_minor: z.int(),
	difference_minor: z.int(),
});
const report = z
	.object({
		site_id: z.uuid(),
		mode: z.enum(["live", "test"]),
		provider: z.enum(["stripe", "polar"]).optional(),
		source: z.enum(["stripe_api", "polar_api", "statement"]),
		since: z.iso.datetime(),
		until: z.iso.datetime(),
		status: z.enum(["match", "difference", "blind"]),
		reason: z
			.enum(["too_many_rows", "unsupported_local_id", "total_out_of_range"])
			.nullable(),
		currencies: z.array(currency),
		missing_locally: z.array(providerMovementSchema),
		missing_upstream: z.array(providerMovementSchema),
		mismatched: z.array(
			z.object({
				provider: providerMovementSchema,
				stored: providerMovementSchema,
			}),
		),
	})
	.meta({ id: "Reconciliation" });
const route = createRoute({
	method: "post",
	path: "/sites/{id}/query/revenue/reconcile",
	summary:
		"Compare one site's Stripe or Polar movements with a supplied statement",
	description: `Read only, with the read scope. The caller supplies complete, normalized facts for one provider (Stripe by default, or Polar with canonical order and refund UUIDs) in original minor units excluding tax for one mode and UTC interval [since, until). The source is the caller's declaration, never an attestation from Stripe. The CLI uses stripe_api or polar_api for independently fetched provider records and statement for a supplied file. No credential, webhook payload or customer field is accepted. At most ${MAX_RECONCILE_ROWS} movements per side. Compare by object and movement, including amounts, dates and parent payment ids. Net difference is provider minus stored per currency. A blind answer has no comparable totals. ${ACCESS_NOTE}`,
	request: {
		params: idParamSchema,
		body: {
			required: true,
			content: {
				"application/json": {
					schema: statementSchema.meta({ id: "ReconciliationStatement" }),
				},
			},
		},
	},
	responses: {
		200: {
			description:
				"Comparison, including whether the comparison could be completed.",
			content: { "application/json": { schema: report } },
			headers: requestIdHeader,
		},
		400: validationResponse,
		401: unauthorizedResponse,
		403: forbiddenResponse,
		404: notFoundResponse,
		500: internalResponse,
		503: busyResponse,
		504: timeoutResponse,
	},
});
type Report = z.infer<typeof report>;

function compare(body: Statement, stored: Movement[]): Report {
	const { site_id, mode, source, since, until, movements } = body;
	const common = {
		site_id,
		mode,
		source,
		since,
		until,
		...(body.provider ? { provider: body.provider } : {}),
	};
	const blind = (reason: Report["reason"]): Report => ({
		...common,
		status: "blind",
		reason,
		currencies: [],
		missing_locally: [],
		missing_upstream: [],
		mismatched: [],
	});
	if (stored.length > MAX_RECONCILE_ROWS) return blind("too_many_rows");
	const schema =
		body.provider === "polar" ? polarMovementSchema : movementSchema;
	if (stored.some((row) => !schema.safeParse(row).success))
		return blind("unsupported_local_id");
	const totals = new Map<string, { provider: bigint; stored: bigint }>();
	function add(row: Movement, side: "provider" | "stored") {
		const bucket = totals.get(row.currency) ?? { provider: 0n, stored: 0n };
		bucket[side] +=
			BigInt(row.amount_minor) *
			(row.type === "refund" || row.type === "dispute" ? -1n : 1n);
		totals.set(row.currency, bucket);
	}
	const left = new Map<string, Movement>();
	for (const row of stored) {
		add(row, "stored");
		left.set(movementKey(row), row);
	}
	const missing_locally: Movement[] = [],
		mismatched: Report["mismatched"] = [];
	for (const provider of movements) {
		add(provider, "provider");
		const key = movementKey(provider),
			local = left.get(key);
		if (!local) missing_locally.push(provider);
		else if (
			local.type !== provider.type ||
			local.amount_minor !== provider.amount_minor ||
			local.currency !== provider.currency ||
			local.payment_object_id !== provider.payment_object_id ||
			Date.parse(local.occurred_at) !== Date.parse(provider.occurred_at)
		)
			mismatched.push({ provider, stored: local });
		left.delete(key);
	}
	const currencies: Report["currencies"] = [];
	for (const code of [...totals.keys()].sort()) {
		const bucket = totals.get(code);
		if (!bucket) continue;
		const { provider, stored } = bucket;
		const values = [provider, stored, provider - stored].map(Number);
		if (!values.every(Number.isSafeInteger)) return blind("total_out_of_range");
		currencies.push({
			currency: code,
			provider_minor: Number(provider),
			stored_minor: Number(stored),
			difference_minor: Number(provider - stored),
		});
	}
	return {
		...common,
		status:
			left.size || missing_locally.length || mismatched.length
				? "difference"
				: "match",
		reason: null,
		currencies,
		missing_locally,
		missing_upstream: [...left.values()],
		mismatched,
	};
}

export function mountReconcile(
	v1: OpenAPIHono<AppEnv>,
	deps: RevenueQueryDeps,
) {
	v1.openapi(route, async (c) => {
		const site = await deps.sites.get(c.req.valid("param").id);
		if (!site) return sendError(c, "not_found");
		if (site.settings.analytics_mode !== "extended")
			return sendPrivacyRefusal(c);
		const body = c.req.valid("json");
		if (body.site_id !== site.id) return sendError(c, "bad_request");
		const rows = await guarded(c, () =>
			deps.store.reconciliationRows(
				site.id,
				body.mode === "live",
				new Date(body.since),
				new Date(body.until),
				body.provider ?? "stripe",
			),
		);
		if (rows instanceof Response) return rows as never;
		return c.json(compare(body, rows), 200);
	});
}
