import { Failure } from "../client.js";

/**
 * The CLI's way to Stripe's API for webhook endpoints (#42). What it relies
 * on is in "Webhook endpoints" in `docs/stripe-notes.md`, read on
 * 2026-12-11, and the fake in `apps/server/src/testing/fake-stripe.ts`
 * implements the same.
 *
 * - The key goes in `Authorization: Bearer` and nowhere else. The pinned
 *   API version goes in `Stripe-Version`. A body is a form, as v1 reads it.
 * - Every request has a time limit, and a redirect is not followed, so the
 *   key is never sent on to another address.
 * - The signing secret is read from the answer of a create only, and only
 *   handed back to the caller. It is never in an error.
 * - An error from Stripe is reported by its status, type, code and
 *   message. All three text fields have keys and secrets taken out.
 *
 * The address is `https://api.stripe.com`. A test passes the address of the
 * fake on a loopback port through `RunDeps`, which no environment variable
 * or flag can reach.
 */

export const STRIPE_API_BASE = "https://api.stripe.com";

/** The metadata key that names the site an endpoint was made for. 40 characters at most (the metadata page). */
export const SITE_METADATA_KEY = "molted_metrics_site";

export interface WebhookEndpoint {
	id: string;
	apiVersion: string | null;
	enabledEvents: string[];
	livemode: boolean;
	metadata: Record<string, string>;
	status: string;
	url: string;
}

/** A refusal or an answer from Stripe that the command cannot use. Exit 1. */
export class StripeFailure extends Failure {
	override name = "StripeFailure";
	constructor(
		message: string,
		readonly status: number | null = null,
		readonly code: string | null = null,
	) {
		super(message);
	}
}

/**
 * Anything in Stripe's own text shaped like a key or a secret, taken out,
 * and the key the process holds and the last eight and four characters of
 * it wherever they stand (review of #42), as a redacted key shows them.
 */
export function scrubStripeText(text: string, key?: string): string {
	// Remove whole secrets before looking for a key fragment that could
	// also occur inside a secret. Signing secrets may contain hyphens.
	let out = text
		.replace(/whsec_[A-Za-z0-9*_-]*/g, "[a secret]")
		.replace(/(?:sk|rk|pk)_(?:test|live)_[A-Za-z0-9*_]*/g, "[a key]");
	if (key !== undefined && key.length >= 8) {
		for (const part of [key, key.slice(-8), key.slice(-4)]) {
			out = out.split(part).join("[part of the key]");
		}
	}
	return out.slice(0, 300);
}

const ENDPOINT_ID = /^we_[A-Za-z0-9]{1,252}$/;

function endpointOf(value: unknown): WebhookEndpoint {
	const unreadable = new StripeFailure(
		"Stripe's answer about a webhook endpoint could not be read.",
	);
	if (typeof value !== "object" || value === null) throw unreadable;
	const v = value as Record<string, unknown>;
	if (
		typeof v.id !== "string" ||
		!ENDPOINT_ID.test(v.id) ||
		typeof v.livemode !== "boolean" ||
		typeof v.url !== "string" ||
		typeof v.status !== "string" ||
		!(v.api_version === null || typeof v.api_version === "string") ||
		!Array.isArray(v.enabled_events) ||
		!v.enabled_events.every((e) => typeof e === "string")
	) {
		throw unreadable;
	}
	const metadata: Record<string, string> = {};
	if (typeof v.metadata === "object" && v.metadata !== null) {
		for (const [key, entry] of Object.entries(v.metadata)) {
			if (typeof entry === "string") {
				Object.defineProperty(metadata, key, {
					value: entry,
					enumerable: true,
					writable: true,
					configurable: true,
				});
			}
		}
	}
	return {
		id: v.id,
		apiVersion: v.api_version === null ? null : scrubStripeText(v.api_version),
		enabledEvents: v.enabled_events as string[],
		livemode: v.livemode,
		metadata,
		status: scrubStripeText(v.status),
		url: v.url,
	};
}

export interface StripeApi {
	/** Every webhook endpoint of the key's account and mode. */
	list(
		onPage?: (page: readonly WebhookEndpoint[]) => void,
	): Promise<WebhookEndpoint[]>;
	/** One endpoint, or null when the key's account has none with this id. */
	retrieve(id: string): Promise<WebhookEndpoint | null>;
	/** A new endpoint, with the signing secret Stripe shows this once. */
	create(input: {
		url: string;
		enabledEvents: readonly string[];
		apiVersion: string;
		description: string;
		metadata: Record<string, string>;
	}): Promise<{ endpoint: WebhookEndpoint; secret: string }>;
	/** Changes the URL and the event types, and keeps the secret. */
	update(
		id: string,
		input: {
			url: string;
			enabledEvents: readonly string[];
			metadata: Record<string, string>;
		},
	): Promise<WebhookEndpoint>;
	remove(id: string): Promise<void>;
}

export interface StripeApiOptions {
	key: string;
	livemode: boolean;
	/** The pinned API version, from the server's answer. */
	version: string;
	base?: string | undefined;
	fetch?: ((request: Request) => Promise<Response>) | undefined;
	timeoutMs: number;
}

/** The most pages a list reads. An account holds 16 endpoints at most, which fit on one. */
const MAX_PAGES = 5;

