import {
	errorBodySchema,
	isStorableText,
	MAX_SITE_KEY_LENGTH,
	normalizeAddress,
	normalizeHostname,
} from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { AppEnv } from "./app.js";
import {
	clientAddress,
	createTrustedProxies,
	type TrustedProxies,
} from "./client-address.js";
import { parseOrigin } from "./cors.js";
import type { DropSink } from "./drops.js";
import { sendError } from "./errors.js";
import type { IngestLimiter } from "./ingest-limits.js";
import type { Persistence } from "./persistence.js";
import type { Site, SiteStore } from "./store/site-store.js";
import { publicRule } from "./traffic/match.js";
import type { VisitorResolver } from "./visitors.js";

/**
 * The ids of a page (#54). `GET /api/event` answers the visitor id and the
 * session id of the caller's open session, the ones the next event of that
 * browser would get, so the page can hand them to its own backend at checkout
 * and the money posted later can name the session it was made in (#18).
 *
 * It is the event endpoint's path, so the first-party proxy of #86, which
 * rewrites `/api/event`, serves it with no new line.
 *
 * - The session is found as an identify finds it (#83), by `openSession`,
 *   from the site, the request's address and its user agent, which are
 *   hashed and dropped. It makes no visitor and no session and counts no
 *   event. With no open session the answer is null, also on the first page
 *   of a visit before its page view has landed.
 * - It answers the ids of the open session of an address and a user agent.
 *   People behind one address with one browser version share that session,
 *   and a client that is not a browser chooses the user agent it sends, so
 *   anyone at an address can try the common ones. The ids are not secret and
 *   prove nothing. They reach the site's backend from the visitor, who can
 *   send any ids it holds. Nothing in the answer comes from the request.
 * - The answer is `private, no-store`, so no cache hands one visitor's ids
 *   to another. Nothing in front of the route may cache a `GET` of it.
 * - The `Host` must be a name the server is reached by, as on `/v1`
 *   (`auth/host.ts`, review of #54).
 * - `Origin`. With one, the ids are answered only when its host is on the
 *   named site's host name list, and the CORS header names that stored host.
 *   With none, through a trusted proxy that sends `X-Forwarded-Host`, only
 *   when that host is on the named site's list and `Sec-Fetch-Site` is absent
 *   or `same-origin`, which is a page on the site's own origin through its
 *   first-party proxy. From a trusted proxy with no forwarded host, never.
 *   With none and not through a trusted proxy, only when `Sec-Fetch-Site` is
 *   absent, a client that is not a browser. So a page on
 *   one site behind a shared proxy cannot name another site's key, and a
 *   cross-site load with no `Origin` gets nothing.
 * - The traffic rules (#114). A question that a rule of the site matches, by
 *   the marker the tracker sends, the client address or the user agent,
 *   answers null and is counted nowhere.
 * - Consent (#93). A site with `require_consent` answers null without the
 *   mark `consent=1`, and one with `respect_gpc` answers null to
 *   `Sec-GPC: 1`. The mark is a claim, as on an event.
 * - A refusal of the `Host` or of the origin rule is counted (review of #54),
 *   since #268 under two reasons: `ids_setup_refused` for what only the
 *   operator's own setup makes, and `ids_origin_refused` for what a page
 *   elsewhere makes. See `originRule`.
 * - The limits on rate (#66), the kind `ids`, in the order ingest takes them.
 *   A refusal is null and is counted as `ids_address_rate` or
 *   `ids_site_rate`. Nothing else here is counted, since this is no event.
 * - A key that names no site, an archived site and every refusal answer
 *   null, the same as no session, so the answer says nothing about which
 *   keys exist or why.
 */

const requestIdHeader = z.object({
	"x-request-id": z.string().describe("Made by the server for each request."),
});

const idsQuerySchema = z.object({
	site: z
		.string()
		.min(1)
		.max(MAX_SITE_KEY_LENGTH)
		.refine((value) => isStorableText(value))
		.describe("The site's public key, the one the tracker uses."),
	marker: z
		.string()
		.optional()
		.describe(
			"The marker of the site's own tracker tag (#114), which the tracker sends with the question as it does with every event. A question that an internal traffic rule of the site matches, by this marker, by the client address or by the user agent, answers null, so a marked build never gets the ids of an unmarked session. A marker of any shape that no rule holds changes nothing. It is in the query string, so the access log of a proxy in front of the server shows it, and it is public anyway.",
		),
	consent: z
		.literal("1")
		.optional()
		.describe(
			"`1` when the page gave consent, the mark an event carries as `consent: true` (#93). A site whose `require_consent` is true answers no ids without it.",
		),
});

