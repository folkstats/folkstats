import { errorBodySchema } from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { type AddressWatch, MIN_EVENTS } from "../address-watch.js";
import type { AppEnv } from "../app.js";
import { createSecretBox } from "../auth/secret-box.js";
import type { MigrationStatusSource } from "../db/migration-status.js";
import { sendError } from "../errors.js";
import { FRESHNESS_STATES, stateOf } from "../freshness.js";
import { guarded } from "../query/routes.js";
import type { EventStore } from "../store/event-store.js";
import type { KeyStore } from "../store/key-store.js";
import type { SiteStore } from "../store/site-store.js";

/**
 * The routes the `doctor` command reads (#97, #185, #186). Each gives the
 * data one check needs and judges nothing. The judgement is the CLI's, which
 * is where a later feature adds its own check.
 *
 * All but one are for the `read` scope. The migrations belong to the install
 * and not to a site, so a key restricted to a site is refused there. The host
 * names and the counts of the session invariants belong to one site, and a
 * key restricted to another site gets 404. The check of the encryption key
 * concerns secrets, so it needs `manage`, and it covers every site, so a key
 * restricted to one site is refused.
 *
 * No route returns text a visitor wrote. The migrations and the invariants
 * are numbers. The host names in the answer are the site's own, which the
 * caller gave, and the statement looks up exactly those and never lists the
 * host names of events. The check of the encryption key answers a yes or no
 * for each sealed value, and never a key, a secret, a nonce, a tag or
 * anything derived from one.
 */

const requestIdHeader = z.object({
	"x-request-id": z.string().describe("Made by the server for each request."),
});

const errorResponse = (description: string) => ({
	description,
	content: { "application/json": { schema: errorBodySchema } },
	headers: requestIdHeader,
});

const ACCESS_NOTE =
	"Needs the owner's session, or an API key with the `read` scope in `Authorization: Bearer`.";

const oneAddressRoute = createRoute({
	method: "get",
	path: "/doctor/one-address",
	summary: "Whether nearly all recent traffic came from one address",
	description: `The answering process checks up to 200 observations across all sites from the last ten minutes. Below 50 it reports insufficient. At 95 percent or more from one address it reports raised, otherwise clear. A missing watch reports unavailable. No addresses, hashes or counts are returned. ${ACCESS_NOTE} A key restricted to one site is refused.`,
	responses: {
		200: {
			description: "The warning state at the time of this request.",
			content: {
				"application/json": {
					schema: z.object({
						status: z.enum(["raised", "clear", "insufficient", "unavailable"]),
					}),
				},
			},
			headers: requestIdHeader,
		},
		401: errorResponse("No live owner session or API key."),
		403: errorResponse("Requires read access to every site."),
		500: errorResponse("An unexpected error."),
	},
});

const migrationsSchema = z
	.object({
		server_latest: z
			.number()
			.int()
			.describe("The number of the latest migration file this server carries."),
		database_latest: z
			.number()
			.int()
			.nullable()
			.describe(
				"The number of the latest migration the database has applied, or null when it has applied none. Null is not zero.",
			),
		missing: z
			.array(z.number().int())
			.describe(
				"Numbers of migrations this server carries and the database has not applied.",
			),
		unknown: z
			.array(z.number().int())
			.describe(
				"Numbers of migrations the database has applied and this server does not carry, which means it was migrated by a newer version.",
			),
	})
	.meta({ id: "MigrationStatus" });

export const migrationsRoute = createRoute({
	method: "get",
	path: "/migrations",
	summary: "Which migrations the database has and which the server carries",
	description: `The latest migration number the database has applied and the latest one this server carries, and the numbers on which the two lists differ. A separate migration step runs before startup. The server requires matching migration numbers and names before it listens. This route compares numbers only and can show a later database switch or a change to the recorded numbers. ${ACCESS_NOTE} A key restricted to one site is refused, because the migrations belong to the install. It answers 500 when the database does not answer.`,
	responses: {
		200: {
			description: "The numbers.",
			content: { "application/json": { schema: migrationsSchema } },
			headers: requestIdHeader,
		},
		401: errorResponse(
			"No live session of the owner and no live API key. Sign in first, or send a key.",
		),
		403: errorResponse(
			"Signed in with the cookie but the CSRF token is wrong, or an API key without the `read` scope, or a key restricted to one site.",
		),
		500: errorResponse(
			"An unexpected error, such as a database that does not answer. Every route can answer this.",
		),
	},
});

