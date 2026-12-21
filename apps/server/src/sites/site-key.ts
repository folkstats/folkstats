import { randomBytes } from "node:crypto";

export const SITE_KEY_PREFIX = "mm_";

/**
 * A new public site key. The script names its site with it. It is not a
 * secret and it is not authentication: anyone who loads a page can read it.
 * It is random so that it cannot be guessed from a slug or an id, and so
 * that two sites never share one. The server makes it. A client can never
 * set or change it.
 */
export function generateSiteKey(): string {
	return `${SITE_KEY_PREFIX}${randomBytes(16).toString("hex")}`;
}