const idsAnswerSchema = z
	.object({
		ids: z
			.object({
				visitor_id: z
					.string()
					.describe(
						"The visitor id of the open session, 32 lower case hex characters, as `POST /v1/revenue` takes it.",
					),
				session_id: z
					.string()
					.describe(
						"The id of the open session, a UUID in lower case, as `POST /v1/revenue` takes it.",
					),
			})
			.nullable()
			.describe(
				"The ids of the caller's open session, or null when there is none or the request is refused for any reason.",
			),
	})
	.meta({ id: "PageIds" });

export const idsRoute = createRoute({
	method: "get",
	path: "/api/event",
	summary: "The visitor id and the session id of the caller's open session",
	description:
		"A Privacy site always withholds both IDs. A valid request receives null even with consent and an open session. Called by the tracker's `ids()` (#54), so a page can hand its ids to its own backend at checkout. A persistent site requires the active visitor cookie on a same-origin request and returns null without it. The public visitor ID cannot substitute for that credential. In the default mode the server finds the open session of the request's address and user agent, as it does for each event, and answers the visitor id and the session id the next event from that address and user agent would get. People behind one address with one browser version share that session, and the ids are not secret and prove nothing. The address and the user agent are hashed and dropped, and neither is stored or logged. It makes no visitor and no session. The `Host` must be a name the server is reached by, as on `/v1`, or the answer is 403, once the limits on rate let the request through. The answer is `{ \"ids\": null }` when there is no open session, such as on the first page of a visit before its page view has arrived, for a key that names no site or an archived site, for a request whose `Origin` host is not on the named site's host name list, for a request with no `Origin` that came through a trusted proxy whose `X-Forwarded-Host` is not on the named site's list or whose `Sec-Fetch-Site` is not `same-origin`, for a request with no `Origin` from a trusted proxy that sends no `X-Forwarded-Host`, for a request with no `Origin` that did not come through a trusted proxy and carries `Sec-Fetch-Site`, without `consent=1` on a site that requires consent, for `Sec-GPC: 1` on a site that respects Global Privacy Control, for a question that an internal traffic rule of the site matches (#114), by `marker`, the client address or the user agent, and past the limits on rate, which are counted as `ids_address_rate` and `ids_site_rate`. A refusal that only the operator's own setup makes is counted as `ids_setup_refused` (#268), for the named site, and for the install when the key names no site and the `Host` was refused. That is the `Host` (the 403), a trusted proxy that sends no `X-Forwarded-Host` or one that is not on the site's list, and a `same-origin` fetch with no `Origin` that did not come through a trusted proxy, which is a first-party proxy that `METRICS_TRUSTED_PROXIES` does not name. A refusal that a page elsewhere makes is counted as `ids_origin_refused`, for the named site. That is an `Origin` that is not on the site's list or cannot be read, and fetch metadata that is not `same-origin` with no `Origin`. Nothing in the answer comes from the request. It is `private, no-store`, and nothing in front of it may cache it. A request whose `Origin` host is on the named site's list also gets `Access-Control-Allow-Origin` with that host and `Vary: Origin`, and never credentials. When the ids come back with money, `POST /v1/revenue` counts them only for a stored session of the site under that visitor id whose visitor id is not shared.",
	request: { query: idsQuerySchema },
	responses: {
		200: {
			description:
				"Always, for a request that names a site key. The ids, or null.",
			content: { "application/json": { schema: idsAnswerSchema } },
			headers: z.object({
				...requestIdHeader.shape,
				"cache-control": z.string().describe("`private, no-store`."),
				vary: z.string().describe("`Origin`."),
				"access-control-allow-origin": z
					.string()
					.optional()
					.describe(
						"Only when the request's Origin host is on the named site's host name list.",
					),
			}),
		},
		400: {
			description:
				"The query has no site key, or one that cannot be a key. Names schema fields only.",
			content: { "application/json": { schema: errorBodySchema } },
			headers: requestIdHeader,
		},
		403: {
			description:
				"The `Host` is not a name the server is reached by (`METRICS_PUBLIC_URL`, a loopback name or the compose service).",
			content: { "application/json": { schema: errorBodySchema } },
			headers: requestIdHeader,
		},
		500: {
			description: "An unexpected error. Every route can answer this.",
			content: { "application/json": { schema: errorBodySchema } },
			headers: requestIdHeader,
		},
	},
});

