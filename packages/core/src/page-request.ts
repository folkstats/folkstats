import { z } from "zod";
import { normalizeAddress } from "./address.js";
import { isStorableText, markerField, pageviewSchema } from "./event.js";

/**
 * A page request reported by a site's own server (#89), what its backend
 * sends to `POST /v1/page-requests` with an API key that holds the `ingest`
 * scope. One definition, read by the server, the OpenAPI document, the CLI
 * and the Node SDK.
 *
 * It is the page view of `POST /api/event` as the site's server saw the
 * request: the same site key, page address and referrer under the same caps,
 * and the browser's address and user agent as the backend received them, so
 * the server can make the visitor id a browser event would make. The address
 * and the user agent are hashed and dropped, and never stored or logged.
 *
 * There is no time. The server sets it when the request arrives, as for a
 * browser event, because a session is the order in which a visitor's events
 * arrive. A key it does not know, such as `time`, is dropped.
 *
 * Everything in it was written by a stranger and passed on by the backend.
 * It is untrusted text like the rest.
 */

/**
 * The most bytes of a request body `POST /v1/page-requests` reads. A body
 * with every field at its cap is about 6 kB, and JSON escapes can double a
 * string, so 16 KiB holds every body the schema takes.
 */
export const MAX_PAGE_REQUEST_BODY_BYTES = 16 * 1024;

/** The longest user agent taken. A longer header is not one a browser sends. */
export const MAX_FORWARDED_USER_AGENT_LENGTH = 2048;
/** The longest address text, an IPv6 address with an IPv4 tail and brackets. */
export const MAX_FORWARDED_ADDRESS_LENGTH = 64;

/** The browser's address as a backend received it. */
export const forwardedAddressSchema = z
	.string()
	.max(MAX_FORWARDED_ADDRESS_LENGTH)
	.refine((value) => normalizeAddress(value) !== null);

/** The browser's `User-Agent` as a backend received it. */
export const forwardedUserAgentSchema = z
	.string()
	.max(MAX_FORWARDED_USER_AGENT_LENGTH)
	.refine((value) => isStorableText(value));

const picked = pageviewSchema.pick({
	site: true,
	url: true,
	referrer: true,
}).shape;

export const pageRequestSchema = z
	.object({
		site: picked.site,
		url: picked.url.describe(
			"The full address the request asked for, with the scheme, the host, the path and the query, as your server received it. It is cleaned as the page address of a browser event is. The fragment, a user name, a password, the port and path parameters are dropped, only the site's allowed query parameters are kept, and a click id is kept as a yes or no.",
		),
		referrer: picked.referrer.describe(
			"The `Referer` header of the request, when it had one. Cleaned as a browser event's referrer is.",
		),
		address: forwardedAddressSchema.describe(
			"The IPv4 or IPv6 address of the browser's request, as your backend received it, with no port. Behind your own proxy, the address that proxy saw. It is hashed into the visitor id and dropped. It is never stored or logged.",
		),
		user_agent: forwardedUserAgentSchema.describe(
			"The `User-Agent` header of the request, as your backend received it, or an empty string when it had none. Hashed with the address and dropped, never stored or logged. It is also read to tell a declared bot, as for a browser event.",
		),
		consent: z
			.boolean()
			.optional()
			.describe(
				"True when the visitor has given consent, by your own record of it. A site whose `require_consent` setting is true drops a page request without it and counts it as `consent_missing`, as it drops a browser event. It is your backend's claim, and the server cannot check it. It is read and dropped, and never stored.",
			),
		marker: markerField.describe(
			"The marker of the site's own traffic (#114) on the page's tracker tag (`data-marker`), when the page carries one, which the site's backend knows because it renders the tag. It is compared exactly with the markers of the site's traffic rules, as the browser's is, so the script's page view and this report of the same page both match the same rule. Internal counts once. A bot rule applies to the session. Without it, on a site that reports page requests, the report of a marked page is stored as a visit. A marker that no rule holds changes nothing, whatever its shape. Read and dropped, never stored or logged.",
		),
		gpc: z
			.boolean()
			.optional()
			.describe(
				"True when the request carried the header `Sec-GPC: 1`. A site whose `respect_gpc` setting is true drops it and counts it as `gpc`, as it drops a browser event. Read and dropped, never stored.",
			),
	})
	.meta({ id: "PageRequest" });

export type PageRequest = z.infer<typeof pageRequestSchema>;
