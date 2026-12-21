/**
 * The one function that decides what survives from an address (#32). It is
 * pure: no I/O and no dependency. The server uses it for every page address
 * and referrer, and the npm module (#86) will use it too. The browser script
 * cannot import it, so the script holds a small copy of the same rules and
 * `apps/server/src/script-parity.test.ts` checks that the two give equal
 * answers for a table of addresses.
 *
 * Every rule is written in "The event" in `docs/architecture.md`. In short:
 *
 * - Only `http` and `https` addresses are read. Anything else gives null.
 * - The fragment, the port, a user name and a password are never kept.
 * - The query is dropped except an allowlist of names. A click id becomes a
 *   yes or no and its value is never returned. `googsrc` is a marker: it is
 *   kept only when its value is exactly `ai-uk`, so the one value that can be
 *   stored is that constant.
 * - A path parameter (a `;` up to the next `/`) is dropped.
 * - The path and the pattern of an excluded path are compared in one normal
 *   form, so an escape, a dot segment, a repeated slash or a path parameter
 *   cannot dodge a pattern.
 *
 * Everything in an address is written by a stranger. A value is returned as
 * text, never as markup, and never becomes a key.
 */

/** The names every site keeps. */
export const ALLOWED_PARAMS = [
	"utm_source",
	"utm_medium",
	"utm_campaign",
	"utm_term",
	"utm_content",
	"ref",
	"source",
] as const;

/** Reduced to a yes or no. A site can never ask for their values. */
export const CLICK_ID_PARAMS = [
	"gclid",
	"fbclid",
	"msclkid",
	"ttclid",
] as const;

/**
 * The marker Google adds to a link from its AI features for users in the
 * United Kingdom (read on 2026-12-07 at
 * https://developers.google.com/search/docs/monitor-debug/identify-google-search-traffic).
 * It is kept only with exactly this value, whatever a site lists, so nothing
 * a visitor chose is ever stored under it.
 */
export const GOOGLE_AI_MARKER = { name: "googsrc", value: "ai-uk" } as const;

/**
 * The longest value of a parameter that is kept, in UTF-16 code units. A
 * campaign, a medium or a referring site is a short label, so 100 holds every
 * real one with room to spare. It also bounds what a page may make the
 * collector store, and keeps the script's cleaned address well under the
 * 2000 characters the event schema allows.
 */
export const MAX_PARAM_VALUE_LENGTH = 100;
/**
 * The longest path that is stored. It is the same cap as a session's entry
 * and exit page (migration 0005), which are taken from this path. 512 holds
 * any page address that people use and leaves room in the 2000 characters the
 * schema allows for the host and the parameters. Whether a path is excluded is decided on the whole
 * path, before it is cut.
 */
export const MAX_PATH_LENGTH = 512;

/** What a site may add. Names are lower case, short and plain. */
export const MAX_ALLOWED_PARAMS = 20;
export const MAX_PARAM_NAME_LENGTH = 32;
export const MAX_EXCLUDED_PATHS = 50;
export const MAX_EXCLUDED_PATH_LENGTH = 200;

const PARAM_NAME = /^[a-z][a-z0-9_]*$/;
const CLICK_IDS: ReadonlySet<string> = new Set(CLICK_ID_PARAMS);

/** True for a name a site may add. A click id never is. */
export function isAllowedParamName(name: string): boolean {
	return (
		name.length <= MAX_PARAM_NAME_LENGTH &&
		PARAM_NAME.test(name) &&
		!CLICK_IDS.has(name)
	);
}

/**
 * True for a pattern a site may list. It starts with `/` and is either an
 * exact path or ends in `/*`. It holds only characters that are valid in a
 * path, every `%` is followed by two hex digits, and it has no `;`, no empty
 * or dot segment and no `*` other than the final one.
 */
export function isExcludedPathPattern(pattern: string): boolean {
	if (pattern.length > MAX_EXCLUDED_PATH_LENGTH) return false;
	const base = pattern.endsWith("/*") ? pattern.slice(0, -2) : pattern;
	if (!pattern.startsWith("/")) return false;
	if (
		!/^[A-Za-z0-9\-._~!$&'()+,=:@/]*(%[0-9A-Fa-f]{2}[A-Za-z0-9\-._~!$&'()+,=:@/]*)*$/.test(
			base,
		)
	) {
		return false;
	}
	const segments = normalizePercent(base).split("/").slice(1);
	// A trailing empty segment is the trailing slash. Any other is `//`.
	return segments.every(
		(segment, index) =>
			(segment !== "" || index === segments.length - 1) &&
			segment !== "." &&
			segment !== "..",
	);
}

