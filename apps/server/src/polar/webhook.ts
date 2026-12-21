import { randomBytes } from "node:crypto";
import {
	acceptsPolarWebhookVersion,
	isRevenueTime,
	mapPolarWebhook,
} from "@folkstats/core";
import type { Context } from "hono";
import type { AppEnv } from "../app.js";
import { clientAddress, createTrustedProxies } from "../client-address.js";
import { sendError } from "../errors.js";
import { readCappedBody } from "../ingest.js";
import { writeRevenue } from "../revenue-write.js";
import {
	connections,
	mark,
	openKey,
	PolarRefusal,
	type Result,
} from "../store/pg-polar.js";
import { createBodySlots } from "../stripe/body-slots.js";
import { exclusions } from "./exclusions.js";
import type { PolarDeps } from "./routes.js";
import { verifyPolar } from "./signature.js";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const decoder = new TextDecoder("utf-8", { fatal: true });

export function webhook(deps: PolarDeps) {
	const excluded = exclusions();
	const slots = createBodySlots({ kept: 0, keptFor: [] });
	const trusted = deps.trusted ?? createTrustedProxies([]);
	const standIn = randomBytes(32);
	const placeholder = deps.box.seal(
		standIn.toString("base64"),
		"polar:stand-in",
	);
	return async (c: Context<AppEnv>) => {
		const slot = slots.take(
			clientAddress(
				c.env.incoming.socket.remoteAddress,
				c.req.header("x-forwarded-for"),
				trusted,
			),
		);
		if (!slot.ok) return sendError(c, "rate_limited");
		try {
			const bytes = await readCappedBody(
				c.req.raw,
				1024 * 1024,
				deps.bodyTimeLimitMs ?? 2000,
			);
			if (typeof bytes === "string") return sendError(c, "bad_request");
			const id = c.req.param("id") ?? "",
				mode = c.req.param("mode"),
				live = mode === "live";
			if (!uuid.test(id) || (mode !== "live" && mode !== "test"))
				return sendError(c, "bad_request");
			const row = (await connections(deps.pool, id)).find(
				(r) => r.livemode === live,
			);
			if (!row) deps.box.open(placeholder, "polar:stand-in");
			const key = row ? openKey(row, deps.box) : null;
			const now = deps.now();
			const version = c.req.header("webhook-api-version");
			if (
				!verifyPolar(c.req.raw.headers, bytes, key ?? standIn, now) ||
				!row ||
				!key ||
				!deps.pool ||
				!acceptsPolarWebhookVersion(version)
			)
				return sendError(c, "bad_request");
			const site = await deps.sites.get(id);
			if (
				!site ||
				site.archivedAt ||
				site.settings.analytics_mode !== "extended" ||
				!site.settings.polar
			)
				return sendError(c, "bad_request");
			let payload: unknown;
			try {
				payload = JSON.parse(decoder.decode(bytes));
			} catch {
				return sendError(c, "bad_request");
			}
			const context = {
				site: site.siteKey,
				settings: row.scope,
				livemode: live,
			};
			const mapped = mapPolarWebhook(payload, context, version);
			const envelope = payload as {
				type?: unknown;
				data?: { metadata?: { mm_site?: unknown } };
			} | null;
			const tag = envelope?.data?.metadata?.mm_site;
			let result: Result;
			if (mapped.kind === "foreign" && envelope?.type === "order.paid") {
				// The mapper may decide scope before checking all amounts and
				// subscription fields. Validate those too before remembering a
				// foreign object. Never write the result of this second pass.
				const candidate = mapPolarWebhook(
					payload,
					{
						...context,
						site: typeof tag === "string" ? tag : site.siteKey,
						settings: {
							...row.scope,
							product_ids: [],
							trust_external_customer_id: false,
						},
					},
					version,
				);
				result = "foreign";
				if (
					candidate.kind === "order" &&
					isRevenueTime(candidate.event.occurred_at, now)
				)
					excluded.note(row.revision, candidate.event.provider_object_id);
				else if (candidate.kind !== "foreign") result = "unsupported";
			} else if (!("event" in mapped)) result = mapped.kind;
			else if (!isRevenueTime(mapped.event.occurred_at, now))
				result = "unsupported";
			else {
				const body = mapped.event;
				const tagged = mapped.kind === "order" && tag === site.siteKey;
				try {
					const written = await writeRevenue(
						{
							store: deps.revenue,
							identifier: deps.identifier,
							polar: { revision: row.revision, scope: row.scope, tagged },
						},
						site,
						{
							siteId: id,
							provider: "polar",
							livemode: live,
							type: body.type,
							providerObjectId: body.provider_object_id,
							paymentObjectId: body.payment_object_id ?? null,
							occurredAt: new Date(body.occurred_at),
							receivedAt: now,
							amountMinor: body.amount_minor,
							amountWithTaxMinor: body.amount_with_tax_minor ?? null,
							currency: body.currency,
							settledAmountMinor: null,
							settledCurrency: null,
							customerRef: body.customer_ref ?? null,
							subscriptionRef: body.subscription_ref ?? null,
							productRef: body.product_ref ?? null,
							userId: body.user_id ?? null,
						},
					);
					if (written.outcome === "disabled")
						return sendError(c, "bad_request");
					result =
						written.outcome === "duplicate"
							? "duplicate"
							: written.outcome === "stored" || written.outcome === "updated"
								? "recorded"
								: "unsupported";
				} catch (error) {
					if (!(error instanceof PolarRefusal)) throw error;
					if (error.kind === "stale") return sendError(c, "bad_request");
					result = error.kind;
					if (
						result === "pending" &&
						body.payment_object_id &&
						excluded.has(row.revision, body.payment_object_id)
					)
						result = "foreign";
				}
			}
			await mark(deps.pool, row, result, now);
			if (result === "pending") return sendError(c, "busy");
			return c.json({ result }, 200);
		} finally {
			slot.release();
		}
	};
}