export function stripeApi(options: StripeApiOptions): StripeApi {
	const base = (options.base ?? STRIPE_API_BASE).replace(/\/+$/, "");
	const send = options.fetch ?? ((request: Request) => fetch(request));
	const call = async (
		method: "GET" | "POST" | "DELETE",
		path: string,
		form: URLSearchParams | null,
	): Promise<{ status: number; body: unknown }> => {
		const signal = AbortSignal.timeout(options.timeoutMs);
		let response: Response;
		try {
			response = await send(
				new Request(`${base}${path}`, {
					method,
					headers: {
						authorization: `Bearer ${options.key}`,
						"stripe-version": options.version,
						...(form === null
							? {}
							: { "content-type": "application/x-www-form-urlencoded" }),
					},
					...(form === null ? {} : { body: form.toString() }),
					redirect: "manual",
					signal,
				}),
			);
		} catch {
			throw new StripeFailure(
				signal.aborted
					? `Stripe's API did not answer within ${Math.ceil(options.timeoutMs / 1000)} seconds.`
					: "Could not reach Stripe's API. The connection was refused or the name did not resolve.",
			);
		}
		let body: unknown = null;
		try {
			body = await response.json();
		} catch {
			body = null;
		}
		return { status: response.status, body };
	};
	const refuse = (status: number, body: unknown, what: string): never => {
		const error =
			typeof body === "object" && body !== null
				? ((body as { error?: unknown }).error as
						| Record<string, unknown>
						| undefined)
				: undefined;
		const diagnostic = (value: unknown) =>
			typeof value === "string" ? scrubStripeText(value, options.key) : null;
		const type = diagnostic(error?.type);
		const code = diagnostic(error?.code);
		const said = diagnostic(error?.message) ?? "";
		const hint =
			status === 401
				? " Stripe refused the key. Check that it was copied whole and was not rolled or expired."
				: status === 403
					? " The key lacks a permission. It needs webhook_write."
					: "";
		throw new StripeFailure(
			`Stripe refused to ${what}, with status ${status}${type === null ? "" : `, ${type}`}${code === null ? "" : `, ${code}`}.${said === "" ? "" : ` Stripe's message was "${said}".`}${hint}`,
			status,
			code,
		);
	};
	const checked = (endpoint: WebhookEndpoint): WebhookEndpoint => {
		if (endpoint.livemode !== options.livemode) {
			throw new StripeFailure(
				`Stripe answered with an endpoint of ${endpoint.livemode ? "live" : "test"} mode, so the key is not a ${options.livemode ? "live" : "test"} mode key.`,
			);
		}
		return endpoint;
	};
	const events = (form: URLSearchParams, list: readonly string[]) => {
		for (const type of list) form.append("enabled_events[]", type);
	};
	return {
		async list(onPage) {
			const all: WebhookEndpoint[] = [];
			let after: string | null = null;
			for (let page = 0; page < MAX_PAGES; page += 1) {
				const query = new URLSearchParams({ limit: "100" });
				if (after !== null) query.set("starting_after", after);
				const { status, body } = await call(
					"GET",
					`/v1/webhook_endpoints?${query}`,
					null,
				);
				if (status !== 200) refuse(status, body, "list the webhook endpoints");
				const data = (body as { data?: unknown })?.data;
				const more = (body as { has_more?: unknown })?.has_more;
				if (!Array.isArray(data) || typeof more !== "boolean") {
					throw new StripeFailure(
						"Stripe's list of webhook endpoints could not be read.",
					);
				}
				const read = data.map((entry) => checked(endpointOf(entry)));
				// A later page may fail. Doctor keeps conflicts proved by earlier pages.
				onPage?.(read);
				all.push(...read);
				const last = read.at(-1);
				if (!more) return all;
				if (last === undefined || last.id === after)
					throw new StripeFailure("Stripe's endpoint list did not advance.");
				after = last.id;
			}
			throw new StripeFailure(
				"Stripe's list of webhook endpoints is longer than the command reads.",
			);
		},
		async retrieve(id) {
			const { status, body } = await call(
				"GET",
				`/v1/webhook_endpoints/${encodeURIComponent(id)}`,
				null,
			);
			if (status === 404) return null;
			if (status !== 200) refuse(status, body, "read the webhook endpoint");
			return checked(endpointOf(body));
		},
		async create(input) {
			const form = new URLSearchParams();
			form.set("url", input.url);
			events(form, input.enabledEvents);
			form.set("api_version", input.apiVersion);
			form.set("description", input.description);
			for (const [key, value] of Object.entries(input.metadata)) {
				form.set(`metadata[${key}]`, value);
			}
			const { status, body } = await call(
				"POST",
				"/v1/webhook_endpoints",
				form,
			);
			if (status !== 200) refuse(status, body, "create the webhook endpoint");
			const endpoint = checked(endpointOf(body));
			const secret = (body as { secret?: unknown }).secret;
			if (typeof secret !== "string" || secret.length < 16) {
				throw new StripeFailure(
					`Stripe created the endpoint ${endpoint.id} without a signing secret in its answer. Delete it in Stripe's dashboard and run the command again.`,
				);
			}
			return { endpoint, secret };
		},
		async update(id, input) {
			const form = new URLSearchParams();
			form.set("url", input.url);
			events(form, input.enabledEvents);
			for (const [key, value] of Object.entries(input.metadata)) {
				form.set(`metadata[${key}]`, value);
			}
			const { status, body } = await call(
				"POST",
				`/v1/webhook_endpoints/${encodeURIComponent(id)}`,
				form,
			);
			if (status !== 200) refuse(status, body, "update the webhook endpoint");
			return checked(endpointOf(body));
		},
		async remove(id) {
			const { status, body } = await call(
				"DELETE",
				`/v1/webhook_endpoints/${encodeURIComponent(id)}`,
				null,
			);
			if (status !== 200) refuse(status, body, "delete the webhook endpoint");
		},
	};
}
