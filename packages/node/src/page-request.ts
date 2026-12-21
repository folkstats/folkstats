import {
	clientOf,
	type IdentifyOptions,
	type IncomingRequest,
} from "./identify.js";

/**
 * Page requests a site's server reports (#89), the script-free path. The
 * helper reads an incoming request of the site's own server, the page it
 * asked for, its referrer, the browser's address and user agent and its
 * Global Privacy Control signal, and sends them to `POST /v1/page-requests`.
 * The server makes the visitor id the script's events would get from the same
 * address and user agent, and drops both.
 */

export interface PageRequestOptions {
	/** As for `identify`: a header your own proxies set to the browser's address. */
	addressHeader?: IdentifyOptions["addressHeader"];
	/** As for `identify`: how many proxies you run, each adding to `addressHeader`. */
	proxies?: IdentifyOptions["proxies"];
	/**
	 * True when the visitor has given consent, by your own record of it. A site
	 * whose `require_consent` is true drops a page request without it.
	 */
	consent?: boolean;
	/**
	 * The marker of the site's own traffic on this page's tracker tag
	 * (`data-marker`), when the page carries one (#114). Pass it so a traffic
	 * rule on the marker matches this report as it matches the script's page
	 * view, and the page is counted under the rule once. Without it, a marked
	 * page reported first is stored as a visit.
	 */
	marker?: string;
	/**
	 * The full address of the page, with the scheme and the host, when the
	 * request does not hold it as your visitors see it, such as behind a
	 * proxy that ends TLS. Without it the address of a Fetch `Request` is
	 * used, or for Node's own request the `Host` header and the path, with
	 * `https` when the socket is encrypted.
	 */
	url?: string;
}

/** What the server answered for a page request. */
export const PAGE_REQUEST_OUTCOMES = [
	"stored",
	"duplicate",
	"bot",
	// A traffic rule of the site matched (#114): counted under the rule, not stored.
	"internal",
	"dropped",
] as const;
export type PageRequestOutcome = (typeof PAGE_REQUEST_OUTCOMES)[number];

/** Why a page request got no answer from the server. */
export type PageRequestFailure =
	/** The client's options are not usable. Nothing was sent. */
	| "invalid_options"
	/** Not a page view: a method other than GET, or a prefetch. Nothing was sent. */
	| "skipped"
	/** The request held no address to send. Nothing was sent. */
	| "no_address"
	/** The request held no page address that can be read. Nothing was sent. */
	| "no_url"
	/** The request ran past `timeoutMs`. */
	| "timeout"
	/** No answer: the connection was refused or reset, or the answer was not HTTP. */
	| "network"
	/** The server answered 5xx, 408 or 429. Not retried. */
	| "server_error"
	/** The server refused the request, such as with 400, 401, 403 or 404, or a redirect. */
	| "refused"
	/** A 2xx answer without an outcome the SDK knows. */
	| "bad_answer";

export interface PageRequestResult {
	outcome: PageRequestOutcome | PageRequestFailure;
	/** The server's drop reason, for `dropped` and `duplicate`. A fixed word. */
	reason?: string;
	/** The status of the answer, for `server_error` and `refused`. */
	status?: number;
}

/** One header of either kind of request, or undefined. */
function header(request: IncomingRequest, name: string): string | undefined {
	const headers = (request as { headers?: unknown }).headers;
	if (headers === null || typeof headers !== "object") return undefined;
	if (typeof (headers as Headers).get === "function") {
		return (headers as Headers).get(name) ?? undefined;
	}
	const value = (headers as Record<string, unknown>)[name.toLowerCase()];
	if (Array.isArray(value)) return value.join(", ");
	return typeof value === "string" ? value : undefined;
}

/**
 * True for a request that is not a page view: a method other than GET, or a
 * prefetch, which a browser makes before a person asks for the page and may
 * never show. A HEAD request is mostly an uptime monitor or a link checker,
 * which reads no page.
 */
function notAPageView(request: IncomingRequest): boolean {
	const method = String(
		(request as { method?: unknown }).method ?? "GET",
	).toUpperCase();
	if (method !== "GET") return true;
	const purpose = `${header(request, "purpose") ?? ""} ${header(request, "sec-purpose") ?? ""}`;
	if (/\bprefetch\b/i.test(purpose)) return true;
	return header(request, "next-router-prefetch") !== undefined;
}

/** The full address of the page the request asked for, or null. */
function pageOf(
	request: IncomingRequest,
	given: string | undefined,
): string | null {
	const candidate =
		given ??
		(() => {
			const own = (request as { url?: unknown }).url;
			if (typeof own !== "string") return null;
			// A Fetch `Request` holds the whole address.
			if (/^https?:\/\//i.test(own)) return own;
			const host = header(request, "host");
			if (host === undefined || host === "" || !own.startsWith("/")) {
				return null;
			}
			const socket = (request as { socket?: { encrypted?: unknown } }).socket;
			const scheme = socket?.encrypted === true ? "https" : "http";
			return `${scheme}://${host}${own}`;
		})();
	if (candidate === null) return null;
	try {
		const parsed = new URL(candidate);
		return parsed.protocol === "http:" || parsed.protocol === "https:"
			? candidate
			: null;
	} catch {
		return null;
	}
}

/**
 * The body of a page request for the site, or why there is none. Never
 * throws.
 */
export function pageRequestBody(
	request: IncomingRequest,
	site: string,
	options: PageRequestOptions | undefined,
): Record<string, unknown> | "skipped" | "no_address" | "no_url" {
	try {
		if (request === null || typeof request !== "object") return "no_address";
		if (notAPageView(request)) return "skipped";
		const from = clientOf(request, {
			...(options?.addressHeader === undefined
				? {}
				: { addressHeader: options.addressHeader }),
			...(options?.proxies === undefined ? {} : { proxies: options.proxies }),
		});
		if (from === null) return "no_address";
		const url = pageOf(request, options?.url);
		if (url === null) return "no_url";
		const referrer = header(request, "referer");
		return {
			site,
			url,
			...(referrer === undefined || referrer === "" ? {} : { referrer }),
			address: from.address,
			user_agent: from.userAgent,
			...(options?.consent === true ? { consent: true } : {}),
			...(typeof options?.marker === "string" && options.marker !== ""
				? { marker: options.marker }
				: {}),
			...(header(request, "sec-gpc") === "1" ? { gpc: true } : {}),
		};
	} catch {
		return "no_address";
	}
}

/** What a 2xx answer of the route says, or `bad_answer`. */
export function pageRequestAnswerOf(answer: unknown): PageRequestResult {
	const { outcome, reason } = (answer ?? {}) as {
		outcome?: unknown;
		reason?: unknown;
	};
	if (!(PAGE_REQUEST_OUTCOMES as readonly unknown[]).includes(outcome)) {
		return { outcome: "bad_answer" };
	}
	const result: PageRequestResult = { outcome: outcome as PageRequestOutcome };
	// A drop reason is a fixed word of the server's. Anything else is not read.
	if (typeof reason === "string" && /^[a-z][a-z_]{0,47}$/.test(reason)) {
		result.reason = reason;
	}
	return result;
}
