import { createHash, createHmac, randomBytes } from "node:crypto";
import { STRIPE_API_VERSION } from "../stripe/version.js";

/**
 * The fake Stripe (#29). Every Stripe test sends its events through this,
 * and none touches the network. It implements what `docs/stripe-notes.md`
 * says Stripe does, and nothing more convenient. Change the two together.
 *
 * - Signing secrets are made at runtime. No key-shaped text is written in
 *   the source, because the secret scan covers every commit.
 * - Events are snapshot events in the pinned API version unless a test sets
 *   another, written as JSON with two spaces of indentation.
 * - The `Stripe-Signature` header has `t`, one `v1` for each active secret
 *   (HMAC-SHA256 over `t`, `.` and the body, keyed with the whole secret),
 *   a `v0` of random hex for a test-mode event, and the unsigned debug
 *   entries when asked for.
 * - `deliver` refuses any URL whose host is not a loopback name.
 *
 * The signature here is computed by its own code, apart from the server's
 * check in `stripe/signature.ts`, so a mistake in one is not hidden by the
 * same mistake in the other.
 */

/** Built from parts, so the prefix of a real secret never sits beside random text in the source. */
const SECRET_PREFIX = ["whsec", ""].join("_");

/** A new signing secret, the prefix and 32 random bytes in base64url. */
export function newSigningSecret(): string {
	return `${SECRET_PREFIX}${randomBytes(32).toString("base64url")}`;
}

export interface FakeEventInput {
	type: string;
	/** What goes in `data.object`. */
	object: Record<string, unknown>;
	/** False, a test-mode event, unless set. */
	livemode?: boolean;
	/** A new `evt_` id unless set. A replay sends the same event twice. */
	id?: string;
	/** Seconds since the epoch. 2026-12-10T12:00:00Z unless set. */
	created?: number;
	/** The pinned version unless set. Null sends an event with no version. */
	apiVersion?: string | null;
}

export interface FakeEvent {
	id: string;
	object: "event";
	api_version: string | null;
	created: number;
	data: { object: Record<string, unknown> };
	livemode: boolean;
	pending_webhooks: number;
	request: { id: null; idempotency_key: null };
	type: string;
}

/** A snapshot event, shaped as the Event object of the notes. */
export function fakeEvent(input: FakeEventInput): FakeEvent {
	return {
		id: input.id ?? `evt_${randomBytes(12).toString("hex")}`,
		object: "event",
		api_version:
			input.apiVersion === undefined ? STRIPE_API_VERSION : input.apiVersion,
		created: input.created ?? Date.parse("2026-12-10T12:00:00Z") / 1000,
		data: { object: input.object },
		livemode: input.livemode ?? false,
		pending_webhooks: 1,
		request: { id: null, idempotency_key: null },
		type: input.type,
	};
}

/** The body as Stripe sends it, by the notes' assumption indented with two spaces. */
export function serializeEvent(event: unknown): string {
	return JSON.stringify(event, null, 2);
}

export interface SignOptions {
	/** When Stripe signed the delivery. */
	at: Date;
	/** Adds a `v0` of random hex, as Stripe does for a sandbox event. */
	sandbox?: boolean;
	/** Adds the unsigned debug entries `secret`, `destination` and `payload`. */
	debug?: boolean;
}

/** The HMAC-SHA256 of `t`, `.` and the body, in hex, keyed with the whole secret. */
export function fakeSignature(
	secret: string,
	timestamp: string,
	body: string | Uint8Array,
): string {
	const hmac = createHmac("sha256", Buffer.from(secret, "utf8"));
	hmac.update(Buffer.from(`${timestamp}.`, "utf8"));
	hmac.update(typeof body === "string" ? Buffer.from(body, "utf8") : body);
	return hmac.digest("hex");
}

