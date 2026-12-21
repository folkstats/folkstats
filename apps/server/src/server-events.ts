import {
	errorBodySchema,
	holdsReservedPropertyKey,
	MAX_SERVER_EVENTS_BODY_BYTES,
	serverEventsBodySchema,
	serverEventTime,
} from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { cleanEventAddress, type ExcludedCounter } from "./address.js";
import type { AppEnv } from "./app.js";
import { accessOf, onlySiteOf } from "./auth/access.js";
import { type DropSink, NO_DROPS } from "./drops.js";
import {
	failedFields,
	sendError,
	sendPrivacyRefusal,
	sendValidationFailure,
} from "./errors.js";
import type { TrackingPlans } from "./ingest.js";
import type { NameRegister } from "./name-register.js";
import type { EventStore, NewServerEvent } from "./store/event-store.js";
import type { Site, SiteStore } from "./store/site-store.js";
import { serverRule } from "./traffic/match.js";

/**
 * Server events (#73). A site's own backend reports what happened with no
 * browser behind it, such as a sign-up through an API, a job that finished or
 * an AI agent that acted for a customer.
 *
 * - The route needs an API key with the `ingest` scope (the gate holds the
 *   rule in `auth/keys.ts`), or the owner's session. A key restricted to a
 *   site is refused with 403 when any event of the request names another site
 *   key, whether that key names a site or not, so the answer says nothing
 *   about other sites.
 * - The whole request is checked against the schema in `packages/core`
 *   first. One bad event refuses all of it with 400, and nothing is written.
 * - An event on a site key that names no site, on an archived site or on a
 *   path the site excludes is dropped and counted, as `/api/event` drops it.
 * - The server sets the time. A client time up to 24 hours old is kept, see
 *   `serverEventTime`.
 * - The events are written at once, not through the write buffer, together
 *   with their idempotency keys in one transaction. So a 202 here means
 *   stored, and a retry of an event whose key the site holds writes nothing.
 * - A server event has no visitor and no session. The visitor hash is never
 *   worked out for it, and the address of the request is not read.
 * - Strict mode and the caps on names and keys (#196). Each event whose
 *   idempotency key is new is judged as a browser event is (#192, #180),
 *   from memory, inside the transaction that writes it. On a site in strict
 *   mode an event whose name the plan does not declare is not written, and
 *   a property the plan does not declare, or whose value has another type,
 *   is removed. Then the caps: an event with a new name at the site's cap is
 *   not written, and a new key at the cap is removed. A name or key the plan
 *   declares is never refused by the caps. An event that is not written
 *   keeps no idempotency key, so a retry is judged again. A duplicate is
 *   not judged and counts as a duplicate only. Each refusal and each event
 *   that lost a property is counted in the answer by its reason and in the
 *   site's drop counters, once the events are stored.
 * - A property named `__proto__` (#176) is removed from every event whatever
 *   its value. The schema leaves it out, so the body is read again as
 *   `JSON.parse` makes it to find it. The event is stored with its other
 *   properties and counted in `properties_removed` as `property_key_reserved`
 *   and in the site's drop counters, as the other removals are.
 * - A site's register of names and keys is read once in this process, before
 *   its first server event is judged. A read that fails answers 500 and
 *   writes nothing, so the sender tries again.
 *
 * Nothing a request holds is logged, and the answer holds counts and nothing
 * from the request.
 */

/** The reasons that refuse a whole server event (#196). */
const REFUSALS = ["undeclared_event", "event_name_cap"] as const;
/** The reasons that remove a property of a server event (#196, #176). */
const REMOVALS = [
	"undeclared_property",
	"property_type",
	"property_key_cap",
	"property_key_reserved",
] as const;
type Refusal = (typeof REFUSALS)[number];
type Removal = (typeof REMOVALS)[number];

/** The properties without the keys given. */
function without(
	properties: NewServerEvent["properties"],
	keys: readonly string[],
): NewServerEvent["properties"] {
	const gone = new Set(keys);
	return Object.fromEntries(
		Object.entries(properties).filter(([key]) => !gone.has(key)),
	);
}

const requestIdHeader = z.object({
	"x-request-id": z.string().describe("Made by the server for each request."),
});

const errorResponse = (description: string) => ({
	description,
	content: { "application/json": { schema: errorBodySchema } },
	headers: requestIdHeader,
});

