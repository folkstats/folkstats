/**
 * The Stripe API version the adapter is written against (#29). See "API
 * versions" in `docs/stripe-notes.md`, checked 2026-12-10.
 *
 * A webhook event is rendered in the version its endpoint was created with.
 * Monthly releases within a major release have no breaking changes, so an
 * event of any version of the pinned major release is read. An event of
 * another major release, older or newer, or with no version, is refused and
 * counted, and Stripe keeps it pending. A move to the next major release is
 * a change here, to the handlers and to the notes, in one pull request.
 */

export const STRIPE_API_VERSION = "2026-11-18.endive";

/** The major release of the pinned version, the part after the date. */
export const STRIPE_MAJOR_RELEASE = STRIPE_API_VERSION.slice(
	STRIPE_API_VERSION.indexOf(".") + 1,
);

const VERSION = /^(\d{4})-(\d{2})-(\d{2})\.([a-z]+)$/;

/** True for a version of the pinned major release, such as `2027-01-27.endive`. */
export function isSupportedApiVersion(version: unknown): boolean {
	if (typeof version !== "string") return false;
	const match = VERSION.exec(version);
	return match !== null && match[4] === STRIPE_MAJOR_RELEASE;
}
