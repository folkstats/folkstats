import type { ApiClient } from "@folkstats/api-client";
import {
	type Movement,
	mapPolarOrder,
	mapPolarRefund,
	POLAR_API_VERSION,
	type PolarContext,
	polarResolvedSchema,
	type RevenueEvent,
	statementSchema,
} from "@folkstats/core";
import type { CommandContext } from "./command.js";
import type { Site } from "./doctor/framework.js";
import { compare } from "./stripe/compare.js";
import type { Period } from "./stripe/provider.js";

type Reader = Pick<CommandContext, "provider" | "env">;
type Mode = "test" | "live";
type Row = Record<string, unknown>;
class Incomplete extends Error {}
function need(
	test: unknown,
	reason = "A Polar record has an unsupported shape, amount or scope.",
): asserts test {
	if (!test) throw new Incomplete(reason);
}
function row(x: unknown): Row {
	need(x !== null && typeof x === "object" && !Array.isArray(x));
	return x as Row;
}
function amount(x: unknown): number {
	need(typeof x === "number" && Number.isSafeInteger(x) && x >= 0);
	return x;
}

// Neither list supports a date range. Read both in full, including orders
// outside the interval which can own refunds inside it. Never follow links.
async function list(
	context: Reader,
	ctx: PolarContext,
	token: string,
	resource: "orders" | "refunds",
) {
	const base = ctx.livemode
		? "https://api.polar.sh"
		: "https://sandbox-api.polar.sh";
	const seen = new Set<string>();
	const records: Row[] = [];
	let total: number | undefined;
	const incomplete =
		"Polar pagination was incomplete or changed. Retry on a quiet account or supply a complete statement.";
	for (let page = 1; ; page++) {
		const url = new URL(`/v1/${resource}/`, base);
		url.searchParams.set("organization_id", ctx.settings.organization_id);
		url.searchParams.set("limit", "100");
		url.searchParams.set("page", String(page));
		const response = await context.provider.fetch(
			new Request(url, {
				headers: {
					authorization: `Bearer ${token}`,
					"Polar-Version": POLAR_API_VERSION,
				},
				redirect: "manual",
				signal: AbortSignal.timeout(context.provider.timeoutMs),
			}),
		);
		need(
			response.status === 200 &&
				response.headers.get("Polar-Version") === POLAR_API_VERSION,
			"Polar did not return the pinned API version and a successful read. Check the mode, permissions and rate limits.",
		);
		const body = row(await response.json()),
			pagination = row(body.pagination);
		const count = amount(pagination.total_count),
			pages = amount(pagination.max_page);
		total ??= count;
		need(
			total === count &&
				(pages === Math.ceil(count / 100) || (count === 0 && pages === 1)) &&
				Array.isArray(body.items) &&
				body.items.length === Math.min(100, total - records.length),
			incomplete,
		);
		need(
			pages <= 20,
			"The Polar read limit is 20 pages per list. Supply a complete statement.",
		);
		for (const raw of body.items) {
			const item = row(raw);
			need(typeof item.id === "string" && !seen.has(item.id), incomplete);
			seen.add(item.id);
			need(item.livemode === undefined || item.livemode === ctx.livemode);
			need(
				item.organization_id === undefined ||
					item.organization_id === ctx.settings.organization_id,
			);
			records.push(item);
		}
		if (page >= pages) return records;
	}
}

function movement(e: RevenueEvent): Movement {
	return {
		provider_object_id: e.provider_object_id,
		type: e.type,
		payment_object_id: e.payment_object_id ?? null,
		amount_minor: e.amount_minor,
		currency: e.currency,
		occurred_at: e.occurred_at,
	};
}

