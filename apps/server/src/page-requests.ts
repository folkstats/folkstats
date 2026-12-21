import {
	DROP_REASONS,
	type DropReason,
	errorBodySchema,
	MAX_PAGE_REQUEST_BODY_BYTES,
	pageRequestSchema,
} from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import type { AppEnv } from "./app.js";
import { onlySiteOf } from "./auth/access.js";
import { reportedAddress } from "./client-address.js";
import { NO_DROPS } from "./drops.js";
import { failedFields, sendError, sendValidationFailure } from "./errors.js";
import {
	acceptEvent,
	COUNTED_BOT,
	COUNTED_INTERNAL,
	type IngestDeps,
	type PreparedEvent,
} from "./ingest.js";

/**
 * Page requests reported by a site's own server (#89), the script-free path.
 * The site's backend reports a page request it served, with the browser's
 * address and user agent as it received them, and the server handles it as
 * the page view the script would have sent.
 *
 * - The route needs an API key with the `ingest` scope (the rule is in
 *   `auth/keys.ts`), or the owner's session. A key restricted to a site is
 *   refused with 403 when the body names another site key, whether that key
 *   names a site or not, as `POST /v1/identify` refuses it.
 * - An unknown or archived site is 404, as on `POST /v1/identify`.
 * - The address's bucket of the limits (#66) is the address the backend
 *   passed on, not the backend's own, so each visitor behind one backend has
 *   its own, as in a browser. Then `acceptEvent` runs, the same code as for
 *   `POST /api/event`: the host name, the excluded path, the consent choices
 *   from the body's `consent` and `gpc`, the strict-mode plan, the site's
 *   bucket, the visitor and the session from the address and the user agent
 *   in the body, the rule against counting a page twice, and the buffer.
 * - A page request has no name and no properties, so the caps on names and
 *   keys (#180) have nothing to judge, as for a browser page view.
 * - The backend's own socket, its own `User-Agent`, `X-Forwarded-For` and
 *   `Sec-GPC` are never read.
 * - The answer is 202 with one fixed word and, for a drop, the reason from
 *   the closed list. It holds nothing from the request. Like a browser event,
 *   a stored page request is in the write buffer, not yet in the database.
 *   One the full buffer refused is `dropped` with `buffer_full` (#320).
 *
 * Nothing a request holds is logged. The address and the user agent are
 * hashed and dropped by the resolver.
 */

const requestIdHeader = z.object({
	"x-request-id": z.string().describe("Made by the server for each request."),
});

const errorResponse = (description: string) => ({
	description,
	content: { "application/json": { schema: errorBodySchema } },
	headers: requestIdHeader,
});

export const PAGE_REQUEST_OUTCOMES = [
	"stored",
	"duplicate",
	"bot",
	"internal",
	"dropped",
] as const;
export type PageRequestOutcome = (typeof PAGE_REQUEST_OUTCOMES)[number];

const answerSchema = z
	.object({
		outcome: z
			.enum(PAGE_REQUEST_OUTCOMES)
			.describe(
				"What happened to the page request. `stored`: it was accepted as a page view and the write buffer took it, as it takes a browser event. The buffer writes about a second later, so `stored` does not mean the row is in the database yet, and an event the database then refuses alone is counted as `unstorable` under `GET /v1/sites/{id}/drops`. `duplicate`: the same session already counted this page from the tracker script within a minute, so this report is not stored (`reason` is `duplicate_page_view`). `bot`: the user agent names a declared bot from the rules file, or is empty, and the site's `declared_bots` is `count`, so it is counted by bot and path (`GET /v1/sites/{id}/bots`) and not stored as a visit. With `drop` it is `dropped` with the reason `declared_bot`. With `keep`, an accepted crawler report is counted and answered `stored` without creating a visit. It never pairs with a browser event. `internal`: a traffic rule of the site (#114) matched the address, the user agent or the marker passed on, so it is counted under the rule (`GET /v1/sites/{id}/traffic-rules`) and not stored. `duplicate` also answers a report of a page that a rule already counted from the browser, and a marked browser page view of a stored report is the duplicate the other way. `dropped`: a check refused it, and `reason` says which. With `buffer_full` the write buffer was full and did not take it, so it was not stored.",
			),
		reason: z
			.enum(DROP_REASONS)
			.nullable()
			.describe(
				"The drop reason, from the same list as `GET /v1/sites/{id}/drops`, or null when the page request was stored. Each drop is also counted there.",
			),
	})
	.meta({ id: "PageRequestAnswer" });