const answerSchema = z
	.object({
		accepted: z.number().int().describe("Events written by this request."),
		duplicates: z
			.number()
			.int()
			.describe(
				"Events whose idempotency key the site already held, or that repeated a key of an earlier event of this request. They were written before, or are written once, and are not written again.",
			),
		dropped: z
			.number()
			.int()
			.describe(
				"Events for an excluded user, on a site key that names no site, on an archived site, or on a path the site excludes. They are not written. An event the tracking plan or a cap refused is counted in `refused` and not here.",
			),
		refused: z
			.object({
				internal: z
					.number()
					.int()
					.optional()
					.describe(
						"Server events marked internal and left out. Present only when positive. No event, key or browser traffic count is kept.",
					),
				undeclared_event: z
					.number()
					.int()
					.describe(
						"Events on a site in strict mode whose name the site's tracking plan does not declare.",
					),
				event_name_cap: z
					.number()
					.int()
					.describe(
						"Events with a name the site has not seen, at a site whose register holds `max_event_names` names. A name the plan declares is never refused.",
					),
			})
			.describe(
				"Events that were not written, counted by the reason that refused them. Their idempotency keys are not kept, so a retry is judged again. Except for internal, each is also counted in the site's drop counters.",
			),
		properties_removed: z
			.object({
				undeclared_property: z
					.number()
					.int()
					.describe(
						"Stored events on a site in strict mode that lost a property the plan does not declare for them.",
					),
				property_type: z
					.number()
					.int()
					.describe(
						"Stored events on a site in strict mode that lost a declared property whose value had another type.",
					),
				property_key_cap: z
					.number()
					.int()
					.describe(
						"Stored events that lost a key the site has not seen, at a site whose register holds `max_property_keys` keys. A key the plan declares is never removed.",
					),
				property_key_reserved: z
					.number()
					.int()
					.describe(
						"Stored events that lost a property named `__proto__`, which is removed from every event whatever its value, on any site.",
					),
			})
			.describe(
				"Events that were stored without some of their properties, counted once for each reason that removed one. Each is also counted in the site's drop counters.",
			),
	})
	.meta({ id: "ServerEventsAnswer" });

export const serverEventsRoute = createRoute({
	method: "post",
	path: "/events",
	summary: "Send server events",
	description:
		"Every event names a user. A batch that includes a Privacy site is refused in full before any write, even on retry. Takes 1 to 100 events from a site's own backend, for what happens with no browser behind it, such as a sign-up through an API. Needs an API key in `Authorization: Bearer` with the `ingest` scope, or the owner's session with its CSRF token. A key restricted to one site is refused with 403 when any event names another site key, and nothing of the request is written. Each event is a custom event with the site's public key, a name, an optional page address and properties, the `user_id` of the account it is about, and an `idempotency_key`. An ingest key can set `kind` to `agent` on individual events. They are then counted only when the query includes agents. A server marker needs an ingest key. Only server_marker rules apply. Internal counts a fresh attempt in refused.internal without storing an event or idempotency key. Explicit agent wins over kind rules. A retry never changes a stored kind. The body is read up to 1 MiB. One event that does not match the schema refuses the whole request with 400, and nothing is written. Accepted events reach the database before the 202 answer. Excluded accounts count in dropped and in the actor_excluded site counter. An event whose key the site already holds, from the last 48 hours, is not written again and is counted as a duplicate. The server sets the time of an event. A `time` up to 24 hours before the server's clock is kept, and any other time is replaced by the time the event was received. A server event has no visitor and no session, so visitor, session and page view counts leave it out, and it counts in the events metric and by event name. The page address is cleaned for the site as at `POST /api/event`, and an event on a path the site excludes, on a site key that names no site, or on an archived site is dropped and counted. On a site in strict mode, an event whose name the site's tracking plan does not declare is not written and is counted in `refused` as `undeclared_event`, and a property the plan does not declare, or whose value has another type, is removed and the event is stored without it and counted in `properties_removed`. The caps on names and keys then apply as they do to browser events: an event with a name the site has not seen, at the site's `max_event_names`, is not written and is counted as `event_name_cap`, and a key the site has not seen, at its `max_property_keys`, is removed and counted as `property_key_cap`. A name or key the plan declares is never refused by the caps. A property named `__proto__` is removed from every event whatever its value, and the event is stored without it and counted in `properties_removed` as `property_key_reserved`. The other events of the request are stored, and the answer stays 202. A refused event keeps no idempotency key, so a retry is judged again, and an event whose key the site already holds is counted as a duplicate only. Each refusal and each event that lost a property is also counted in the site's drop counters (`GET /v1/sites/{id}/drops`). The answer holds counts and nothing from the request.",
	request: {
		body: {
			required: true,
			content: { "application/json": { schema: serverEventsBodySchema } },
		},
	},
	responses: {
		202: {
			description:
				"The events were checked, and the ones counted as accepted are stored.",
			content: { "application/json": { schema: answerSchema } },
			headers: requestIdHeader,
		},
		400: errorResponse(
			"The body could not be read, is over 1 MiB, or does not match the schema. A validation failure names schema fields only, never a value or a property key. Nothing is written.",
		),
		401: errorResponse(
			"No live session of the owner and no live API key. Sign in first (#47), or send a key (#55).",
		),
		403: errorResponse(
			"Unavailable in Privacy mode. An API key without the `ingest` scope, a key restricted to one site and an event that names another site key, or an owner session without its CSRF token or attempting to set an agent mark. Nothing is written.",
		),
		500: errorResponse("An unexpected error. Every route can answer this."),
	},
});

