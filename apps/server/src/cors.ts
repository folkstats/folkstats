import { normalizeHostname } from "./sites/validate.js";
import type { SiteStore } from "./store/site-store.js";

/**
 * CORS for `/api/event`.
 *
 * A browser sends a `text/plain` beacon with no preflight and never waits for
 * a CORS answer, so CORS is not a filter on what is stored. Every event with
 * a good site key is stored whatever its origin says (the host name check on
 * events is #66's). The answer only lets a page on a site's own host names
 * read that the request went through, and it lets the preflight of a
 * `fetch` with `content-type` pass.
 *
 * The header is never the text the client sent. It is built from the parsed
 * scheme, the host name stored on the site and the parsed port. An origin
 * that does not parse, or whose host is on no site's list, or is on the list
 * of an archived site, gets no CORS header at all. Credentials are never
 * allowed.
 */

/** How long a browser may keep the answer to a preflight, in seconds. */
export const PREFLIGHT_MAX_AGE_SECONDS = 600;

/** A scheme, then a host with an optional port. No path, user name or list. */
const ORIGIN_SHAPE = /^https?:\/\/[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?\/?$/i;

export interface ParsedOrigin {
	scheme: "http" | "https";
	/** Lower case, ASCII form, one trailing dot dropped. */
	hostname: string;
	/** Digits only, or an empty string when the port is the default. */
	port: string;
}

/**
 * A scheme, a host name and an optional port, or null. A path, a query, a
 * fragment, a user name, an address, a wildcard or a list is not an origin.
 */
export function parseOrigin(header: string | undefined): ParsedOrigin | null {
	// The shape first, so that nothing `new URL` would repair gets through.
	if (header === undefined || !ORIGIN_SHAPE.test(header)) return null;
	let url: URL;
	try {
		url = new URL(header);
	} catch {
		return null;
	}
	const hostname = normalizeHostname(url.hostname);
	if (hostname === null || !/^[0-9]{0,5}$/.test(url.port)) return null;
	return {
		scheme: url.protocol === "https:" ? "https" : "http",
		hostname,
		port: url.port,
	};
}

/**
 * The CORS headers for a request that sent this `Origin`, or none. One site
 * lookup when the origin parses, and none when it does not. A failing lookup
 * throws, and the caller decides what to do.
 */
export async function corsHeadersFor(
	origin: string | undefined,
	sites: SiteStore,
): Promise<Record<string, string>> {
	const parsed = parseOrigin(origin);
	if (parsed === null) return {};
	const site = await sites.findByHostname(parsed.hostname);
	if (site === null || site.archivedAt !== null) return {};
	// The stored host name, never the text the client sent. It is the same
	// name in its stored form, found by an exact match.
	const stored = site.hostnames.find((name) => name === parsed.hostname);
	if (stored === undefined) return {};
	const port = parsed.port === "" ? "" : `:${parsed.port}`;
	return {
		"access-control-allow-origin": `${parsed.scheme}://${stored}${port}`,
		vary: "Origin",
	};
}

/** What a preflight adds to an allowed origin's headers. */
export const PREFLIGHT_HEADERS: Record<string, string> = {
	"access-control-allow-methods": "POST",
	"access-control-allow-headers": "content-type",
	"access-control-max-age": String(PREFLIGHT_MAX_AGE_SECONDS),
};