const hostnameSchema = z
	.object({
		hostname: z
			.string()
			.describe(
				"One of the site's own host names, exactly as the site holds it.",
			),
		state: z
			.enum(FRESHNESS_STATES)
			.describe(
				"`fresh` when the latest browser event is no older than the site's `stale_after_minutes`, `stale` when it is older, `never` when no browser event with this host name is stored.",
			),
		last_event_at: z.iso
			.datetime()
			.nullable()
			.describe(
				"The time of the latest browser event with this host name, or null. Server events, test events and retained declared crawler events do not count.",
			),
		age_seconds: z
			.number()
			.int()
			.nullable()
			.describe(
				"Whole seconds from that event to `as_of`, never negative, or null when there is no event. Null means unknown and is not zero.",
			),
	})
	.meta({ id: "HostnameFreshness" });

const hostnamesSchema = z
	.object({
		site_id: z.uuid(),
		as_of: z.iso
			.datetime()
			.describe("The server's clock when the ages were worked out."),
		stale_after_minutes: z
			.number()
			.int()
			.describe("The site's setting, or the default of 2880."),
		hostnames: z
			.array(hostnameSchema)
			.describe(
				"One entry for each host name of the site, in the site's order.",
			),
	})
	.meta({ id: "HostnameFreshnessAnswer" });

const idParamSchema = z.object({
	id: z.uuid().describe("The site's id, a UUID made by the database."),
});

export const hostnamesRoute = createRoute({
	method: "get",
	path: "/sites/{id}/hostnames",
	summary: "The latest browser event of each host name of one site",
	description: `For each host name the site holds, the time of its latest browser event and how old that is. Only the site's own host names are looked up, so an event that carries another host name is not listed. A browser event is one the tracker or \`POST /api/event\` sent, excluding test events and retained declared crawler events. Server events never count. A host name that never had one says \`never\` and an age of null. A host name that went quiet is found by reading the site's events from the newest down, which has no index of its own, so the read runs under the query time limit and answers 504 \`query_timeout\` when it cannot see in time. ${ACCESS_NOTE} A key restricted to another site gets 404. An archived site can be read.`,
	request: { params: idParamSchema },
	responses: {
		200: {
			description: "One entry for each host name.",
			content: { "application/json": { schema: hostnamesSchema } },
			headers: requestIdHeader,
		},
		400: errorResponse(
			"The id is not a UUID. `fields` names schema fields only.",
		),
		401: errorResponse(
			"No live session of the owner and no live API key. Sign in first, or send a key.",
		),
		403: errorResponse(
			"Signed in with the cookie but the CSRF token is wrong, or an API key without the `read` scope.",
		),
		404: errorResponse(
			"No site has this id, or an API key restricted to another site asked for it.",
		),
		500: errorResponse("An unexpected error. Every route can answer this."),
		503: errorResponse(
			"Every connection the query routes may use is in use. Nothing was read. Try again in a moment.",
		),
		504: errorResponse(
			"The read ran past its time limit and was stopped. The host names could not be seen.",
		),
	},
});

const count = (description: string) =>
	z.number().int().min(0).describe(description);

const invariantsSchema = z
	.object({
		site_id: z.uuid(),
		as_of: z.iso
			.datetime()
			.describe("The server's clock when the rows were counted."),
		sessions: count(
			"How many session rows the site has, all of them, counted in the same statement as the four below. 0 means there was nothing to look at, which is not a pass.",
		),
		event_visitor_mismatch: count(
			"Events of the site that name a session of the site whose visitor id is another than the event's.",
		),
		event_outside_session: count(
			"Events of the site whose time lies before their session's start or after its last activity.",
		),
		event_without_session: count(
			"Events of the site that name a session the site holds no row for. An event that names another site's session is counted here, because a session matches an event only on the same site.",
		),
		session_without_events: count(
			"Session rows of the site that no event of the site names.",
		),
	})
	.meta({ id: "SessionInvariants" });