/** The `Stripe-Signature` header for a body, one `v1` for each active secret. */
export function signatureHeader(
	body: string | Uint8Array,
	secrets: readonly string[],
	options: SignOptions,
): string {
	const t = String(Math.floor(options.at.getTime() / 1000));
	const entries = [`t=${t}`];
	for (const secret of secrets) {
		entries.push(`v1=${fakeSignature(secret, t, body)}`);
	}
	if (options.sandbox === true) {
		entries.push(`v0=${randomBytes(32).toString("hex")}`);
	}
	if (options.debug === true) {
		const newest = secrets.at(-1) ?? "";
		const digest = createHash("sha256")
			.update(typeof body === "string" ? Buffer.from(body, "utf8") : body)
			.digest("hex");
		entries.push(
			`secret=${SECRET_PREFIX}${"*".repeat(28)}${newest.slice(-4)}`,
			`destination=we_${randomBytes(8).toString("hex")}`,
			`payload=${digest.slice(-8)}`,
		);
	}
	return entries.join(",");
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The URL, when its host is a loopback name. Anything else throws. */
export function loopbackUrl(url: string): URL {
	const parsed = new URL(url);
	if (!LOOPBACK.has(parsed.hostname)) {
		throw new Error("The fake Stripe sends only to a loopback address.");
	}
	return parsed;
}

/**
 * Sends a body as Stripe does: `POST`, JSON, and the signature header. It
 * refuses a URL off loopback before anything is sent.
 */
export async function deliver(
	url: string,
	body: string | Uint8Array,
	header: string | null,
): Promise<Response> {
	const target = loopbackUrl(url);
	return await fetch(target, {
		method: "POST",
		headers: {
			"content-type": "application/json; charset=utf-8",
			...(header === null ? {} : { "stripe-signature": header }),
		},
		body: typeof body === "string" ? body : Buffer.from(body),
		redirect: "manual",
	});
}

/**
 * A Checkout Session as a snapshot event carries it (#36), with the fields
 * `docs/stripe-notes.md` lists under "Checkout Sessions", read at
 * https://docs.stripe.com/api/checkout/sessions/object on 2026-12-10. A
 * paid session in `payment` mode unless a test sets otherwise. Its free
 * text (an email and a name) is there so a test can prove none of it is
 * stored. `line_items` is not included, as in a real event.
 */
export function fakeCheckoutSession(
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	const id = randomBytes(12).toString("hex");
	return {
		id: `cs_test_${id}`,
		object: "checkout.session",
		amount_subtotal: 2000,
		amount_total: 2400,
		client_reference_id: null,
		created: Date.parse("2026-12-10T11:58:00Z") / 1000,
		currency: "eur",
		customer: `cus_${id.slice(0, 14)}`,
		customer_details: {
			email: "jenny.rosen@example.com",
			name: "Jenny Rosen",
			tax_exempt: "none",
		},
		invoice: null,
		livemode: false,
		metadata: {},
		mode: "payment",
		payment_intent: `pi_${id}`,
		payment_link: null,
		payment_status: "paid",
		status: "complete",
		subscription: null,
		total_details: { amount_discount: 0, amount_shipping: 0, amount_tax: 400 },
		...overrides,
	};
}

/**
 * A paid invoice of a subscription as `invoice.paid` carries it (#264), with
 * the fields "Invoices" in `docs/stripe-notes.md` lists, read at
 * https://docs.stripe.com/api/invoices/object on 2026-12-10. A first invoice
 * (`subscription_create`) of 2400 with 400 of tax in `eur` unless a test
 * sets otherwise, with one line of a price and its product. Its customer's
 * email and name are there so a test can prove none of it is stored.
 */
export function fakeInvoice(
	input: {
		subscription: string;
		customer: string;
		billingReason?: string;
		paidAt?: string;
		metadata?: Record<string, unknown>;
		price?: string;
		product?: string;
	},
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	const id = randomBytes(12).toString("hex");
	return {
		id: `in_${id}`,
		object: "invoice",
		amount_due: 2400,
		amount_paid: 2400,
		amount_remaining: 0,
		billing_reason: input.billingReason ?? "subscription_create",
		collection_method: "charge_automatically",
		created: Date.parse("2026-12-10T11:58:00Z") / 1000,
		currency: "eur",
		customer: input.customer,
		customer_email: "jenny.rosen@example.com",
		customer_name: "Jenny Rosen",
		lines: {
			object: "list",
			data: [
				{
					id: `il_${id}`,
					object: "line_item",
					amount: 2000,
					currency: "eur",
					description: "1 × Plan (at €20.00 / month)",
					metadata: {},
					parent: {
						type: "subscription_item_details",
						subscription_item_details: {
							subscription: input.subscription,
							subscription_item: `si_${id.slice(0, 14)}`,
							proration: false,
						},
					},
					pricing: {
						type: "price_details",
						price_details: {
							price: input.price ?? "price_plan",
							product: input.product ?? "prod_plan",
						},
					},
					quantity: 1,
				},
			],
			has_more: false,
			total_count: 1,
			url: `/v1/invoices/in_${id}/lines`,
		},
		livemode: false,
		metadata: {},
		parent: {
			type: "subscription_details",
			subscription_details: {
				metadata: input.metadata ?? {},
				subscription: input.subscription,
			},
		},
		status: "paid",
		status_transitions: {
			finalized_at: Date.parse("2026-12-10T11:58:00Z") / 1000,
			paid_at: Date.parse(input.paidAt ?? "2026-12-10T11:59:00Z") / 1000,
		},
		subtotal: 2000,
		total: 2400,
		total_excluding_tax: 2000,
		total_taxes: [{ amount: 400 }],
		...overrides,
	};
}

/**
 * A refund as `refund.created`, `refund.updated` and `refund.failed` carry it (#265, #338), with the
 * fields "Refunds" in `docs/stripe-notes.md` lists, read at
 * https://docs.stripe.com/api/refunds/object on 2026-12-11. A refund of 2400
 * in `eur` that has succeeded, of the payment intent a test names, unless the
 * test sets otherwise. Its free text (a description and a note in its
 * metadata) is there so a test can prove none of it is stored. Its
 * `created` is two minutes after the fake checkout's payment.
 */
export function fakeRefund(
	input: { paymentIntent: string | null; amount?: number; created?: string },
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	const id = randomBytes(12).toString("hex");
	return {
		id: `re_${id}`,
		object: "refund",
		amount: input.amount ?? 2400,
		balance_transaction: `txn_${id}`,
		charge: `ch_${id}`,
		created: Date.parse(input.created ?? "2026-12-10T12:00:00Z") / 1000,
		currency: "eur",
		description: "Refund for Jenny Rosen",
		destination_details: { type: "card", card: { type: "refund" } },
		failure_reason: null,
		metadata: { note: "Jenny asked twice" },
		payment_intent: input.paymentIntent,
		pending_reason: null,
		presentment_details: null,
		reason: "requested_by_customer",
		receipt_number: null,
		status: "succeeded",
		...overrides,
	};
}

/**
 * The fake of Stripe's API for webhook endpoints (#42), on a loopback port.
 * `folkstats stripe connect` and the `stripe` check of `doctor` call it
 * in the tests instead of `api.stripe.com`. It implements "Webhook
 * endpoints" and "Restricted keys" in `docs/stripe-notes.md`, and nothing
 * more convenient.
 *
 * - A key is a restricted key of one account and one mode, made at run time
 *   with `key()`, and it holds permissions. A request with an unknown key is
 *   401. A request whose key lacks the permission is 403. `GET` needs
 *   `webhook_read` or `webhook_write`, and `POST` and `DELETE` need
 *   `webhook_write` (the permissions reference).
 * - A key sees only its own account's endpoints of its own mode.
 * - `POST /v1/webhook_endpoints` takes a form body with `url`,
 *   `enabled_events[]`, `api_version`, `description` and `metadata[...]`,
 *   and is the only answer that carries `secret`. It refuses a URL that is
 *   not publicly reachable and, in live mode, one that is not HTTPS, and a
 *   seventeenth endpoint of an account in one mode (an assumption in the notes).
 * - `GET /v1/webhook_endpoints` lists them newest first, `limit` at most
 *   100, with `starting_after` and `has_more`.
 * - `GET`, `POST` (update) and `DELETE` on `/v1/webhook_endpoints/{id}`.
 *   An update changes `url`, `enabled_events`, `description`, `metadata`
 *   and `disabled`, never `api_version`, and keeps the secret.
 * - An error is `{ "error": { "type", "code"?, "message" } }`.
 */

/** Built from parts, so a key's prefix never sits beside random text in the source. */
const keyPrefix = (livemode: boolean) =>
	["rk", livemode ? "live" : "test", ""].join("_");

export type FakeStripePermission = "webhook_read" | "webhook_write";

export interface FakeWebhookEndpoint {
	id: string;
	object: "webhook_endpoint";
	api_version: string | null;
	application: null;
	created: number;
	description: string | null;
	enabled_events: string[];
	livemode: boolean;
	metadata: Record<string, string>;
	secret: string;
	status: "enabled" | "disabled";
	url: string;
}

interface FakeKey {
	account: string;
	livemode: boolean;
	permissions: readonly FakeStripePermission[];
}

interface StoredEndpoint extends FakeWebhookEndpoint {
	account: string;
}

export interface FakeStripeRequest {
	method: string;
	path: string;
	/** The `Stripe-Version` header, or null. */
	version: string | null;
	/** The names of the form fields sent, never their values. */
	fields: string[];
	status: number;
}

export interface FakeStripeApi {
	url: string;
	/** A new restricted key of an account and mode. Every permission of the webhook unless given. */
	key(input: {
		account: string;
		livemode: boolean;
		permissions?: readonly FakeStripePermission[];
	}): string;
	/** The endpoints of an account and mode, with their secrets, as Stripe holds them. */
	endpoints(account: string, livemode: boolean): FakeWebhookEndpoint[];
	/** Sets an endpoint's status, as Stripe does when deliveries keep failing. */
	setStatus(id: string, status: "enabled" | "disabled"): void;
	/**
	 * Sets an endpoint's API version, which Stripe never changes. It stands in
	 * for an endpoint made before the server's pinned major release moved on.
	 */
	setApiVersion(id: string, version: string): void;
	/**
	 * The signing secret the next create answers, once. It stands in for a
	 * secret of a shape this tool does not expect (review of #42).
	 */
	nextSecret(secret: string): void;
	/** Every request, method, path, version header and field names. */
	requests: FakeStripeRequest[];
	close(): Promise<void>;
}

/** The most event destinations an account holds, "up to 16" in the notes. */
export const FAKE_STRIPE_MAX_ENDPOINTS = 16;

const PRIVATE_V4 = [
	/^127\./,
	/^10\./,
	/^192\.168\./,
	/^172\.(1[6-9]|2\d|3[01])\./,
	/^169\.254\./,
	/^0\./,
];

/** Whether Stripe's rule "publicly accessible" lets a host through, as the fake reads it. */
function publicHost(hostname: string): boolean {
	const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
	if (host === "localhost" || host.endsWith(".localhost")) return false;
	if (!host.includes(".") && !host.includes(":")) return false;
	if (PRIVATE_V4.some((range) => range.test(host))) return false;
	if (host === "::1" || host.startsWith("fe80:") || /^f[cd]/.test(host)) {
		return false;
	}
	return true;
}

/** A form body as Stripe reads it, `a[]` for a list and `a[k]` for a map. */
function readForm(text: string): {
	values: Map<string, string>;
	lists: Map<string, string[]>;
	maps: Map<string, Record<string, string>>;
	fields: string[];
} {
	const values = new Map<string, string>();
	const lists = new Map<string, string[]>();
	const maps = new Map<string, Record<string, string>>();
	const fields: string[] = [];
	for (const [name, value] of new URLSearchParams(text)) {
		const list = /^([a-z_]+)\[\]$/.exec(name);
		const map = /^([a-z_]+)\[([^\]]+)\]$/.exec(name);
		if (list !== null) {
			const key = list[1] as string;
			lists.set(key, [...(lists.get(key) ?? []), value]);
			fields.push(`${key}[]`);
		} else if (map !== null) {
			const key = map[1] as string;
			const entry = maps.get(key) ?? {};
			Object.defineProperty(entry, map[2] as string, {
				value,
				enumerable: true,
				writable: true,
				configurable: true,
			});
			maps.set(key, entry);
			fields.push(`${key}[]`);
		} else {
			values.set(name, value);
			fields.push(name);
		}
	}
	return { values, lists, maps, fields: [...new Set(fields)] };
}