export interface IdsRouteDeps {
	excluded?: (siteId: string, sessionId: string) => Promise<boolean>;
	persistence?: Persistence | undefined;
	sites: SiteStore;
	visitors: VisitorResolver;
	limiter: IngestLimiter;
	drops: DropSink;
	trusted?: TrustedProxies;
	/** The Host check of `/v1` (#164), which the question passes too. */
	hostAllowed: (host: string | undefined) => boolean;
	now: () => Date;
}

/** The ids of a request, as the answer shows them. */
export interface PageIds {
	visitor_id: string;
	session_id: string;
}

const NO_PROXIES = createTrustedProxies([]);

/** One host with an optional port, as a `Host` header holds it. Not a list. */
const FORWARDED_HOST = /^([^\s,/:[\]]+|\[[0-9a-fA-F:.]+\])(?::[0-9]{1,5})?$/;

/** The host name of a forwarded host, in its stored form, or null. */
function hostOf(value: string): string | null {
	const match = FORWARDED_HOST.exec(value.trim());
	if (match === null) return null;
	return normalizeHostname(match[1] as string);
}

/**
 * The CORS header for an allowed origin, `{}` for a request with no origin
 * that may be answered, or null for one that may not.
 */
/**
 * Which reason a refusal of the origin rule is counted under (#268). A
 * refusal only the operator's own setup makes is `ids_setup_refused`, and
 * one a stranger's page, a translation proxy or a person typing the address
 * makes is `ids_origin_refused`. A refusal that could be either is counted as
 * a stranger's, so the warning of `doctor` stays on what the operator set up.
 */
type OriginRefusal = "ids_origin_refused" | "ids_setup_refused";

function originRule(
	site: Site,
	origin: string | undefined,
	fetchSite: string | undefined,
	forwardedHost: string | null,
	viaProxy: boolean,
): { allow: Record<string, string> } | { refused: OriginRefusal } {
	if (origin === undefined) {
		// A page on the site's own origin, through its first-party proxy: the
		// host the browser asked for must be one of the named site's, or a
		// page on another site behind the same proxy could name this site's
		// key (review of #54).
		if (forwardedHost !== null) {
			// A load that is not the page's own fetch, such as another site's
			// image or a typed address, is a stranger's (#268).
			if (fetchSite !== undefined && fetchSite !== "same-origin") {
				return { refused: "ids_origin_refused" };
			}
			const host = hostOf(forwardedHost);
			// The proxy forwarded a host the site does not list, which is the
			// proxy's setting, such as nginx's default `Host $proxy_host`.
			return host !== null && site.hostnames.includes(host)
				? { allow: {} }
				: { refused: "ids_setup_refused" };
		}
		// A trusted proxy that sends no forwarded host vouches for nothing, and
		// an old browser behind it sends no fetch metadata either (review of
		// #54). A client that is not a browser behind it gets nothing too.
		// It is the proxy's setting.
		if (viaProxy) return { refused: "ids_setup_refused" };
		// No origin and no proxy: only a client that is not a browser, which
		// sends no fetch metadata.
		if (fetchSite === undefined) return { allow: {} };
		// A page's same-origin fetch that reaches the server with no Origin and
		// not through a trusted proxy came through a first-party proxy that
		// `METRICS_TRUSTED_PROXIES` does not name (#268). Anything else, a
		// cross-site or same-site load or a typed address, is a stranger's.
		return {
			refused:
				fetchSite === "same-origin"
					? "ids_setup_refused"
					: "ids_origin_refused",
		};
	}
	const parsed = parseOrigin(origin);
	// An origin that cannot be read, such as `null` from a sandboxed frame or
	// a file, and one the site does not list are a stranger's page, or a page
	// of the site whose host name is missing from its list, which the server
	// cannot tell apart (#268).
	if (parsed === null) return { refused: "ids_origin_refused" };
	// The stored host name, never the text the client sent.
	const stored = site.hostnames.find((name) => name === parsed.hostname);
	if (stored === undefined) return { refused: "ids_origin_refused" };
	const port = parsed.port === "" ? "" : `:${parsed.port}`;
	return {
		allow: {
			"access-control-allow-origin": `${parsed.scheme}://${stored}${port}`,
		},
	};
}