async function statement(
	context: Reader,
	site: Site,
	mode: Mode,
	period: Period,
) {
	const token =
		context.env[
			mode === "test" ? "METRICS_POLAR_TEST_TOKEN" : "METRICS_POLAR_LIVE_TOKEN"
		];
	need(
		token &&
			/^[A-Za-z0-9._~-]{16,512}$/.test(token) &&
			!token.startsWith("whsec_"),
		"The mode's Polar organization access token is missing or malformed.",
	);
	const settings = polarResolvedSchema.safeParse(site.settings.polar);
	need(
		site.settings.analytics_mode === "extended" &&
			site.archived_at === null &&
			settings.success,
		"Select an active Extended site with a Polar organization.",
	);
	const ctx = {
		settings: settings.data,
		site: site.site_key,
		livemode: mode === "live",
	};
	const orders = await list(context, ctx, token, "orders");
	const refunds = await list(context, ctx, token, "refunds");
	need(
		orders.length > 0,
		"An empty order list cannot establish the token's organization.",
	);
	const movements: Movement[] = [];
	const start = Date.parse(period.since),
		end = Date.parse(period.until);
	function include(event: RevenueEvent) {
		const at = Date.parse(event.occurred_at);
		if (at >= start && at < end) movements.push(movement(event));
	}

	// Scope the independent provider snapshot with the same public selection as
	// ingest. Compare the net amount against gross less tax and check the whole
	// list of individual refund IDs against the provider's order totals.
	const payments = new Map<
		string,
		{ event: RevenueEvent; remaining: number; tax: number }
	>();
	const other = new Set<string>();
	for (const o of orders) {
		need(
			row(o.customer).organization_id === ctx.settings.organization_id &&
				(o.product === null ||
					row(o.product).organization_id === ctx.settings.organization_id),
		);
		const mapped = mapPolarOrder(o, ctx);
		if (mapped.kind === "foreign") {
			// A different product or explicit site tag is expected in a shared organization.
			need(
				typeof o.id === "string" &&
					((ctx.settings.product_ids.length > 0 &&
						typeof o.product_id === "string" &&
						!ctx.settings.product_ids.includes(o.product_id)) ||
						(typeof row(o.metadata).mm_site === "string" &&
							row(o.metadata).mm_site !== site.site_key)),
			);
			other.add(o.id);
			continue;
		}
		if (mapped.kind === "ignored") continue;
		need(mapped.kind === "order");
		const { event } = mapped;
		need(amount(o.total_amount) - amount(o.tax_amount) === event.amount_minor);
		const remaining = amount(o.refunded_amount),
			tax = amount(o.refunded_tax_amount);
		need(remaining <= event.amount_minor && tax <= amount(o.tax_amount));
		payments.set(event.provider_object_id, { event, remaining, tax });
		include(event);
	}
	for (const r of refunds) {
		const mapped = mapPolarRefund(r, ctx);
		if (mapped.kind === "ignored") continue;
		need(mapped.kind === "refund" && mapped.event.payment_object_id);
		const { event } = mapped;
		const parent = mapped.event.payment_object_id;
		if (other.has(parent)) continue;
		const payment = payments.get(parent);
		need(
			payment &&
				payment.event.customer_ref === event.customer_ref &&
				payment.event.subscription_ref === event.subscription_ref &&
				payment.event.currency === event.currency,
			"A Polar refund could not be tied to the same order, customer, subscription and currency.",
		);
		need(event.amount_minor === amount(r.amount));
		payment.remaining -= amount(r.amount);
		payment.tax -= amount(r.tax_amount);
		include(event);
	}
	for (const { remaining, tax } of payments.values())
		need(
			remaining === 0 && tax === 0,
			"Successful individual refunds disagree with cumulative Polar order amounts. Retry after pending changes settle.",
		);
	const result = statementSchema.safeParse({
		site_id: site.id,
		provider: "polar",
		mode,
		source: "polar_api",
		complete: true,
		...period,
		movements,
	});
	need(
		result.success,
		"The Polar movements are incomplete or exceed the statement limit.",
	);
	return result.data;
}

export async function polarComparison(
	context: Reader,
	api: ApiClient,
	site: Site,
	mode: Mode,
	period: Period,
) {
	try {
		const body = await statement(context, site, mode, period);
		const report = await compare(api, body);
		need(
			report.provider === "polar" &&
				report.site_id === site.id &&
				report.mode === mode &&
				report.source === body.source &&
				report.since === period.since &&
				report.until === period.until,
			"Folkstats returned a comparison for a different scope.",
		);
		return report;
	} catch (error) {
		return {
			status: "blind" as const,
			provider: "polar" as const,
			site_id: site.id,
			mode,
			...period,
			reason:
				error instanceof Incomplete
					? error.message
					: "Polar reads or the Folkstats comparison failed. No comparison is available.",
		};
	}
}
