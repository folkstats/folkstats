/**
 * Where a request to the claim, the sign-in or the sign-out came from (#47).
 * A browser sets `Sec-Fetch-Site` and `Origin` itself, and a page cannot
 * change either, so they tell a form on this origin from a form on another
 * site. That stops a page elsewhere from signing a visitor in to an account
 * of its choosing (login CSRF). A client that is not a browser sends neither
 * and posts JSON, which a page elsewhere cannot send without a preflight
 * that this server never answers.
 */

/** True when the browser says the request was made by a page on another origin. */
export function fromOtherSite(headers: Headers): boolean {
	const site = headers.get("sec-fetch-site");
	return site !== null && site !== "same-origin";
}

/** True only when the request shows it came from a page on this origin. */
export function provesSameOrigin(headers: Headers): boolean {
	const site = headers.get("sec-fetch-site");
	if (site !== null) return site === "same-origin";
	const origin = headers.get("origin");
	const host = headers.get("host");
	if (origin === null || host === null || origin === "null") return false;
	try {
		return new URL(origin).host === host.toLowerCase();
	} catch {
		return false;
	}
}

export function isFormPost(contentType: string | undefined): boolean {
	if (contentType === undefined) return false;
	const lower = contentType.toLowerCase();
	return (
		lower.startsWith("application/x-www-form-urlencoded") ||
		lower.startsWith("multipart/form-data")
	);
}