export const invariantsRoute = createRoute({
	method: "get",
	path: "/sites/{id}/invariants",
	summary: "How many rows of one site break the session invariants",
	description: `Counts the rows of one site that break each of the four things the reports that count visitors from session rows rely on. An event carries the visitor id of its session, an event's time lies from its session's start to its last activity, an event that names a session has that session's row, and a session row has at least one event. Only events that name a session are read, so a server event, which names none, is never counted. A session matches an event only on the same site. Every count is 0 on an install that only ingest wrote to. Rows restored from a backup, imported or changed by hand can break them. The count reads every event of the site that names a session and every session row of the site, in one statement, so it runs under the query time limit and answers 504 \`query_timeout\` when it cannot see in time. ${ACCESS_NOTE} A key restricted to another site gets 404. An archived site can be read.`,
	request: { params: idParamSchema },
	responses: {
		200: {
			description: "The four counts and the number of sessions.",
			content: { "application/json": { schema: invariantsSchema } },
			headers: requestIdHeader,
		},
		400: errorResponse(
			"The id is not a UUID. `fields` names schema fields only.",
		),
		401: errorResponse(
			"No live session of the owner and no live API key. Sign in first, or send a key.",
		),
		403: errorResponse(
			"Signed in with the cookie but the CSRF token is wrong, or an API key without the `read` scope.",
		),
		404: errorResponse(
			"No site has this id, or an API key restricted to another site asked for it.",
		),
		500: errorResponse("An unexpected error. Every route can answer this."),
		503: errorResponse(
			"Every connection the query routes may use is in use. Nothing was read. Try again in a moment.",
		),
		504: errorResponse(
			"The count ran past its time limit and was stopped. The rows could not be seen, which is not a count of 0.",
		),
	},
});

const sealedSiteSchema = z
	.object({
		site_id: z.uuid(),
		slug: z.string().describe("The site's slug."),
		current_opens: z
			.boolean()
			.describe(
				"Whether the key in the environment opens the site's current identify secret.",
			),
		previous_opens: z
			.boolean()
			.nullable()
			.describe(
				"Whether it opens the previous identify secret, which checks a proof for 24 hours after a rotation. Null when the site has no previous secret, or its 24 hours are over.",
			),
	})
	.meta({ id: "SealedSiteSecrets" });

const keyCheckSchema = z
	.object({
		sealed: count(
			"How many sealed values the server tried to open, current and previous. 0 means there was nothing to look at, which is not a pass.",
		),
		sites: z
			.array(sealedSiteSchema)
			.describe(
				"One entry for each site that holds an identify secret, archived or not, in the order of the slugs.",
			),
	})
	.meta({ id: "EncryptionKeyCheck" });

export const keyCheckRoute = createRoute({
	method: "get",
	path: "/identify-secrets/check",
	summary: "Whether the encryption key opens every sealed identify secret",
	description:
		"Tries to open every stored identify secret, the current one of each site and the previous one while it still checks a proof, with `METRICS_ENCRYPTION_KEY` as the server has it now, and says for each whether it opened. A value sealed under another key, under a key version this server does not know, or copied from another site's row does not open, and a proof made with that secret fails to check. The answer never holds a key, a secret, a nonce, a tag or anything derived from one. Nothing is written. Needs the owner's session, or an API key with the `manage` scope in `Authorization: Bearer`, because it concerns secrets. A key restricted to one site is refused, because the check covers every site. It answers 500 when the database does not answer.",
	responses: {
		200: {
			description: "A yes or no for each sealed value.",
			content: { "application/json": { schema: keyCheckSchema } },
			headers: requestIdHeader,
		},
		401: errorResponse(
			"No live session of the owner and no live API key. Sign in first, or send a key.",
		),
		403: errorResponse(
			"Signed in with the cookie but the CSRF token is wrong, or an API key without the `manage` scope, or a key restricted to one site.",
		),
		500: errorResponse(
			"An unexpected error, such as a database that does not answer. Every route can answer this.",
		),
	},
});

