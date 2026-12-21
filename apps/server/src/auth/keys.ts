import { randomBytes } from "node:crypto";
import { hashToken } from "./tokens.js";

/**
 * API keys (#55). A key is `mmk_<id>_<secret>`. The id is 12 random
 * characters from `a-z0-9`. It is public, stored and shown in the list, and
 * the server finds the key's row by it. The secret is 32 bytes from the
 * system's random source in base64url, 256 bits that are never stored. The
 * database holds the SHA-256 of the whole key.
 *
 * A fast hash is right here and a slow one is not. A slow password hash makes
 * each guess of a short, chosen secret expensive. A key is not chosen and has
 * 256 bits of entropy, so a guess costs nothing more with a slow hash than it
 * already does, while every request with a key would pay for it. NIST SP
 * 800-63B-4 (August 2025, section 3.1.2.2, read on 2026-12-08 at
 * pages.nist.gov/800-63-4/sp800-63b.html) asks for an approved hash for a
 * secret of at least 112 bits and a salted password hash only below that.
 */

export const API_KEY_PREFIX = "mmk_";
export const KEY_ID_LENGTH = 12;
const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const KEY = /^mmk_([a-z0-9]{12})_([A-Za-z0-9_-]{43})$/;
export const KEY_ID = /^[a-z0-9]{12}$/;

/** The four general scopes and a separate markers-only permission. `revenue` is apart from `ingest` on purpose, so a leaked ingest key cannot invent money. */
export const SCOPES = [
	"ingest",
	"revenue",
	"read",
	"manage",
	"markers",
] as const;
export type Scope = (typeof SCOPES)[number];

/** A public id with no bias: a byte at or over 252 is thrown away, so each character is as likely. */
export function newKeyId(): string {
	let id = "";
	while (id.length < KEY_ID_LENGTH) {
		for (const byte of randomBytes(KEY_ID_LENGTH * 2)) {
			if (byte >= 252) continue;
			id += ID_ALPHABET[byte % ID_ALPHABET.length];
			if (id.length === KEY_ID_LENGTH) break;
		}
	}
	return id;
}

export function newApiKey(): { id: string; secret: string; key: string } {
	const id = newKeyId();
	const secret = randomBytes(32).toString("base64url");
	return { id, secret, key: `${API_KEY_PREFIX}${id}_${secret}` };
}

/** The SHA-256 of the whole key. The same hash as the session token. */
export function hashApiKey(key: string): Buffer {
	return hashToken(key);
}

/** The id of a key of the right shape, or null. Nothing else is read from it. */
export function parseApiKey(text: string): { id: string; key: string } | null {
	const match = KEY.exec(text);
	if (match === null) return null;
	return { id: match[1] as string, key: text };
}

/**
 * True when an `Authorization` header names an API key, `Bearer` and a value
 * that starts with `mmk_`. Only such a header goes to the key gate, and it is
 * then decided by the key alone. Any other header, such as `Basic` from a
 * proxy in front of the server, is not read for access, and the cookie
 * decides.
 */
export function namesApiKey(header: string): boolean {
	return /^bearer[ \t]+mmk_/i.test(header);
}

/** The key in an `Authorization` header, `Bearer` and one space and the key. Null for anything else. */
export function bearerKeyOf(header: string): string | null {
	const match = /^bearer ([^\s]+)$/i.exec(header);
	return match === null ? null : (match[1] as string);
}

/** Each scope gives itself and nothing else. No scope implies another. */
export function scopeAllows(held: readonly Scope[], needed: Scope): boolean {
	return held.includes(needed);
}

/**
 * What a key may do on a route. `site` means the path's first id is a site,
 * and a key restricted to another site gets 404 there. `everySite` means the
 * route acts on the install and not on one site, so a key restricted to a
 * site may not use it.
 */
interface KeyRule {
	method: string;
	path: RegExp;
	scope: Scope;
	/**
	 * Scopes the key must hold besides `scope`, for a route that gives the
	 * power of two (#42). Each scope still gives only itself.
	 */
	also?: readonly Scope[];
	site?: boolean;
	everySite?: boolean;
}

const SITE = "([^/]+)";

/**
 * Every route a key may use, and the scope it needs. A route that is not
 * here refuses every key with 403, so a new route is closed to keys until it
 * is added. The session routes are never here. `/v1/sites/summary` comes
 * before the routes of one site, so the word is never read as a site id.
 */