const stripeError = (
	status: number,
	type: string,
	message: string,
	code?: string,
) => ({
	status,
	body: { error: { type, ...(code === undefined ? {} : { code }), message } },
});

export async function startFakeStripeApi(): Promise<FakeStripeApi> {
	const { createServer } = await import("node:http");
	const keys = new Map<string, FakeKey>();
	const stored: StoredEndpoint[] = [];
	const requests: FakeStripeRequest[] = [];
	let clock = Date.parse("2026-12-11T10:00:00Z") / 1000;
	let next: string | null = null;

	const visible = (key: FakeKey) =>
		stored
			.filter((e) => e.account === key.account && e.livemode === key.livemode)
			.sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1));
	const shown = (e: StoredEndpoint, withSecret: boolean) => {
		const { account: _account, secret, ...rest } = e;
		return withSecret ? { ...rest, secret } : rest;
	};

	const handle = (
		method: string,
		path: string,
		auth: string | undefined,
		text: string,
	): { status: number; body: unknown; fields: string[] } => {
		const form = readForm(method === "GET" ? "" : text);
		const answer = (out: { status: number; body: unknown }) => ({
			...out,
			fields: form.fields,
		});
		const given = /^Bearer (\S+)$/.exec(auth ?? "")?.[1];
		const key = given === undefined ? undefined : keys.get(given);
		if (given === undefined || key === undefined) {
			const redacted =
				given === undefined
					? "You did not provide an API key."
					: `Invalid API Key provided: ${given.slice(0, 8)}****${given.slice(-4)}`;
			return answer(stripeError(401, "invalid_request_error", redacted));
		}
		const needed: FakeStripePermission =
			method === "GET" ? "webhook_read" : "webhook_write";
		const allowed =
			key.permissions.includes(needed) ||
			key.permissions.includes("webhook_write");
		if (!allowed) {
			return answer(
				stripeError(
					403,
					"invalid_request_error",
					`The provided key does not have the required permissions for this endpoint. Having the '${needed}' permission would allow this request to continue.`,
				),
			);
		}
		const mine = visible(key);
		if (path === "/v1/webhook_endpoints" && method === "GET") {
			const query = new URL(`http://x${text}`).searchParams;
			const limit = Math.min(
				Math.max(Number(query.get("limit") ?? 10), 1),
				100,
			);
			const after = query.get("starting_after");
			const start =
				after === null ? 0 : mine.findIndex((e) => e.id === after) + 1;
			const page = mine.slice(start, start + limit);
			return answer({
				status: 200,
				body: {
					object: "list",
					url: "/v1/webhook_endpoints",
					has_more: start + limit < mine.length,
					data: page.map((e) => shown(e, false)),
				},
			});
		}
		if (path === "/v1/webhook_endpoints" && method === "POST") {
			const url = form.values.get("url");
			const events = form.lists.get("enabled_events") ?? [];
			if (url === undefined || events.length === 0) {
				return answer(
					stripeError(
						400,
						"invalid_request_error",
						"Missing required param.",
						"parameter_missing",
					),
				);
			}
			let parsed: URL;
			try {
				parsed = new URL(url);
			} catch {
				return answer(
					stripeError(
						400,
						"invalid_request_error",
						"Invalid URL.",
						"url_invalid",
					),
				);
			}
			if (!publicHost(parsed.hostname)) {
				return answer(
					stripeError(
						400,
						"invalid_request_error",
						"Invalid URL: URL must be publicly accessible.",
						"url_invalid",
					),
				);
			}
			if (key.livemode && parsed.protocol !== "https:") {
				return answer(
					stripeError(
						400,
						"invalid_request_error",
						"Invalid URL: live mode endpoints must use HTTPS.",
						"url_invalid",
					),
				);
			}
			if (
				stored.filter(
					(e) => e.account === key.account && e.livemode === key.livemode,
				).length >= FAKE_STRIPE_MAX_ENDPOINTS
			) {
				return answer(
					stripeError(
						400,
						"invalid_request_error",
						`You have reached the maximum of ${FAKE_STRIPE_MAX_ENDPOINTS} ${key.livemode ? "live" : "test"} webhook endpoints.`,
					),
				);
			}
			clock += 1;
			const endpoint: StoredEndpoint = {
				account: key.account,
				id: `we_${randomBytes(12).toString("hex")}`,
				object: "webhook_endpoint",
				api_version: form.values.get("api_version") ?? null,
				application: null,
				created: clock,
				description: form.values.get("description") ?? null,
				enabled_events: events,
				livemode: key.livemode,
				metadata: { ...(form.maps.get("metadata") ?? {}) },
				secret: next ?? newSigningSecret(),
				status: "enabled",
				url,
			};
			next = null;
			stored.push(endpoint);
			return answer({ status: 200, body: shown(endpoint, true) });
		}
		const one = /^\/v1\/webhook_endpoints\/([^/]+)$/.exec(path);
		const found = one === null ? undefined : mine.find((e) => e.id === one[1]);
		if (one !== null && found === undefined) {
			return answer(
				stripeError(
					404,
					"invalid_request_error",
					"No such webhook endpoint.",
					"resource_missing",
				),
			);
		}
		if (found !== undefined && method === "GET") {
			return answer({ status: 200, body: shown(found, false) });
		}
		if (found !== undefined && method === "POST") {
			if (form.values.has("api_version")) {
				return answer(
					stripeError(
						400,
						"invalid_request_error",
						"Received unknown parameter: api_version",
						"parameter_unknown",
					),
				);
			}
			const url = form.values.get("url");
			if (url !== undefined) found.url = url;
			const events = form.lists.get("enabled_events");
			if (events !== undefined) found.enabled_events = events;
			const description = form.values.get("description");
			if (description !== undefined) found.description = description;
			const metadata = form.maps.get("metadata");
			if (metadata !== undefined) {
				// "Individual keys can be unset by posting an empty value to them."
				const merged: Record<string, string> = {
					...found.metadata,
					...metadata,
				};
				for (const [k, v] of Object.entries(merged)) {
					if (v === "") delete merged[k];
				}
				found.metadata = merged;
			}
			const disabled = form.values.get("disabled");
			if (disabled !== undefined) {
				found.status = disabled === "true" ? "disabled" : "enabled";
			}
			return answer({ status: 200, body: shown(found, false) });
		}
		if (found !== undefined && method === "DELETE") {
			stored.splice(stored.indexOf(found), 1);
			return answer({
				status: 200,
				body: { id: found.id, object: "webhook_endpoint", deleted: true },
			});
		}
		return answer(
			stripeError(404, "invalid_request_error", "Unrecognized request URL."),
		);
	};

	const server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const target = new URL(req.url ?? "/", "http://fake.stripe");
			const method = req.method ?? "GET";
			const out = handle(
				method,
				target.pathname,
				req.headers.authorization,
				method === "GET"
					? target.search
					: Buffer.concat(chunks).toString("utf8"),
			);
			const version = req.headers["stripe-version"];
			requests.push({
				method,
				path: target.pathname,
				version: typeof version === "string" ? version : null,
				fields: out.fields,
				status: out.status,
			});
			res.writeHead(out.status, { "content-type": "application/json" });
			res.end(JSON.stringify(out.body));
		});
	});
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve()),
	);
	const address = server.address();
	const port =
		typeof address === "object" && address !== null ? address.port : 0;
	return {
		url: `http://127.0.0.1:${port}`,
		key: ({ account, livemode, permissions }) => {
			const made = `${keyPrefix(livemode)}${randomBytes(24).toString("hex")}`;
			keys.set(made, {
				account,
				livemode,
				permissions: permissions ?? ["webhook_read", "webhook_write"],
			});
			return made;
		},
		endpoints: (account, livemode) =>
			stored
				.filter((e) => e.account === account && e.livemode === livemode)
				.map((e) => shown(e, true) as FakeWebhookEndpoint),
		setStatus: (id, status) => {
			const found = stored.find((e) => e.id === id);
			if (found !== undefined) found.status = status;
		},
		nextSecret: (secret) => {
			next = secret;
		},
		setApiVersion: (id, version) => {
			const found = stored.find((e) => e.id === id);
			if (found !== undefined) found.api_version = version;
		},
		requests,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

/**
 * An InvoicePayment as `invoice_payment.paid` carries it (#336), with the
 * fields "Invoice payments" in `docs/stripe-notes.md` lists, read at
 * https://docs.stripe.com/api/invoice-payment/object on 2026-12-11. A paid
 * payment of 2400 in `eur` by the payment intent a test names, toward the
 * invoice it names, the invoice's default payment, unless the test sets
 * otherwise. It has no free text.
 */
export function fakeInvoicePayment(
	input: {
		invoice: string;
		paymentIntent: string;
		amount?: number;
		paidAt?: string;
	},
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	const id = randomBytes(12).toString("hex");
	const paidAt = Date.parse(input.paidAt ?? "2026-12-10T11:59:00Z") / 1000;
	return {
		id: `inpay_${id}`,
		object: "invoice_payment",
		amount_paid: input.amount ?? 2400,
		amount_requested: input.amount ?? 2400,
		created: Date.parse("2026-12-10T11:58:00Z") / 1000,
		currency: "eur",
		invoice: input.invoice,
		is_default: true,
		livemode: false,
		payment: { type: "payment_intent", payment_intent: input.paymentIntent },
		status: "paid",
		status_transitions: { canceled_at: null, paid_at: paidAt },
		...overrides,
	};
}

/**
 * A dispute as `charge.dispute.funds_withdrawn` and
 * `charge.dispute.funds_reinstated` carry it (#337), with the fields
 * "Disputes" in `docs/stripe-notes.md` lists, read at
 * https://docs.stripe.com/api/disputes/object on 2026-12-11. A dispute of
 * 2400 in `eur` that needs a response, of the payment intent a test names,
 * unless the test sets otherwise. Its free text (evidence, a reason and a
 * note in its metadata) is there so a test can prove none of it is stored.
 * Its `created` is two minutes after the fake checkout's payment. Its
 * balance transactions are in another currency than the dispute, as they
 * are when the account's balance is, so a test can prove they are not read.
 */
export function fakeDispute(
	input: { paymentIntent: string | null; amount?: number; created?: string },
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	const id = randomBytes(12).toString("hex");
	return {
		id: `du_${id}`,
		object: "dispute",
		amount: input.amount ?? 2400,
		balance_transactions: [
			{
				id: `txn_${id}`,
				object: "balance_transaction",
				amount: -2611,
				currency: "usd",
				fee: 1500,
				net: -4111,
				reporting_category: "dispute",
				type: "adjustment",
			},
		],
		charge: `ch_${id}`,
		created: Date.parse(input.created ?? "2026-12-10T12:00:00Z") / 1000,
		currency: "eur",
		evidence: { uncategorized_text: "Jenny says she never got it" },
		evidence_details: { due_by: 1_766_000_000, submission_count: 0 },
		is_charge_refundable: false,
		livemode: false,
		metadata: { note: "Jenny called twice" },
		payment_intent: input.paymentIntent,
		reason: "product_not_received",
		status: "needs_response",
		...overrides,
	};
}