export interface DoctorDeps {
	addressState?: AddressWatch["state"];
	sites: SiteStore;
	store: EventStore;
	migrations: MigrationStatusSource;
	keys: Pick<KeyStore, "listIdentifySecrets">;
	/** METRICS_ENCRYPTION_KEY, which the check of #186 opens the secrets with. */
	encryptionKey: string;
	now: () => Date;
}

export function mountDoctorRoutes(v1: OpenAPIHono<AppEnv>, deps: DoctorDeps) {
	// Checked at boot, so a bad key stops the server and not a request.
	const box = createSecretBox(deps.encryptionKey);
	v1.openapi(oneAddressRoute, (c) => {
		c.header("cache-control", "no-store");
		const state = deps.addressState?.();
		if (!state) return c.json({ status: "unavailable" as const }, 200);
		if (state.looked < MIN_EVENTS)
			return c.json({ status: "insufficient" as const }, 200);
		return c.json(
			{ status: state.raised ? ("raised" as const) : ("clear" as const) },
			200,
		);
	});
	v1.openapi(migrationsRoute, async (c) => {
		const applied = new Set(await deps.migrations.applied());
		const carried = new Set(deps.migrations.carried);
		const missing = [...carried].filter((n) => !applied.has(n));
		const unknown = [...applied].filter((n) => !carried.has(n));
		const ascending = (a: number, b: number) => a - b;
		return c.json(
			{
				server_latest: Math.max(0, ...carried),
				database_latest: applied.size === 0 ? null : Math.max(...applied),
				missing: missing.sort(ascending),
				unknown: unknown.sort(ascending),
			},
			200,
		);
	});

	mountHostActivity(v1, deps);
	v1.openapi(invariantsRoute, async (c) => {
		const site = await deps.sites.get(c.req.valid("param").id);
		if (site === null) return sendError(c, "not_found");
		const answer = await guarded(c, async () => {
			const found = await deps.store.sessionInvariants({ siteId: site.id });
			return {
				site_id: site.id,
				as_of: deps.now().toISOString(),
				sessions: found.sessions,
				event_visitor_mismatch: found.eventVisitorMismatch,
				event_outside_session: found.eventOutsideSession,
				event_without_session: found.eventWithoutSession,
				session_without_events: found.sessionWithoutEvents,
			};
		});
		if (answer instanceof Response) return answer as never;
		return c.json(answer, 200);
	});

	v1.openapi(keyCheckRoute, async (c) => {
		const found = await deps.keys.listIdentifySecrets(deps.now());
		let sealed = 0;
		// Only whether each value opens is kept. The text it opens to is
		// dropped here and goes nowhere.
		const opens = (value: Parameters<typeof box.open>[0], siteId: string) => {
			sealed += 1;
			return box.open(value, siteId) !== null;
		};
		const sites = found.map((site) => ({
			site_id: site.siteId,
			slug: site.slug,
			current_opens: opens(site.current, site.siteId),
			previous_opens:
				site.previous === null ? null : opens(site.previous, site.siteId),
		}));
		return c.json({ sealed, sites }, 200);
	});
}

export function mountHostActivity(
	v1: OpenAPIHono<AppEnv>,
	deps: Pick<DoctorDeps, "sites" | "store" | "now">,
) {
	v1.openapi(hostnamesRoute, async (c) => {
		const site = await deps.sites.get(c.req.valid("param").id);
		if (site === null) return sendError(c, "not_found");
		const now = deps.now();
		const answer = await guarded(c, async () => {
			const found = await deps.store.hostnameActivity({
				siteId: site.id,
				hostnames: site.hostnames,
			});
			return {
				site_id: site.id,
				as_of: now.toISOString(),
				stale_after_minutes: site.settings.stale_after_minutes,
				hostnames: found.map((row) => ({
					hostname: row.hostname,
					state: stateOf(
						row.lastBrowserEventAt,
						now,
						site.settings.stale_after_minutes,
					),
					last_event_at: row.lastBrowserEventAt?.toISOString() ?? null,
					age_seconds:
						row.lastBrowserEventAt === null
							? null
							: Math.max(
									0,
									Math.floor(
										(now.getTime() - row.lastBrowserEventAt.getTime()) / 1000,
									),
								),
				})),
			};
		});
		if (answer instanceof Response) return answer as never;
		return c.json(answer, 200);
	});
}