export const KEY_RULES: readonly KeyRule[] = [
	{
		method: "GET",
		path: new RegExp(`^/v1/sites/${SITE}/email/preview-sale$`),
		scope: "read",
		site: true,
	},
	{
		method: "GET",
		path: new RegExp(`^/v1/sites/${SITE}/silence$`),
		scope: "read",
		site: true,
	},
	{
		method: "POST",
		path: /^\/v1\/email\/(?:setup|digest)$/,
		scope: "manage",
		also: ["read"],
		everySite: true,
	},
	{
		method: "GET",
		path: /^\/v1\/email\/status$/,
		scope: "read",
		everySite: true,
	},
	{
		method: "GET",
		path: new RegExp(`^/v1/sites/${SITE}/markers$`),
		scope: "read",
		site: true,
	},
	{
		method: "POST",
		path: new RegExp(`^/v1/sites/${SITE}/markers$`),
		scope: "manage",
		site: true,
	},
	{
		method: "POST",
		path: new RegExp(`^/v1/sites/${SITE}/markers/deliver$`),
		scope: "markers",
		site: true,
	},
	{
		method: "PUT",
		path: new RegExp(`^/v1/sites/${SITE}/markers/[^/]+$`),
		scope: "manage",
		site: true,
	},
	{
		method: "DELETE",
		path: new RegExp(`^/v1/sites/${SITE}/markers/[^/]+$`),
		scope: "manage",
		site: true,
	},
	{
		method: "POST",
		path: new RegExp(`^/v1/sites/${SITE}/privacy-review$`),
		scope: "manage",
		also: ["read"],
		site: true,
	},
	{
		method: "POST",
		path: new RegExp(`^/v1/sites/${SITE}/privacy-notice$`),
		scope: "read",
		site: true,
	},
	{
		method: "GET",
		path: new RegExp(`^/v1/sites/${SITE}/search-console(?:/sync)?$`),
		scope: "read",
		site: true,
	},
	{ method: "GET", path: /^\/v1\/sites$/, scope: "read" },
	{ method: "GET", path: /^\/v1\/sites\/summary$/, scope: "read" },
	{ method: "POST", path: /^\/v1\/sites$/, scope: "manage", everySite: true },
	{
		method: "GET",
		path: new RegExp(`^/v1/sites/${SITE}$`),
		scope: "read",
		site: true,
	},
	{
		method: "PATCH",
		path: new RegExp(`^/v1/sites/${SITE}$`),
		scope: "manage",
		site: true,
	},
	{
		method: "PUT",
		path: new RegExp(`^/v1/sites/${SITE}/pin$`),
		scope: "manage",
		site: true,
	},
	{
		method: "DELETE",
		path: new RegExp(`^/v1/sites/${SITE}/pin$`),
		scope: "manage",
		site: true,
	},
	// The method a form has, for the pin button of the Sites page (#147).
	{
		method: "POST",
		path: new RegExp(`^/v1/sites/${SITE}/pin$`),
		scope: "manage",
		site: true,
	},
	{
		method: "POST",
		path: new RegExp(
			`^/v1/sites/${SITE}/query/(?:search-console|totals|timeseries|breakdown|actors|buyer-paths|purchase-time|funnel|marker-comparison|journey|traffic)$`,
		),
		scope: "read",
		site: true,
	},
	{
		method: "GET",
		path: new RegExp(`^/v1/sites/${SITE}/query/live$`),
		scope: "read",
		site: true,
	},
	{
		method: "POST",
		path: new RegExp(`^/v1/sites/${SITE}/identify-secret$`),
		scope: "manage",
		site: true,
	},
	// The drop counters (#66). The install's drops name no site, so a key
	// restricted to one site may not read them.
	{
		method: "GET",
		path: new RegExp(`^/v1/sites/${SITE}/drops$`),
		scope: "read",
		site: true,
	},
	{ method: "GET", path: /^\/v1\/drops$/, scope: "read", everySite: true },
	// The counts of declared bots of one site (#57).
	{
		method: "GET",
		path: new RegExp(`^/v1/sites/${SITE}/bots$`),
		scope: "read",
		site: true,
	},
	{
		method: "POST",
		path: new RegExp(`^/v1/sites/${SITE}/traffic-override$`),
		scope: "read",
		site: true,
	},
	{
		method: "PUT",
		path: new RegExp(`^/v1/sites/${SITE}/traffic-override$`),
		scope: "manage",
		site: true,
	},
	{
		method: "DELETE",
		path: new RegExp(`^/v1/sites/${SITE}/traffic-override$`),
		scope: "manage",
		site: true,
	},
	{
		method: "POST",
		path: new RegExp(`^/v1/sites/${SITE}/actors/(?:delete|exclude)$`),
		scope: "manage",
		site: true,
	},
	{
		method: "POST",
		path: new RegExp(`^/v1/sites/${SITE}/traits/prune$`),
		scope: "manage",
		site: true,
	},
	// The traffic rules of one site and their counts (#114).
	{
		method: "GET",
		path: new RegExp(`^/v1/sites/${SITE}/traffic-rules$`),
		scope: "read",
		site: true,
	},
	{
		method: "PUT",
		path: new RegExp(`^/v1/sites/${SITE}/daily-sales$`),
		scope: "revenue",
		site: true,
	},
	{
		method: "GET",
		path: new RegExp(`^/v1/sites/${SITE}/daily-sales$`),
		scope: "read",
		site: true,
	},
	// Inspecting and changing stored imports are site management operations.
	{
		method: "POST",
		path: new RegExp(
			`^/v1/sites/${SITE}/history(?:/[^/]+/(?:activate|chunks|rollback))?$`,
		),
		scope: "manage",
		site: true,
	},
	{
		method: "GET",
		path: new RegExp(`^/v1/sites/${SITE}/history(?:/[^/]+(?:/verify)?)?$`),
		scope: "manage",
		site: true,
	},
	{
		method: "DELETE",
		path: new RegExp(`^/v1/sites/${SITE}/history/[^/]+$`),
		scope: "manage",
		site: true,
	},
	// Funnel definitions (#84).
	{
		method: "GET",
		path: new RegExp(`^/v1/sites/${SITE}/funnels(?:/[^/]+)?$`),
		scope: "read",
		site: true,
	},
	{
		method: "POST",
		path: new RegExp(`^/v1/sites/${SITE}/funnels$`),
		scope: "manage",
		site: true,
	},
	{
		method: "PUT",
		path: new RegExp(`^/v1/sites/${SITE}/funnels/[^/]+$`),
		scope: "manage",
		site: true,
	},
	{
		method: "DELETE",
		path: new RegExp(`^/v1/sites/${SITE}/funnels/[^/]+$`),
		scope: "manage",
		site: true,
	},
	// The tracking plan of one site (#192).
	{
		method: "GET",
		path: new RegExp(`^/v1/sites/${SITE}/tracking-plan$`),
		scope: "read",
		site: true,
	},
	{
		method: "PUT",
		path: new RegExp(`^/v1/sites/${SITE}/tracking-plan$`),
		scope: "manage",
		site: true,
	},
	// Server events (#73). The sites are named in the body, so the route
	// itself refuses an event of another site for a key restricted to one.
	{ method: "POST", path: /^\/v1\/events$/, scope: "ingest" },
	// The backend's identify (#83). The site is named in the body, so the
	// route refuses another site for a key restricted to one.
	{ method: "POST", path: /^\/v1\/identify$/, scope: "ingest" },
	// Page requests a site's server reports (#89). The site is named in the
	// body, so the route refuses another site for a key restricted to one.
	{ method: "POST", path: /^\/v1\/page-requests$/, scope: "ingest" },
	// Revenue events (#14). Never `ingest`, so a leaked ingest key cannot
	// invent money. The site is named in the body, so the route refuses
	// another site for a key restricted to one.
	{ method: "POST", path: /^\/v1\/revenue$/, scope: "revenue" },
	// The states of a site's money and its recompute (#24). The recompute
	// changes stored attribution, so it is `manage`, never `revenue`.
	{
		method: "GET",
		path: new RegExp(`^/v1/sites/${SITE}/revenue/states$`),
		scope: "read",
		site: true,
	},
	// The revenue reports (#65) and the list of revenue rows (#310). They read
	// money and its touches, so `read`, never `revenue`, which only writes.
	{
		method: "POST",
		path: new RegExp(
			`^/v1/sites/${SITE}/query/revenue/(?:totals|timeseries|breakdown|rows|reconcile)$`,
		),
		scope: "read",
		site: true,
	},
	{
		method: "POST",
		path: new RegExp(`^/v1/sites/${SITE}/revenue/recompute$`),
		scope: "manage",
		site: true,
	},
	// What `doctor` reads (#97). The migrations belong to the install, so a key
	// restricted to a site is refused. The host names belong to one site, and so
	// do the counts of the session invariants (#185).
	{ method: "GET", path: /^\/v1\/migrations$/, scope: "read", everySite: true },
	// This server process observes traffic for every site (#85).
	{
		method: "GET",
		path: /^\/v1\/doctor\/one-address$/,
		scope: "read",
		everySite: true,
	},
	// The health of the background jobs (#63). The jobs belong to the install,
	// so a key restricted to a site is refused.
	{ method: "GET", path: /^\/v1\/jobs$/, scope: "read", everySite: true },
	{
		method: "GET",
		path: new RegExp(`^/v1/sites/${SITE}/(?:hostnames|invariants)$`),
		scope: "read",
		site: true,
	},
	// Whether the encryption key opens the identify secrets (#186). It concerns
	// secrets, so it needs `manage`, and it covers every site, so a key
	// restricted to one site is refused.
	{
		method: "GET",
		path: /^\/v1\/identify-secrets\/check$/,
		scope: "manage",
		everySite: true,
	},
	// A site's connection to Stripe (#42). The read says whether a secret is
	// held and never the secret. Storing one replaces what verifies the
	// site's payments, so it is `manage`, and a stored secret lets whoever
	// knows it sign events that write money, so it is `revenue` too (review
	// of #42). Neither scope alone may store one.
	{
		method: "GET",
		path: new RegExp(`^/v1/sites/${SITE}/stripe$`),
		scope: "read",
		site: true,
	},
	{
		method: "PUT",
		path: new RegExp(`^/v1/sites/${SITE}/stripe/[^/]+$`),
		scope: "manage",
		also: ["revenue"],
		site: true,
	},
	// A Polar signing secret permits money writes, even when replacing a local endpoint.
	{
		method: "GET",
		path: new RegExp(`^/v1/sites/${SITE}/polar$`),
		scope: "read",
		site: true,
	},
	{
		method: "PUT",
		path: new RegExp(`^/v1/sites/${SITE}/polar/[^/]+$`),
		scope: "manage",
		also: ["revenue"],
		site: true,
	},
	{
		method: "DELETE",
		path: new RegExp(`^/v1/sites/${SITE}/polar/[^/]+$`),
		scope: "manage",
		also: ["revenue"],
		site: true,
	},
	// The list shows every key's scopes and site, so it is for `manage`.
	{ method: "GET", path: /^\/v1\/keys$/, scope: "manage" },
	{ method: "POST", path: /^\/v1\/keys$/, scope: "manage" },
	{ method: "DELETE", path: /^\/v1\/keys\/[^/]+$/, scope: "manage" },
];