export interface CleanSettings {
	/** The site's extra parameter names. Anything that is not a plain name is ignored. */
	allowedParams?: readonly string[];
	/** The site's excluded path patterns. */
	excludedPaths?: readonly string[];
}

export interface CleanedAddress {
	/** Lower case, a trailing dot dropped, no port. An IP address stays as written by the parser. */
	hostname: string;
	/** Begins with `/`, no path parameter, no query, no fragment, at most `MAX_PATH_LENGTH`. */
	path: string;
	/** Allowed names, in lower case, with their cleaned values. */
	params: Record<string, string>;
	/** True when a click id was in the query. Its value is never kept. */
	hasClickId: boolean;
	/** True when the path matches one of the site's excluded patterns. */
	excluded: boolean;
}

/** Escapes of characters that are never special are decoded, and the rest get upper case hex. */
function normalizePercent(path: string): string {
	return path.replace(/%([0-9a-f]{2})/gi, (_all, hex: string) => {
		const char = String.fromCharCode(Number.parseInt(hex, 16));
		return /[\w.~-]/.test(char) ? char : `%${hex.toUpperCase()}`;
	});
}

/**
 * The form a path and a pattern are compared in. Every escape is decoded, one
 * by one and as a byte, so a bad escape elsewhere in the path cannot stop the
 * others from being decoded. A repeated slash is one slash and a trailing
 * slash is dropped. An encoded slash is a slash, and `%61dmin` is `admin`.
 * Case is kept. This form is only compared, never stored.
 */
function fold(path: string): string {
	const folded = path
		.replace(/%([0-9a-f]{2})/gi, (_all, hex: string) =>
			String.fromCharCode(Number.parseInt(hex, 16)),
		)
		.replace(/\/+/g, "/");
	return folded.length > 1 && folded.endsWith("/")
		? folded.slice(0, -1)
		: folded;
}

function isExcluded(path: string, patterns: readonly string[]): boolean {
	const here = fold(path);
	return patterns.some((pattern) => {
		if (!pattern.startsWith("/")) return false;
		if (pattern.endsWith("/*")) {
			const base = fold(pattern.slice(0, -2));
			return here === base || here.startsWith(`${base}/`);
		}
		return here === fold(pattern);
	});
}

/** The value of a parameter, or null when it is dropped. */
function cleanValue(value: string): string | null {
	const trimmed = value.trim();
	if (trimmed === "" || /\p{Cc}/u.test(trimmed)) return null;
	return trimmed
		.slice(0, MAX_PARAM_VALUE_LENGTH)
		.replace(/[\uD800-\uDBFF]$/, "");
}

/**
 * What survives from `address` for a site with these settings, or null when
 * it is not an absolute `http` or `https` address. Never throws.
 */
export function cleanUrl(
	address: string,
	settings: CleanSettings = {},
): CleanedAddress | null {
	try {
		const url = new URL(address);
		if (url.protocol !== "http:" && url.protocol !== "https:") return null;
		const hostname = url.hostname.replace(/\.+$/, "");
		if (hostname === "") return null;

		// A path parameter can hide a dot segment, so the path is parsed again.
		const parsed = new URL(`http://h${url.pathname.replace(/;[^/]*/g, "")}`)
			.pathname;
		const whole = normalizePercent(parsed);
		const excluded = isExcluded(parsed, settings.excludedPaths ?? []);
		const path =
			whole.length > MAX_PATH_LENGTH
				? whole.slice(0, MAX_PATH_LENGTH).replace(/%[0-9A-F]?$/, "")
				: whole;

		const allowed = new Set<string>(ALLOWED_PARAMS);
		for (const name of settings.allowedParams ?? []) {
			if (isAllowedParamName(name)) allowed.add(name);
		}
		const params: Record<string, string> = {};
		const seen = new Set<string>();
		let hasClickId = false;
		for (const [rawName, rawValue] of url.searchParams) {
			const name = rawName.toLowerCase();
			if (CLICK_IDS.has(name)) {
				hasClickId = true;
			} else if (name === GOOGLE_AI_MARKER.name) {
				// The value is compared as it came, with nothing trimmed, and the
				// first occurrence counts. Only the constant is ever returned.
				if (!seen.has(name)) {
					seen.add(name);
					if (rawValue === GOOGLE_AI_MARKER.value) {
						params[name] = GOOGLE_AI_MARKER.value;
					}
				}
			} else if (allowed.has(name) && !seen.has(name)) {
				// The first one counts, even when it ends up empty.
				seen.add(name);
				const value = cleanValue(rawValue);
				if (value !== null) params[name] = value;
			}
		}
		return { hostname, path, params, hasClickId, excluded };
	} catch {
		return null;
	}
}