export const pageRequestRoute = createRoute({
	method: "post",
	path: "/page-requests",
	summary: "Report a page request your server served",
	description:
		"Privacy uses the same restricted paths and sources as browser pages and keeps no URL parameters. Called by a site's own server for each page request it serves, so visits are counted with no tracker script, such as an AI agent that reads pages and never runs one. It names the site's public key, the full address the request asked for, its referrer, and the address and the user agent of the browser's request as your backend received them. The server handles it as the page view the script would send. The address is cleaned for the site, a page on a host that is not the site's or on an excluded path is dropped, the site's `require_consent` and `respect_gpc` are applied to the body's `consent` and `gpc`, and the limits apply to the browser's address and to the site. The visitor id is made from the address and the user agent as for a browser event, so the same browser on the same day is the same visitor and its page requests and script events share a session. The address and the user agent are hashed and dropped, and neither is stored or logged. A page that the script also sent within a minute in the same session counts once. When the script's page view came first, this report is answered `duplicate` and not stored. When this report comes first, it is stored, and the script's page view takes its place when it arrives, so the stored row says the script ran. The second of the two gives back the tokens of the limits it took, so the page spends one token of the site and of the address. Every client that asks your server for a page is seen here, not only browsers that run a script. Automation that does not say what it is counts as a visitor until bot scoring exists. Needs an API key in `Authorization: Bearer` with the `ingest` scope, or the owner's session with its CSRF token. A key restricted to one site is refused with 403 when the body names another site key. The body is read up to 16 KiB. The answer holds one word and a drop reason, and nothing from the request.",
	request: {
		body: {
			required: true,
			content: { "application/json": { schema: pageRequestSchema } },
		},
	},
	responses: {
		202: {
			description:
				"The page request was checked. The outcome says whether it was stored.",
			content: { "application/json": { schema: answerSchema } },
			headers: requestIdHeader,
		},
		400: errorResponse(
			"The body could not be read, is over 16 KiB, or does not match the schema. A validation failure names schema fields only, never a value.",
		),
		401: errorResponse(
			"No live session of the owner and no live API key. Sign in first (#47), or send a key (#55).",
		),
		403: errorResponse(
			"An API key without the `ingest` scope, a key restricted to one site and a body that names another site key, or the owner's cookie without its CSRF token.",
		),
		404: errorResponse("The site key names no site, or the site is archived."),
		500: errorResponse("An unexpected error. Every route can answer this."),
	},
});

function validationHook(
	result: { success: boolean; error?: { issues: readonly unknown[] } },
	c: Parameters<typeof sendError>[0],
) {
	if (result.success) return;
	const issues = (result.error?.issues ?? []) as {
		code: string;
		path: readonly PropertyKey[];
	}[];
	return sendValidationFailure(c, failedFields(issues));
}

/**
 * What the route needs: the same as ingest, without the body's time limit,
 * and the parts of an identify, which it never reads.
 */
export type PageRequestDeps = Omit<
	IngestDeps,
	"bodyTimeLimitMs" | "identifier" | "traits" | "testMarks"
>;

export function mountPageRequestRoutes(
	v1: OpenAPIHono<AppEnv>,
	deps: PageRequestDeps,
): void {
	v1.use(
		"/page-requests",
		bodyLimit({
			maxSize: MAX_PAGE_REQUEST_BODY_BYTES,
			onError: (c) => sendError(c, "bad_request"),
		}),
	);
	v1.openapi(
		pageRequestRoute,
		async (c) => {
			const body = c.req.valid("json");
			const only = onlySiteOf(c);
			const site = await deps.sites.findBySiteKey(body.site);
			// A key restricted to a site learns nothing about other site keys.
			if (
				only !== null &&
				(site === null || site.id.toLowerCase() !== only.toLowerCase())
			) {
				return sendError(c, "forbidden");
			}
			if (site === null || site.archivedAt !== null) {
				return sendError(c, "not_found");
			}
			// The schema has checked that it is an address. Used for the bucket
			// and the visitor id, and not kept.
			const address =
				reportedAddress(body.address, deps.trusted) ?? body.address;
			const byAddress =
				deps.limiter?.takeAddress("event", body.site, address, site) ?? null;
			let reason:
				| DropReason
				| typeof COUNTED_BOT
				| typeof COUNTED_INTERNAL
				| null;
			if (byAddress !== null) {
				reason = byAddress.reason;
				(deps.drops ?? NO_DROPS).note(site.id, reason);
			} else {
				// Validation strips unknown fields. Check just the keys of the
				// cached, size-limited body so Privacy drops the whole page
				// consistently with browser ingest. Never echo a field or value.
				const extraFields =
					site.settings.analytics_mode !== "extended" &&
					Object.keys(await c.req.json<Record<string, unknown>>()).some(
						(name) => !Object.hasOwn(pageRequestSchema.shape, name),
					);
				const event: PreparedEvent = {
					extraFields,
					siteKey: body.site,
					type: "pageview",
					name: null,
					url: body.url,
					referrer:
						body.referrer === undefined || body.referrer === ""
							? null
							: body.referrer,
					clickId: false,
					properties: {},
					consent: body.consent === true,
					// The marker of the page's tag (#114), compared with the
					// site's marker rules and never kept.
					...(body.marker === undefined ? {} : { marker: body.marker }),
				};
				reason = await acceptEvent(
					site,
					event,
					{
						origin: "request",
						address,
						// Never read: the client below is the browser's.
						socketAddress: undefined,
						headers: new Headers(),
						client: { address, userAgent: body.user_agent },
						userAgent: body.user_agent,
						gpc: body.gpc === true,
					},
					deps,
				);
			}
			if (reason === COUNTED_BOT) {
				return c.json({ outcome: "bot" as const, reason: null }, 202);
			}
			if (reason === COUNTED_INTERNAL) {
				return c.json({ outcome: "internal" as const, reason: null }, 202);
			}
			const outcome: PageRequestOutcome =
				reason === null
					? "stored"
					: reason === "duplicate_page_view"
						? "duplicate"
						: "dropped";
			return c.json({ outcome, reason }, 202);
		},
		validationHook,
	);
}
