import { setTimeout as delay } from "node:timers/promises";
import type { components } from "@folkstats/api-client";
import {
	isCurrency,
	type Movement,
	movementKey,
	type Statement,
	statementSchema,
} from "@folkstats/core";
import {
	SITE_METADATA_KEY,
	STRIPE_API_BASE,
	type StripeApiOptions,
} from "./api.js";

type Site = components["schemas"]["Site"];
type Connection = components["schemas"]["StripeConnection"];
type Raw = Record<string, unknown>;
export type Period = { since: string; until: string };
const DAY = 86400000;
export class Unseen extends Error {}
function need(
	test: unknown,
	reason = "A Stripe record has an unsupported shape or amount.",
): asserts test {
	if (!test) throw new Unseen(reason);
}
function record(value: unknown): Raw {
	need(value && typeof value === "object" && !Array.isArray(value));
	return value as Raw;
}
function ref(value: unknown): string {
	const id = typeof value === "string" ? value : record(value).id;
	need(typeof id === "string" && /^[a-zA-Z0-9_]{1,255}$/.test(id));
	return id;
}
function integer(value: unknown) {
	need(typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
	return value;
}
function time(value: unknown) {
	const seconds = integer(value);
	need(seconds > 0 && seconds < 253402300800);
	return new Date(seconds * 1000).toISOString();
}

// Never relay Stripe's response body or request details on a failure.
function reader(options: StripeApiOptions) {
	const base = (options.base ?? STRIPE_API_BASE).replace(/\/+$/, "");
	let calls = 0;
	async function get(path: string) {
		need(
			++calls <= 32,
			"The provider read limit was reached. Use a normalized statement.",
		);
		if (calls > 1) await delay(50);
		const res = await (options.fetch ?? fetch)(
			new Request(base + "/v1/" + path, {
				headers: {
					authorization: `Bearer ${options.key}`,
					"stripe-version": options.version,
				},
				redirect: "manual",
				signal: AbortSignal.timeout(options.timeoutMs),
			}),
		);
		need(
			res.status === 200,
			"Stripe could not provide every required read. Check the account, permissions and rate limits.",
		);
		return record(await res.json());
	}
	async function list(resource: string, query = new URLSearchParams()) {
		query.set("limit", "100");
		const rows: Raw[] = [];
		const seen = new Set<string>();
		for (let page = 0; page < 20; page++) {
			const result = await get(resource + "?" + query);
			need(
				result.object === "list" &&
					Array.isArray(result.data) &&
					typeof result.has_more === "boolean",
			);
			for (const value of result.data) {
				const row = record(value),
					id = ref(row.id);
				// Refund objects omit livemode. The key, endpoint and parent establish
				// it there, and an explicit conflict must still fail closed.
				const sameMode =
					row.livemode === options.livemode ||
					(resource === "refunds" && row.livemode === undefined);
				need(
					sameMode && !seen.has(id),
					"Stripe returned mixed modes or a repeated page.",
				);
				seen.add(id);
				rows.push(row);
			}
			if (!result.has_more) return rows;
			need(result.data.length > 0);
			query.set("starting_after", ref(rows.at(-1)));
		}
		throw new Unseen(
			"Stripe's list exceeded the page limit. Use a normalized statement.",
		);
	}
	return { get, list };
}

// Independent conversion of the documented Stripe units. Refuse currencies
// with a different minor unit or an unclear exception instead of rounding.
function amount(raw: unknown, code: unknown) {
	need(typeof code === "string");
	const currency = code.toUpperCase();
	need(isCurrency(currency) && currency !== "UGX" && currency !== "MGA");
	let minor = integer(raw);
	if (currency === "ISK") {
		need(minor % 100 === 0);
		minor /= 100;
	} else {
		const zero = [
			"BIF",
			"CLP",
			"DJF",
			"GNF",
			"JPY",
			"KMF",
			"KRW",
			"PYG",
			"RWF",
			"VND",
			"VUV",
			"XAF",
			"XOF",
			"XPF",
		].includes(currency);
		const digits = new Intl.NumberFormat("en", {
			style: "currency",
			currency,
		}).resolvedOptions().maximumFractionDigits;
		need(digits === (zero ? 0 : 2));
	}
	return { currency, amount_minor: minor };
}

type Payment = { row: Movement; total: number; ours: boolean; older: boolean };
function payment(
	site: Site,
	raw: Raw,
	at: string,
	older = false,
): Payment | null {
	const settings = site.settings.stripe;
	let id: string, net: number, total: number, metadata: unknown;
	let type: Movement["type"] = "payment";
	let matchesProduct = false;
	if (raw.object === "checkout.session") {
		if (raw.mode === "subscription" || raw.mode === "setup") return null;
		need(raw.mode === "payment");
		if (
			raw.payment_status === "unpaid" ||
			raw.payment_status === "no_payment_required"
		)
			return null;
		need(raw.payment_status === "paid");
		id = ref(raw.payment_intent);
		total = integer(raw.amount_total);
		net = total - integer(record(raw.total_details).amount_tax);
		need(Object.hasOwn(raw, "metadata"));
		metadata = raw.metadata;
	} else {
		need(raw.object === "invoice" && raw.status === "paid");
		if (raw.parent === null) return null;
		const parent = record(raw.parent);
		if (parent.type === "quote_details") return null;
		need(parent.type === "subscription_details");
		const subscription = record(parent.subscription_details);
		ref(subscription.subscription);
		need(Object.hasOwn(subscription, "metadata"));
		metadata = subscription.metadata;
		if (settings.products.length && !metadataTag(metadata)) {
			const lines = record(raw.lines);
			need(
				lines.has_more === false && Array.isArray(lines.data),
				"Invoice lines are incomplete.",
			);
			need(
				lines.total_count === undefined ||
					lines.total_count === lines.data.length,
			);
			for (const line of lines.data) {
				const pricing = record(record(line).pricing);
				need(pricing.type === "price_details");
				const details = record(pricing.price_details);
				const ids = [ref(details.price), ref(details.product)];
				if (ids.some((id) => settings.products.includes(id)))
					matchesProduct = true;
			}
		}
		id = ref(raw.id);
		at = time(record(raw.status_transitions).paid_at);
		total = integer(raw.total);
		net = integer(raw.total_excluding_tax);
		need(total >= net);
		if (raw.billing_reason !== "subscription_create") {
			need(
				[
					"subscription_cycle",
					"subscription_update",
					"subscription_threshold",
					"subscription",
				].includes(String(raw.billing_reason)),
				"The provider has a subscription billing reason without a revenue mapping.",
			);
			type = "renewal";
		}
	}
	const tag = metadataTag(metadata);
	const ours =
		tag === null
			? !settings.require_site_tag &&
				(!settings.products.length || matchesProduct)
			: tag === site.site_key;
	return {
		row: {
			provider_object_id: id,
			payment_object_id: null,
			type,
			occurred_at: at,
			...amount(net, raw.currency),
		},
		total: amount(total, raw.currency).amount_minor,
		ours,
		older,
	};
}
function metadataTag(metadata: unknown) {
	if (metadata == null) return null;
	const tag = record(metadata).mm_site;
	if (tag == null || tag === "") return null;
	need(typeof tag === "string");
	return tag;
}

function credit(dispute: Raw) {
	if (dispute.status === "won") return dispute.amount;
	const txs = dispute.balance_transactions;
	need(Array.isArray(txs));
	const positives = txs.map(record).filter((tx) => {
		need(
			tx.object === "balance_transaction" && Number.isSafeInteger(tx.amount),
		);
		return Number(tx.amount) > 0;
	});
	const tx = positives[0];
	need(
		positives.length === 1 &&
			tx &&
			tx.currency === dispute.currency &&
			tx.net === tx.amount &&
			tx.fee === 0 &&
			tx.exchange_rate === null &&
			tx.reporting_category === "dispute_reversal",
		"Stripe's dispute credit is ambiguous.",
	);
	return tx.amount;
}

// Work only from provider facts. Running signed totals distribute fractional
// tax in occurrence order, with a credit beside its debit for rounding only.
function adjust(parent: Payment, rows: Movement[]) {
	const debits = new Map(
		rows
			.filter((r) => r.type === "dispute")
			.map((r) => [r.provider_object_id, r.occurred_at]),
	);
	const key = (r: Movement) =>
		[
			debits.get(r.provider_object_id) ?? r.occurred_at,
			r.provider_object_id,
			r.type,
		].join(" ");
	rows.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
	const net = BigInt(parent.row.amount_minor),
		gross = BigInt(parent.total);
	let sum = 0n,
		prior = 0n;
	for (const row of rows) {
		need(
			row.currency === parent.row.currency &&
				(gross > 0n || row.amount_minor === 0),
			"The payment's currency or tax basis cannot explain this adjustment.",
		);
		const sign = row.type.endsWith("_reversed") ? -1n : 1n;
		const raw = BigInt(row.amount_minor);
		need(
			!parent.older || gross === 0n || (raw * net) % gross === 0n,
			"An older payment needs earlier adjustments for exact tax rounding. Supply a statement.",
		);
		sum += sign * raw;
		const scaled =
			gross === 0n ? 0n : (sum * net - (sum < 0n ? gross - 1n : 0n)) / gross;
		row.amount_minor = Number(sign * (scaled - prior));
		row.payment_object_id = parent.row.provider_object_id;
		prior = scaled;
	}
}

const TYPES = [
	"checkout.session.completed",
	"checkout.session.async_payment_succeeded",
	"invoice.paid",
	"invoice_payment.paid",
	"charge.dispute.funds_withdrawn",
	"charge.dispute.funds_reinstated",
];
export async function providerStatement(
	options: StripeApiOptions,
	site: Site,
	connection: Connection,
	period: Period,
	now: number,
): Promise<Statement> {
	const mode = options.livemode ? "live" : "test";
	const state = connection.modes[mode];
	const start = Date.parse(period.since),
		end = Date.parse(period.until);
	// Read the available history for parent and rounding context. The
	// requested window applies to movements, not to session creation.
	const floor = Math.ceil((now - 30 * DAY) / 1000);
	need(
		start >= floor * 1000 && end <= now && start < end,
		"Stripe Events cover only the last 30 days. Supply a normalized statement for this period.",
	);
	need(
		state.secret_held &&
			state.endpoint_id &&
			connection.site_id === site.id &&
			connection.webhook_url,
		"The site has no verifiable endpoint for this mode.",
	);
	need(
		state.connected_at && Date.parse(state.connected_at) <= start,
		"This period starts before the recorded connection. Supply a statement.",
	);
	const { get, list } = reader(options);
	const endpoint = await get(
		`webhook_endpoints/${encodeURIComponent(state.endpoint_id)}`,
	);
	need(
		endpoint.id === state.endpoint_id &&
			endpoint.livemode === options.livemode &&
			record(endpoint.metadata)[SITE_METADATA_KEY] === site.id &&
			endpoint.url === connection.webhook_url,
		"The Stripe account or endpoint does not match this site and mode.",
	);
	const params = new URLSearchParams({
		"created[gte]": String(floor),
		"created[lt]": String(Math.ceil(now / 1000)),
	});
	for (const type of TYPES) params.append("types[]", type);
	const events = await list("events", params);
	const payments = new Map<string, Payment>();
	const links = new Map<string, Set<string>>();
	const adjustments: Movement[] = [];
	const addPayment = (item: Payment | null) => {
		if (!item) return;
		const id = item.row.provider_object_id;
		const previous = payments.get(id);
		need(
			!previous || JSON.stringify(previous) === JSON.stringify(item),
			"Two provider records disagree about one payment.",
		);
		payments.set(id, item);
	};
	const link = (item: Raw) => {
		need(item.object === "invoice_payment" && item.status === "paid");
		const p = record(item.payment);
		if (p.type === "charge" || p.type === "payment_record") return;
		need(p.type === "payment_intent");
		const intent = ref(p.payment_intent);
		const ids = links.get(intent) ?? new Set<string>();
		ids.add(ref(item.invoice));
		links.set(intent, ids);
	};
	for (const event of events) {
		need(
			event.object === "event" &&
				typeof event.type === "string" &&
				TYPES.includes(event.type) &&
				typeof event.api_version === "string" &&
				/^\d{4}-\d{2}-\d{2}\.[a-z]+$/.test(event.api_version) &&
				event.api_version.split(".")[1] === options.version.split(".")[1],
			"A Stripe event uses an incompatible snapshot or API version.",
		);
		const raw = record(record(event.data).object);
		need(raw.livemode === options.livemode);
		const date = time(event.created);
		need(
			integer(event.created) >= floor && Date.parse(date) < now,
			"Stripe returned an event outside the requested history.",
		);
		if (event.type === "invoice_payment.paid") link(raw);
		else if (event.type.startsWith("charge.dispute.")) {
			need(raw.object === "dispute" && typeof raw.status === "string");
			if (raw.status.startsWith("warning_")) continue;
			const back = event.type.endsWith("funds_reinstated");
			adjustments.push({
				type: back ? "dispute_reversed" : "dispute",
				provider_object_id: ref(raw.id),
				payment_object_id: ref(raw.payment_intent),
				occurred_at: date,
				...amount(back ? credit(raw) : raw.amount, raw.currency),
			});
		} else {
			need(
				raw.object ===
					(event.type === "invoice.paid" ? "invoice" : "checkout.session"),
			);
			addPayment(payment(site, raw, date));
		}
	}
	// The current refund object can include a late failure after the period.
	const refunds = await list(
		"refunds",
		new URLSearchParams({
			"created[gte]": String(floor),
			"created[lt]": String(Math.ceil(now / 1000)),
		}),
	);
	for (const raw of refunds) {
		need(
			raw.object === "refund" &&
				integer(raw.created) >= floor &&
				integer(raw.created) * 1000 < now,
		);
		if (raw.status === "pending") continue;
		need(
			raw.status === "succeeded" ||
				raw.status === "failed" ||
				raw.status === "canceled",
			"A refund is unresolved. Retry after its final status or provide a statement.",
		);
		const row: Movement = {
			type: "refund",
			provider_object_id: ref(raw.id),
			payment_object_id: ref(raw.payment_intent),
			occurred_at: time(raw.created),
			...amount(raw.amount, raw.currency),
		};
		adjustments.push(row);
		if (raw.status !== "succeeded")
			adjustments.push({ ...row, type: "refund_reversed" });
	}
	const inPeriod = (r: Movement) =>
		Date.parse(r.occurred_at) >= start && Date.parse(r.occurred_at) < end;
	const relevant = new Set(
		adjustments.filter(inPeriod).map((r) => r.payment_object_id),
	);
	// Resolve older parents directly, never by asking Folkstats which site owns them.
	for (const intent of relevant) {
		need(intent);
		if (payments.has(intent)) continue;
		const sessions = await list(
			"checkout/sessions",
			new URLSearchParams({ payment_intent: intent }),
		);
		for (const session of sessions) {
			// Creation can precede asynchronous settlement. Only a paid
			// snapshot establishes both the time and the original site tag.
			need(
				session.object === "checkout.session" &&
					ref(session.payment_intent) === intent &&
					(session.mode === "subscription" || session.mode === "setup"),
				"A checkout lacks its paid event. Supply a normalized statement.",
			);
		}
		for (const allocation of await list(
			"invoice_payments",
			new URLSearchParams({
				status: "paid",
				"payment[type]": "payment_intent",
				"payment[payment_intent]": intent,
			}),
		))
			link(allocation);
		const invoices = links.get(intent);
		need(
			invoices && invoices.size === 1,
			"An adjustment has no unique provider payment. Check invoice payment links.",
		);
		for (const id of invoices)
			if (!payments.has(id)) {
				const invoice = await get("invoices/" + encodeURIComponent(id));
				need(invoice.id === id && invoice.livemode === options.livemode);
				const parent = payment(site, invoice, time(invoice.created), true);
				need(
					parent && Date.parse(parent.row.occurred_at) < floor * 1000,
					"A recent parent invoice lacks a matching paid event.",
				);
				addPayment(parent);
			}
	}
	const group = new Map<Payment, Map<string, Movement>>();
	for (const row of adjustments) {
		const id = row.payment_object_id;
		need(id);
		const ids = links.get(id);
		const parent =
			payments.get(id) ??
			(ids?.size === 1 ? payments.get([...ids][0] ?? "") : undefined);
		if (!parent) {
			need(
				!inPeriod(row),
				"No provider payment establishes this adjustment's site.",
			);
			continue;
		}
		if (!parent.ours) continue;
		const items = group.get(parent) ?? new Map<string, Movement>();
		const key = movementKey(row);
		need(!items.has(key), "A provider movement id is ambiguous.");
		items.set(key, row);
		group.set(parent, items);
	}
	const movements = [...payments.values()]
		.filter((p) => p.ours && !p.older)
		.map((p) => p.row)
		.filter(inPeriod);
	for (const [parent, items] of group) {
		const rows = [...items.values()];
		if (!rows.some(inPeriod)) continue;
		adjust(parent, rows);
		movements.push(...rows.filter(inPeriod));
	}
	const result = statementSchema.safeParse({
		...period,
		mode,
		site_id: site.id,
		complete: true,
		source: "stripe_api",
		movements,
	});
	need(
		result.success,
		"The Stripe statement contains unsupported facts or exceeds the comparison limit.",
	);
	return result.data;
}