export function mountIdsRoute(
	app: OpenAPIHono<AppEnv>,
	deps: IdsRouteDeps,
): void {
	app.openapi(idsRoute, async (c) => {
		const query = c.req.valid("query");
		const headers: Record<string, string> = {
			"cache-control": "private, no-store",
			vary: "Origin",
		};
		const answer = (ids: PageIds | null) => c.json({ ids }, 200, headers);
		const socketAddress = c.env.incoming.socket.remoteAddress;
		const trusted = deps.trusted ?? NO_PROXIES;
		const peer =
			socketAddress === undefined ? null : normalizeAddress(socketAddress);
		// `X-Forwarded-Host` is read only from a trusted proxy, as
		// `X-Forwarded-For` is (`client-address.ts`). The proxy sets it to the
		// Host the browser asked for, in place of any the browser sent.
		const viaProxy = peer !== null && trusted.size > 0 && trusted.has(peer);
		const forwardedHost = viaProxy
			? (c.req.header("x-forwarded-host") ?? null)
			: null;
		// Used for the limits, and not kept.
		const address = clientAddress(
			socketAddress,
			c.req.header("x-forwarded-for") ?? null,
			trusted,
		);
		const early = deps.limiter.peek("ids", query.site, address);
		if (early !== null) {
			deps.drops.note(early.siteId, early.reason);
			return answer(null);
		}
		const site = await deps.sites.findBySiteKey(query.site);
		const byAddress = deps.limiter.takeAddress(
			"ids",
			query.site,
			address,
			site,
		);
		if (byAddress !== null) {
			deps.drops.note(byAddress.siteId, byAddress.reason);
			return answer(null);
		}
		// A refusal for the Host, the origin or the forwarded host is counted, so
		// an operator sees a proxy that sends the wrong ones (review of #54).
		// For a key that names no site, the Host is counted for the install.
		const known = site !== null && site.archivedAt === null ? site : null;
		// A name the server does not take is its own setup (#268).
		if (!deps.hostAllowed(c.req.header("host"))) {
			deps.drops.note(known?.id ?? null, "ids_setup_refused");
			return sendError(c, "forbidden");
		}
		if (known === null) return answer(null);
		const cors = originRule(
			known,
			c.req.header("origin"),
			c.req.header("sec-fetch-site"),
			forwardedHost,
			viaProxy,
		);
		if ("refused" in cors) {
			deps.drops.note(known.id, cors.refused);
			return answer(null);
		}
		Object.assign(headers, cors.allow);
		if (known.settings.analytics_mode !== "extended") return answer(null);
		// The traffic rules (#114, review). The site's own traffic gets no ids,
		// so a marked build, the office or a monitor never reads the ids of an
		// unmarked session found by its address and user agent. It is no event,
		// so nothing is counted.
		if (
			publicRule(known.id, known.settings.traffic_rules, {
				userAgent: c.req.header("user-agent"),
				address,
				marker: query.marker,
			})?.action === "internal"
		) {
			return answer(null);
		}
		// The consent choices (#93), as ingest reads them.
		if (known.settings.respect_gpc && c.req.header("sec-gpc") === "1") {
			return answer(null);
		}
		if (known.settings.require_consent === true && query.consent !== "1") {
			return answer(null);
		}
		const limited = deps.limiter.takeSite("ids", known);
		if (limited !== null) {
			deps.drops.note(known.id, limited);
			return answer(null);
		}
		const at = deps.now();
		const persistent = known.settings.identity_mode === "persistent";
		if (
			persistent &&
			(await deps.persistence?.blocked(known, c.req.raw.headers, at))
		)
			return answer(null);
		const verified = persistent
			? await deps.persistence?.read(
					known,
					c.req.raw.headers,
					at,
					query.consent === "1",
					true,
				)
			: null;
		if (persistent && !verified) return answer(null);
		const session = await deps.visitors.openSession({
			...(verified && { persistentId: verified.visitorId }),
			siteId: known.id,
			client: { socketAddress, headers: c.req.raw.headers },
			at,
		});
		if (session === null || (await deps.excluded?.(known.id, session.id)))
			return answer(null);
		return answer({
			visitor_id: session.visitorId.toString("hex"),
			session_id: session.id,
		});
	});
}