/**
 * The validation hook of this route. A property key is chosen by the sender,
 * so an issue below `properties` is named `properties` and nothing deeper.
 */
function validationHook(
	result: { success: boolean; error?: { issues: readonly unknown[] } },
	c: Parameters<typeof sendError>[0],
) {
	if (result.success) return;
	const issues = (result.error?.issues ?? []) as {
		code: string;
		path: readonly PropertyKey[];
	}[];
	const cut = issues.map((issue) => {
		const at = issue.path.indexOf("properties");
		return at === -1
			? issue
			: { code: "custom", path: issue.path.slice(0, at + 1) };
	});
	return sendValidationFailure(c, failedFields(cut));
}

export interface ServerEventDeps {
	store: EventStore;
	sites: SiteStore;
	excluded: ExcludedCounter;
	/** The clock. A test sets it. */
	now: () => Date;
	/**
	 * The register of names and keys in memory, which decides the caps
	 * (#180, #196). Without one nothing is capped.
	 */
	register?: Pick<NameRegister, "ready" | "check" | "admit">;
	/** The strict-mode plans (#192, #196). Without them nothing is refused as undeclared. */
	plans?: TrackingPlans;
	/** Where each refusal and each removal is counted, with its site (#196). */
	drops?: DropSink;
}

export function mountServerEventRoutes(
	v1: OpenAPIHono<AppEnv>,
	deps: ServerEventDeps,
): void {
	// Its own cap, under the 2 MiB of every /v1 route, so 100 events fit and
	// no more is read.
	v1.use(
		"/events",
		bodyLimit({
			maxSize: MAX_SERVER_EVENTS_BODY_BYTES,
			onError: (c) => sendError(c, "bad_request"),
		}),
	);
	v1.openapi(
		serverEventsRoute,
		async (c) => {
			const { events } = c.req.valid("json");
			if (
				accessOf(c).kind !== "key" &&
				events.some(
					(event) => event.kind === "agent" || event.marker !== undefined,
				)
			)
				return sendError(c, "forbidden");
			const only = onlySiteOf(c);
			const now = deps.now();
			// One lookup for each site key the request names.
			const sites = new Map<string, Site | null>();
			const siteById = new Map<string, Site>();
			for (const event of events) {
				if (!sites.has(event.site)) {
					const site = await deps.sites.findBySiteKey(event.site);
					sites.set(event.site, site);
					if (site !== null) siteById.set(site.id, site);
				}
			}
			if (only !== null) {
				for (const site of sites.values()) {
					if (site === null || site.id.toLowerCase() !== only.toLowerCase()) {
						return sendError(c, "forbidden");
					}
				}
			}
			// Every server event currently has a user_id. Refuse the whole
			// batch before processing a single idempotency key.
			for (const site of siteById.values())
				if (site.settings.analytics_mode !== "extended")
					return sendPrivacyRefusal(c);
			// The body as JSON.parse makes it, read again because the schema
			// leaves a property named `__proto__` out of `events` (#176). It passed
			// the schema, so it parses, and its events are in the same order.
			const raw: unknown = await c.req.json();
			const sent: unknown[] =
				typeof raw === "object" &&
				raw !== null &&
				Object.hasOwn(raw, "events") &&
				Array.isArray((raw as { events: unknown }).events)
					? (raw as { events: unknown[] }).events
					: [];
			// The events of the batch whose body held a reserved key.
			const reserved = new Set<NewServerEvent>();
			let dropped = 0;
			let repeated = 0;
			const seen = new Set<string>();
			const batch: NewServerEvent[] = [];
			const internal = new Set<NewServerEvent>();
			let internalCount = 0;
			for (const [place, event] of events.entries()) {
				const site = sites.get(event.site) ?? null;
				if (site === null || site.archivedAt !== null) {
					dropped++;
					continue;
				}
				const cleaned = cleanEventAddress(
					{
						siteKey: event.site,
						type: "event",
						name: event.name,
						url: event.url ?? null,
						referrer: null,
						clickId: false,
						properties: {},
					},
					site.settings,
				);
				if (cleaned === null) {
					deps.excluded.note();
					dropped++;
					continue;
				}
				const rule = serverRule(site.settings.traffic_rules, event.marker);
				const kind =
					event.kind ??
					(rule?.action === "internal" ? undefined : rule?.action);
				const once = `${site.id}\n${event.idempotency_key}`;
				if (seen.has(once)) {
					repeated++;
					continue;
				}
				seen.add(once);
				const prepared: NewServerEvent = {
					siteId: site.id,
					type: "event",
					name: event.name,
					receivedAt: serverEventTime(event.time, now),
					properties: { ...(event.properties ?? {}) },
					...cleaned.address,
					userId: event.user_id,
					...(kind === undefined ? {} : { kind }),
					idempotencyKey: event.idempotency_key,
				};
				if (holdsReservedPropertyKey(sent[place])) reserved.add(prepared);
				if (rule?.action === "internal") internal.add(prepared);
				batch.push(prepared);
			}
			// The register of each site is in memory before any event is judged,
			// so the judge awaits nothing. A read that fails is thrown, the answer
			// is 500 and nothing is written.
			const register = deps.register;
			if (register !== undefined) {
				for (const siteId of new Set(batch.map((event) => event.siteId))) {
					await register.ready(siteId);
				}
			}
			const refused: Record<Refusal, number> = {
				undeclared_event: 0,
				event_name_cap: 0,
			};
			const removed: Record<Removal, number> = {
				undeclared_property: 0,
				property_type: 0,
				property_key_cap: 0,
				property_key_reserved: 0,
			};
			// Counted once the events are stored, so a write that fails counts
			// nothing.
			const notes: [string, Refusal | Removal][] = [];
			const judge = (event: NewServerEvent): NewServerEvent | null => {
				// Judge only new keys. Refusing releases the key in the same transaction.
				if (internal.has(event)) {
					internalCount++;
					return null;
				}
				const site = siteById.get(event.siteId) as Site;
				const subject = {
					type: "event" as const,
					name: event.name,
					properties: event.properties,
				};
				const verdict = deps.plans?.forSite(site.id)?.check(subject) ?? null;
				if (verdict !== null && verdict.drop !== null) {
					refused[verdict.drop]++;
					notes.push([site.id, verdict.drop]);
					return null;
				}
				let properties = event.properties;
				if (verdict !== null && verdict.remove.length > 0) {
					properties = without(properties, verdict.remove);
				}
				// The caps look at the event as the plan left it.
				const cap =
					register?.check(
						site,
						{ ...subject, properties },
						deps.plans?.declared?.(site.id) ?? null,
					) ?? null;
				if (cap !== null && cap.drop !== null) {
					refused[cap.drop]++;
					notes.push([site.id, cap.drop]);
					return null;
				}
				// A reserved key (#176) was gone before the plan and the caps
				// looked, so it is counted alone.
				const reasons: Removal[] = [
					...(reserved.has(event) ? (["property_key_reserved"] as const) : []),
					...(verdict?.reasons ?? []),
				];
				if (cap !== null && cap.remove.length > 0) {
					properties = without(properties, cap.remove);
					reasons.push("property_key_cap");
				}
				for (const reason of reasons) {
					removed[reason]++;
					notes.push([site.id, reason]);
				}
				// Admitted now, with nothing awaited since the check, so two
				// events never both take the last place under a cap.
				register?.admit(site.id, event.name, Object.keys(properties));
				return properties === event.properties
					? event
					: { ...event, properties };
			};
			const written = await deps.store.insertServerEvents(batch, now, judge);
			dropped += written.usageRefused ?? 0;
			const drops = deps.drops ?? NO_DROPS;
			for (const siteId of written.excludedSites ?? []) {
				drops.note(siteId, "actor_excluded");
				dropped++;
			}
			for (const [siteId, reason] of notes) drops.note(siteId, reason);
			return c.json(
				{
					accepted: written.inserted,
					duplicates: written.duplicates + repeated,
					dropped,
					refused: internalCount
						? { ...refused, internal: internalCount }
						: refused,
					properties_removed: removed,
				},
				202,
			);
		},
		validationHook,
	);
}
