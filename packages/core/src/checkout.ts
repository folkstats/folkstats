import { SESSION_ID_PATTERN, VISITOR_ID_PATTERN } from "./revenue.js";

/**
 * The checkout ref (#54). The visitor id and the session id of a page in one
 * value, `mm1_<visitor id>_<session id>`, 73 characters. A page gets it from
 * the tracker's `ids()` and hands it on in one of two ways.
 *
 * - As Stripe's `client_reference_id` on a Payment Link, a URL parameter.
 *   Checked 2026-12-10 at https://docs.stripe.com/payment-links/url-parameters,
 *   it may hold letters, digits, dashes and underscores, up to 200
 *   characters, and an invalid value is silently dropped. A visitor id is 32
 *   lower case hex characters and a session id a lower case UUID, so the ref
 *   holds only those characters, and an id in any other form is refused here
 *   rather than encoded into a value Stripe would drop.
 * - In the `mm-ids` header of a request to the site's own backend, which the
 *   Node SDK's `checkoutIds` reads and turns into checkout metadata.
 *
 * The prefix names the form, so the adapter of #36 can tell a ref from an
 * account id a site keeps in the same field, and a later form can be added
 * beside this one. `decodeCheckoutRef` reads only this form, exactly.
 *
 * The ids in a ref are a claim. #18 counts them only when they name a stored
 * session of the site under that visitor id whose visitor id is not shared.
 */

/** The form of the ref, its first part. */
export const CHECKOUT_REF_PREFIX = "mm1";

/** The longest `client_reference_id` Stripe takes (checked 2026-12-10). */
export const MAX_CLIENT_REFERENCE_ID_LENGTH = 200;

/**
 * The metadata keys of a Checkout Session, its subscription or its payment
 * intent that hold the ids, which the adapter of #36 reads. Each is under
 * Stripe's limit of 40 characters a key (https://docs.stripe.com/metadata,
 * checked 2026-12-10).
 */
export const CHECKOUT_METADATA_KEYS = {
	visitor: "mm_visitor_id",
	session: "mm_session_id",
} as const;

/**
 * The checkout metadata key that names the site a checkout is for (#36),
 * holding the site's public key. A site that shares a Stripe account with
 * another site puts it in the Checkout Session's `metadata` and, for a
 * subscription, in `subscription_data.metadata`. It is a claim made by the
 * site's own backend at checkout, so it only chooses among sites. A row is
 * only ever written for the site whose webhook address and signing secret
 * verified the event, and an event that names another site is ignored and
 * counted (`docs/stripe-notes.md`, "The site tag").
 */
export const CHECKOUT_SITE_METADATA_KEY = "mm_site";

/** The request header that carries a ref from a page to its own backend. */
export const CHECKOUT_IDS_HEADER = "mm-ids";

/** The visitor id and the session id, as `POST /v1/revenue` takes them. */
export interface CheckoutIds {
	visitor_id: string;
	session_id: string;
}

const REF_PATTERN =
	/^mm1_([0-9a-f]{32})_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** The ref for two ids in the form the server makes them, or null. Never throws. */
export function encodeCheckoutRef(ids: CheckoutIds): string | null {
	if (typeof ids !== "object" || ids === null) return null;
	const { visitor_id, session_id } = ids;
	if (
		typeof visitor_id !== "string" ||
		typeof session_id !== "string" ||
		!VISITOR_ID_PATTERN.test(visitor_id) ||
		!SESSION_ID_PATTERN.test(session_id)
	) {
		return null;
	}
	return `${CHECKOUT_REF_PREFIX}_${visitor_id}_${session_id}`;
}

/** The two ids of a ref, or null for anything that is not exactly one. Never throws. */
export function decodeCheckoutRef(value: string): CheckoutIds | null {
	if (typeof value !== "string") return null;
	const match = REF_PATTERN.exec(value);
	if (match === null) return null;
	return { visitor_id: match[1] as string, session_id: match[2] as string };
}