/** The rule a key meets on this method and path, or null when no key may use it. */
export function keyRuleFor(
	method: string,
	path: string,
	rules: readonly KeyRule[] = KEY_RULES,
): {
	scope: Scope;
	also: readonly Scope[];
	siteId: string | null;
	everySite: boolean;
} | null {
	for (const rule of rules) {
		if (rule.method !== method) continue;
		const match = rule.path.exec(path);
		if (match === null) continue;
		return {
			scope: rule.scope,
			also: rule.also ?? [],
			siteId: rule.site === true ? (match[1] ?? null) : null,
			everySite: rule.everySite === true,
		};
	}
	return null;
}

export type { KeyRule };

/** Who is asking. The owner may do everything, a key what its scopes and its site allow. */
export type Access =
	| { kind: "owner" }
	| {
			kind: "key";
			keyId?: string;
			scopes: readonly Scope[];
			/** The one site the key may reach, or null for every site. */
			siteId: string | null;
	  };

/**
 * Whether this caller may make a key with these scopes for this site. A key
 * can only make a key whose scopes it holds itself, for its own site or a
 * narrower one. A key restricted to a site that names another site gets
 * `not_found`, the same answer as a site that does not exist.
 */
export function mayCreateKey(
	access: Access,
	wanted: { scopes: readonly Scope[]; siteId: string | null },
): "ok" | "forbidden" | "not_found" {
	if (
		wanted.scopes.includes("markers") &&
		(wanted.siteId === null || wanted.scopes.length !== 1)
	)
		return "forbidden";
	if (access.kind === "owner") return "ok";
	if (access.siteId !== null) {
		if (wanted.siteId === null) return "forbidden";
		if (wanted.siteId.toLowerCase() !== access.siteId.toLowerCase()) {
			return "not_found";
		}
	}
	for (const scope of wanted.scopes) {
		if (!scopeAllows(access.scopes, scope)) return "forbidden";
	}
	return "ok";
}
