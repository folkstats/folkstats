import type { IncomingRequest } from "./identify.js";

/**
 * The checkout helpers of the SDK (#54, #266). A page gets its ids from the
 * tracker's `ids()` and sends the `ref` in the `mm-ids` header of its request
 * to the site's backend. `checkoutIds` reads that request and gives the ids
 * as the metadata keys the Stripe adapter reads (#36). `checkoutMetadata`
 * gives the same ids with the site tag `mm_site`, for a Checkout Session's
 * `metadata`, `subscription_data.metadata` or `payment_intent_data.metadata`.
 * `idsForRevenue` turns that metadata back into the fields of
 * `client.revenue`, for a site that posts its own money.
 *
 * The SDK has no runtime dependency, so the keys and the codec here are a
 * copy of the ones in `packages/core` (`checkout.ts`), and `checkout.test.ts`
 * holds the copy against it and fails if another file of the SDK names a
 * key. The ids are a claim. The server counts them only when they name a
 * stored session of the site under that visitor id whose visitor id is not
 * shared (#18). Nothing here throws, prints or logs.
 */

/** The request header a page puts its checkout ref in. */
export const CHECKOUT_IDS_HEADER = "mm-ids";

/** The keys of the ids, `CHECKOUT_METADATA_KEYS` in the core. */
const VISITOR_KEY = "mm_visitor_id";
const SESSION_KEY = "mm_session_id";
/** The key of the site tag, `CHECKOUT_SITE_METADATA_KEY` in the core. */
const SITE_KEY = "mm_site";

/** The ids as Stripe metadata, under the keys the adapter reads. */
export interface CheckoutMetadata {
	[VISITOR_KEY]: string;
	[SESSION_KEY]: string;
}

/**
 * The metadata `checkoutMetadata` gives. `mm_visitor_id` and
 * `mm_session_id` both or neither, and `mm_site` when a site key was given.
 * A map of strings, so it fits Stripe's metadata parameter as it is, with
 * the backend's own keys added.
 */
export type TaggedCheckoutMetadata = Record<string, string>;

/** The options of `checkoutMetadata`. */
export interface CheckoutMetadataOptions {
	/**
	 * The site's public key, the one the script tag names. Give it when one
	 * Stripe account serves more than one site. Leave it out, or empty, when
	 * the account serves this site only.
	 */
	site?: string;
}

const REF =
	/^mm1_([0-9a-f]{32})_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const VISITOR = /^[0-9a-f]{32}$/;
const SESSION =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * A site key in the form the server makes it, `mm_` and 32 lower case hex
 * characters (`generateSiteKey` in the server, which a test holds this
 * against). An API key or another secret never has this form.
 */
const SITE = /^mm_[0-9a-f]{32}$/;

/** The `mm-ids` header of a request, or the value itself, or undefined. */
function refOf(source: unknown): unknown {
	if (typeof source === "string") return source;
	if (source === null || typeof source !== "object") return undefined;
	const headers =
		typeof (source as Headers).get === "function"
			? source
			: (source as { headers?: unknown }).headers;
	if (headers === null || typeof headers !== "object") return undefined;
	if (typeof (headers as Headers).get === "function") {
		return (headers as Headers).get(CHECKOUT_IDS_HEADER);
	}
	// Node's headers, with lower case names. A repeated header is an array,
	// and two values are not one ref.
	return (headers as Record<string, unknown>)[CHECKOUT_IDS_HEADER];
}

/**
 * The ids of the page that sent this request, as checkout metadata, or null
 * when it carries none in the form the tracker makes. It takes a Fetch
 * `Request`, Node's `IncomingMessage`, a `Headers`, or the ref itself, such
 * as from a form field. Never throws.
 */
export function checkoutIds(
	source: IncomingRequest | Headers | string,
): CheckoutMetadata | null {
	try {
		const ref = refOf(source);
		if (typeof ref !== "string") return null;
		const match = REF.exec(ref);
		if (match === null) return null;
		return {
			[VISITOR_KEY]: match[1] as string,
			[SESSION_KEY]: match[2] as string,
		};
	} catch {
		return null;
	}
}

/**
 * The checkout metadata for this request (#266). The ids of `checkoutIds`
 * when the request carries them, and `mm_site` with `options.site` when that
 * is a site key in the form the server makes it, exactly as given. A missing
 * or empty site key, or any other value, adds no tag, because an empty or
 * wrong tag makes the money another site's, and Stripe's metadata is read by
 * anyone with access to the Stripe dashboard. Always a new object, `{}` when
 * there is neither, so the backend can add its own keys, such as the
 * account id. Never throws.
 */
export function checkoutMetadata(
	source: IncomingRequest | Headers | string,
	options?: CheckoutMetadataOptions,
): TaggedCheckoutMetadata {
	const out: TaggedCheckoutMetadata = { ...checkoutIds(source) };
	try {
		const site = options?.site;
		if (typeof site === "string" && SITE.test(site)) out[SITE_KEY] = site;
	} catch {
		// Options that cannot be read give no tag.
	}
	return out;
}

/**
 * The `visitorId` and `sessionId` of `client.revenue` from a checkout's
 * metadata, or an empty object when it does not hold both in the server's
 * form, so the event carries both or neither. Spread it into the event.
 * Never throws.
 */
export function idsForRevenue(
	metadata: Readonly<Record<string, unknown>> | null | undefined,
): { visitorId: string; sessionId: string } | Record<string, never> {
	try {
		if (metadata === null || typeof metadata !== "object") return {};
		const visitor = metadata[VISITOR_KEY];
		const session = metadata[SESSION_KEY];
		if (
			typeof visitor !== "string" ||
			typeof session !== "string" ||
			!VISITOR.test(visitor) ||
			!SESSION.test(session)
		) {
			return {};
		}
		return { visitorId: visitor, sessionId: session };
	} catch {
		return {};
	}
}
