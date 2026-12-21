/**
 * The dashboard paths the server passes on without the owner's session (#47).
 * Every other dashboard path answers a 303 to the sign-in page unless the
 * request carries a live session.
 *
 * The test is made on the path as the client sent it, before anything
 * decodes it. A path that holds a dot segment, a percent sign, an empty
 * segment or any character outside a short list is never open, so a path
 * that the dashboard might read as another page cannot pass as a file.
 */
export const SIGN_IN_PAGE = "/sign-in";

/** Exact paths. A query is allowed after them. */
const OPEN_PAGES = new Set([SIGN_IN_PAGE, "/up.txt", "/favicon.ico"]);

/** The files Next.js builds, which hold no data. */
const STATIC_PREFIX = "/_next/static/";
const SEGMENT = /^[A-Za-z0-9_~-][A-Za-z0-9._~-]*$/;

export function isOpenDashboardPath(target: string): boolean {
	if (target.includes("#")) return false;
	const end = target.indexOf("?");
	const pathname = end === -1 ? target : target.slice(0, end);
	if (OPEN_PAGES.has(pathname)) return true;
	if (!pathname.startsWith(STATIC_PREFIX)) return false;
	const segments = pathname.slice(STATIC_PREFIX.length).split("/");
	return segments.every(
		(segment) => SEGMENT.test(segment) && segment !== "." && segment !== "..",
	);
}
