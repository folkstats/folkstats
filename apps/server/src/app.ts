import { randomUUID } from "node:crypto";
import { errorBodySchema, eventSchema } from "@folkstats/core";
import type { HttpBindings } from "@hono/node-server";
import { RESPONSE_ALREADY_SENT } from "@hono/node-server/utils/response";
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { routePath } from "hono/route";
import { createExcludedCounter, type ExcludedCounter } from "./address.js";
import { isOpenDashboardPath, SIGN_IN_PAGE } from "./auth/dashboard-paths.js";
import { createHostCheck, needsHostCheck } from "./auth/host.js";
import { mountKeyRoutes } from "./auth/key-routes.js";
import { createKeyUseWriter, type KeyUseWriter } from "./auth/key-use.js";
import type { Access } from "./auth/keys.js";
import type { AuthLimits } from "./auth/rate-limit.js";
import {
	authGate,
	isSignedV1,
	mountAuthRoutes,
	sessionOf,
} from "./auth/routes.js";
import { createSecretBox } from "./auth/secret-box.js";
import type { BotCountSink } from "./bots/counter.js";
import type { TrustedProxies } from "./client-address.js";
import { corsHeadersFor, PREFLIGHT_HEADERS } from "./cors.js";
import type { MigrationStatusSource } from "./db/migration-status.js";
import { mountDoctorRoutes } from "./doctor/routes.js";
import { type DropSink, NO_DROPS } from "./drops.js";
import type { RunDigest } from "./email/digest.js";
import { mountEmailRoutes } from "./email/routes.js";
import type { PgEmailSetup } from "./email/setup.js";
import { mountSilence } from "./email/silence-routes.js";
import { failedFields, sendError, sendValidationFailure } from "./errors.js";
import type { EventSink } from "./event-buffer.js";
import { createForwarder, upstreamPath } from "./forward.js";
import {
	createIdentifier,
	type Identifier,
	trackPendingLinks,
} from "./identify.js";
import { mountIdentifyRoutes } from "./identify-route.js";
import { createIdentityLinker } from "./identity-links.js";
import { mountIdsRoute } from "./ids-route.js";
import { ingest, type TrackingPlans } from "./ingest.js";
import { createIngestLimiter, type IngestLimiter } from "./ingest-limits.js";
import { type JobRouteDeps, mountJobRoutes } from "./jobs/routes.js";
import {
	createLateResolution,
	mountLateResolutionRoutes,
} from "./late-resolution.js";
import { describeError, type Logger, safeMethod } from "./log.js";
import { createNameRegister, type NameRegister } from "./name-register.js";
import { mountPageRequestRoutes } from "./page-requests.js";
import { Persistence } from "./persistence.js";
import { mountPolar } from "./polar/routes.js";
import { cursorKey } from "./query/cursor.js";
import { journeyCursorKey } from "./query/journey-cursor.js";
import { revenueRowsCursorKey } from "./query/revenue-cursor.js";
import { mountRevenueQueryRoutes } from "./query/revenue-routes.js";
import { mountQueryRoutes } from "./query/routes.js";
import { mountRevenueRoutes } from "./revenue.js";
import { SEARCH_OAUTH_CALLBACK } from "./search-console/oauth-config.js";
import { mountSearchReport } from "./search-console/report.js";
import { mountSearchConsole } from "./search-console/routes.js";
import { mountServerEventRoutes } from "./server-events.js";
import { mountActorRights } from "./sites/actor-rights.js";
import { mountBotRoutes } from "./sites/bots-routes.js";
import { mountDailySalesRoutes } from "./sites/daily-sales.js";
import { mountDropRoutes } from "./sites/drops-routes.js";
import { mountFunnelRoutes } from "./sites/funnel-routes.js";
import { mountHistoryRoutes } from "./sites/history-routes.js";
import { mountMarkerRoutes } from "./sites/markers.js";
import { mountPrivacyNotice } from "./sites/privacy-notice.js";
import { mountPruneTraits } from "./sites/prune-traits.js";
import { mountSiteRoutes } from "./sites/routes.js";
import { mountSummaryRoutes } from "./sites/summary-routes.js";
import { mountTrackingPlanRoutes } from "./sites/tracking-plan-routes.js";
import { mountOverrides } from "./sites/traffic-override.js";
import { mountTrafficRoutes } from "./sites/traffic-routes.js";
import type { BotCountStore } from "./store/bot-count-store.js";
import type { DailySalesPools } from "./store/daily-sales.js";
import type { DropStore } from "./store/drop-store.js";
import type { EventStore } from "./store/event-store.js";
import type { HistoryStore } from "./store/history-store.js";
import type { KeyStore } from "./store/key-store.js";
import type { OwnerSession, OwnerStore } from "./store/owner-store.js";
import type { FunnelStore } from "./store/pg-funnel-store.js";
import { actorHasher } from "./store/pg-objections.js";
import type {
	LateResolutionStore,
	RevenueStore,
} from "./store/revenue-store.js";
import type { SiteStore } from "./store/site-store.js";
import {
	NO_STRIPE_LINKS,
	type StripeLinkStore,
} from "./store/stripe-link-store.js";
import {
	NO_STRIPE_SECRETS,
	type StripeSecretStore,
} from "./store/stripe-secret-store.js";
import type { TrackingPlanStore } from "./store/tracking-plan-store.js";
import type { TrafficCountStore } from "./store/traffic-count-store.js";
import type { BodySlots } from "./stripe/body-slots.js";
import { mountStripeConnectRoutes } from "./stripe/connect-routes.js";
import {
	createStripeFailureWriter,
	type StripeFailureWriter,
} from "./stripe/failure-writer.js";
import { STRIPE_HANDLERS, type StripeHandlers } from "./stripe/handlers.js";
import { mountStripeWebhook } from "./stripe/webhook.js";
import type { TestEventSink } from "./test-event-marks.js";
import type { TrafficCountSink } from "./traffic/counter.js";
import { createTraitRecorder } from "./traits.js";
import type { VisitorResolver } from "./visitors.js";

/**
 * The server answers these itself, and none of them is ever passed to the
 * dashboard. `/health`, `/api/event` and the routes under `/v1` are defined
 * with zod schemas and are in the OpenAPI document. `/script.js` serves a
 * file. Any other method or path under these prefixes answers 404.
 */
export const RESERVED_PREFIXES = ["/v1", "/api/event", "/script.js", "/health"];

export interface Probes {
	database: () => Promise<boolean>;
	dashboard: () => Promise<boolean>;
}

/** What a route handler can read from the context. */
export type AppEnv = {
	Bindings: HttpBindings;
	Variables: {
		/** Made by the server for each request. Never taken from the client. */
		requestId: string;
		/** A fixed route name, set where the pattern says nothing useful. */
		route?: string;
		/** True when the forwarder wrote the answer itself. */
		forwarded?: boolean;
		errorInfo?: ReturnType<typeof describeError>;
		/** The owner's live session, set by the gate on /v1 (#47). */
		session?: OwnerSession;
		/** Who the gate let through, the owner or an API key (#55). */
		access?: Access;
	};
};

export type App = OpenAPIHono<AppEnv>;

export interface AppOptions {
	countryMonth?: string;
	dashboardOrigin: string;
	probes: Probes;
	version: string;
	commit: string;
	startedAt: Date;
	logger: Logger;
	/** Every read and write of event data goes through this. */
	store: EventStore;
	/**
	 * What the query routes read through. In the server it is a store on a
	 * pool of its own, so a busy query never takes a connection from ingest.
	 * Defaults to `store`.
	 */
	queryStore?: EventStore;
	/**
	 * Where an accepted event goes. In the server this is the write buffer, so
	 * the endpoint answers before the database is touched.
	 */
	sink: EventSink;
	/**
	 * Counts the events dropped on an excluded path (#32). The server passes
	 * one so it can report the count. Without one the app makes its own.
	 */
	excluded?: ExcludedCounter;
	/** Every read and write of sites goes through this. Sites are not event data. */
	sites: SiteStore;
	/** Works out the visitor and the session of an accepted event. */
	visitors: VisitorResolver;
	/**
	 * Where the time of a synthetic test event goes (#38). The server passes a
	 * batching writer. Without one a test event is checked and dropped.
	 */
	testMarks?: TestEventSink;
	/**
	 * The clock the query routes read for `today` and the other presets. A
	 * test passes a fixed one. Defaults to the real time.
	 */
	now?: () => Date;
	/** The owner and the owner's sessions (#47). */
	owners: OwnerStore;
	/** API keys and the sites' identify secrets (#55). */
	keys: KeyStore;
	/**
	 * The migration files the server carries and the migrations the database
	 * has applied, for `GET /v1/migrations` (#97).
	 */
	migrations: MigrationStatusSource;
	/**
	 * Writes a key's last-used time beside the request. The server passes one
	 * and drains it at shutdown. Without one the app makes its own, which logs
	 * a failed write with the app's logger.
	 */
	keyUses?: KeyUseWriter;
	/**
	 * `METRICS_ENCRYPTION_KEY`, 64 lower case hex characters. The identify
	 * secrets are sealed with it (#55).
	 */
	encryptionKey: string;
	/**
	 * The bootstrap token from the environment, which claims the install once.
	 * Without one the claim route refuses. The server always has one, because
	 * the environment check requires it.
	 */
	bootstrapToken?: string;
	/**
	 * The attempt limits of the claim and of the sign-in, for each client and
	 * for the whole install. Defaults to `AUTH_LIMITS`. A test may pass smaller.
	 */
	authLimits?: AuthLimits;
	/**
	 * `METRICS_PUBLIC_URL`. Its host and port are, with the loopback names and
	 * the compose service name, the only Host that /v1 and the dashboard
	 * answer (#164). The server always passes it.
	 */
	publicUrl?: string;
	/**
	 * The proxies whose X-Forwarded-For names the client, for the attempt
	 * limits. The server passes the list ingest uses. Defaults to none.
	 */
	trustedProxies?: TrustedProxies;
	/**
	 * The two proven ways to identify (#83), which call the identity links of
	 * #79. The server passes one built on the write buffer and keeps it for
	 * its counters. Without one the app makes its own on `store`, `visitors`
	 * and `sink`, which is asked to write first only when it can.
	 */
	identifier?: Identifier;
	/**
	 * Where every drop of ingest is counted (#66). The server passes the drop
	 * counter, which writes the counts in batches. Without one nothing is
	 * counted.
	 */
	drops?: DropSink;
	/**
	 * Where the drop routes read the stored counts (#66). Without one they
	 * read an empty store.
	 */
	dropStore?: DropStore;
	/**
	 * Where ingest counts the events of declared bots on a site set to `count`
	 * (#57). The server passes the bot counter. Without one they are still
	 * never stored, and not counted.
	 */
	botCounts?: BotCountSink;
	/**
	 * Where the bots route reads the stored counts (#57). Without one it reads
	 * an empty store.
	 */
	botCountStore?: BotCountStore;
	/**
	 * Where ingest counts the events that a traffic rule marks `internal`
	 * (#114). The server passes the traffic counter. Without one they are
	 * still never stored, and not counted.
	 */
	trafficCounts?: TrafficCountSink;
	/**
	 * Where the traffic rules route reads the stored counts (#114). Without one
	 * it reads an empty store.
	 */
	trafficCountStore?: TrafficCountStore;
	/**
	 * The limits on rate of ingest (#66). Without one the app makes one with
	 * the defaults when it starts. A test passes smaller limits.
	 */
	ingestLimiter?: IngestLimiter;
	/** How long the body of an event may take. A test passes a short one. */
	bodyTimeLimitMs?: number;
	/**
	 * The strict-mode plans ingest holds in memory (#192). The server passes
	 * the live ones, which the plan and site routes reload after a change.
	 * Without them nothing is dropped as undeclared.
	 */
	plans?: TrackingPlans;
	/**
	 * The register of names and keys that decides the caps of #180. Without
	 * one the app makes its own on `store`, for the life of the app, as it
	 * makes the limiter.
	 */
	register?: NameRegister;
	/**
	 * Where the tracking plan routes read and write the plans (#192). The
	 * server passes the Postgres store. Without one those routes answer 500.
	 */
	planStore?: TrackingPlanStore;
	funnels?: FunnelStore;
	history?: HistoryStore;
	searchConsole?: import("./store/pg-search-console.js").SearchOptions;
	/** Local Polar connections and verified delivery health. */
	polar?: import("pg").Pool;
	dailySales?: DailySalesPools;
	markers?: import("./store/markers.js").MarkerPools;
	/**
	 * Where `POST /v1/revenue` writes (#14). The server passes the Postgres
	 * store. Without one that route answers 500.
	 */
	revenue?: RevenueStore;
	/**
	 * Where late resolution (#24) resolves money again and counts its states.
	 * The server passes the Postgres revenue store. Without one the states and
	 * recompute routes answer 500, and a link resolves nothing again.
	 */
	lateResolution?: LateResolutionStore;
	/**
	 * The background jobs the health route reports (#63). The schedules the
	 * code declares, the table they run on, and whether this process runs
	 * them. Without it that route answers 500.
	 */
	jobs?: Omit<JobRouteDeps, "now">;
	email?: PgEmailSetup;
	digest?: RunDigest;
	silence?: import("pg").Pool;
	/**
	 * The signing secrets of the Stripe webhook (#29). The server passes the
	 * Postgres store. Without one no site has a secret, so every delivery is
	 * refused.
	 */
	stripeSecrets?: StripeSecretStore;
	/**
	 * Writes the time of a failed Stripe signature beside the answer (review
	 * of #42). The server passes one and drains it at shutdown. Without one
	 * the app makes its own on `stripeSecrets`, which logs a failed write
	 * with the app's logger.
	 */
	stripeFailures?: StripeFailureWriter;
	/**
	 * The handlers of verified Stripe events by type. Defaults to
	 * `STRIPE_HANDLERS` (#36). A test passes its own.
	 */
	stripeHandlers?: StripeHandlers;
	/**
	 * What subscriptions' checkouts said (#264). The server passes the
	 * Postgres store. Without one nothing is kept and nothing is found.
	 */
	stripeLinks?: StripeLinkStore;
	/**
	 * The slots for bodies in flight of the Stripe webhook (#29). Without
	 * them the app makes its own with the default caps when it starts. A test
	 * passes its own to look at them.
	 */
	stripeBodySlots?: BodySlots;
	/** The text of the tracker, served at `/script.js`. Built by packages/web. */
	script: string;
	/**
	 * Registers routes before the catch-all that forwards to the dashboard.
	 * A test uses it for a route that exists only in the test. A route
	 * registered after the catch-all would never be reached.
	 */
	mount?: (app: App) => void;
}

export function isReserved(path: string): boolean {
	const end = path.search(/[?#]/);
	const pathname = end === -1 ? path : path.slice(0, end);
	return RESERVED_PREFIXES.some(
		(prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
	);
}

/**
 * How long each probe may take. The database gets twice the dashboard's time,
 * because a database with one core that runs a few reads answers even
 * `select 1` late, and a late answer is a busy database and not a dead one
 * (#157). A database that does not answer at all still turns /health to 503
 * after four seconds. The two run at once, so /health answers within four.
 */
const DATABASE_PROBE_TIMEOUT_MS = 4_000;
const DASHBOARD_PROBE_TIMEOUT_MS = 2_000;

/** A probe that throws, hangs or answers anything but true counts as down. */
async function isUp(
	probe: () => Promise<boolean>,
	limitMs: number,
): Promise<boolean> {
	let timer: NodeJS.Timeout | undefined;
	try {
		const timeout = new Promise<boolean>((resolve) => {
			timer = setTimeout(() => resolve(false), limitMs);
		});
		return (await Promise.race([probe(), timeout])) === true;
	} catch {
		return false;
	} finally {
		clearTimeout(timer);
	}
}

const requestIdHeader = {
	"x-request-id": z.string().describe("Made by the server for each request."),
};

const healthSchema = z.object({
	status: z.enum(["ok", "degraded"]),
	version: z.string(),
	commit: z.string(),
	startedAt: z.iso.datetime(),
	database: z.boolean(),
	dashboard: z.boolean(),
});

export const healthRoute = createRoute({
	method: "get",
	path: "/health",
	summary: "Health of the server, its database and the dashboard",
	responses: {
		200: {
			description: "The server, the database and the dashboard all answer.",
			content: { "application/json": { schema: healthSchema } },
			headers: z.object(requestIdHeader),
		},
		503: {
			description: "The database or the dashboard does not answer.",
			content: { "application/json": { schema: healthSchema } },
			headers: z.object(requestIdHeader),
		},
		500: {
			description: "An unexpected error. Every route can answer this.",
			content: { "application/json": { schema: errorBodySchema } },
			headers: z.object(requestIdHeader),
		},
	},
});

export const eventRoute = createRoute({
	method: "post",
	path: "/api/event",
	summary: "Receive one event",
	description:
		"Privacy counts daily IDs internally. Privacy drops identifies, unknown fields, unsafe paths and undeclared events or properties. It keeps no URL parameters or referrer hostname. Public resource codes require a current declaration. An excluded account or active persistent visitor is dropped and counted as actor_excluded. The public endpoint the tracker script calls. The body is JSON text, sent as `text/plain` (which a browser sends across origins with no preflight, even when the page is going away) or as `application/json`, and is read up to 8192 bytes and for at most 5 seconds. A valid event for a site that exists and is not archived is accepted into a buffer in memory with its site, its type, its name, its properties, the time the server received it, a visitor id and a session, and is written to the database within about a second. By default the visitor id is a keyed hash that is computed from the site, the client address and the user agent and then dropped, so neither the address nor the agent is stored. Extended persistent sites may instead set a Secure, HttpOnly, SameSite=Lax host cookie on an accepted same-origin HTTPS tracker request. This requires an explicit grant unless require_consent is false. A consent control can promote a provisional page or withdraw the cookie. The cookie never goes in the body. A time in the body is ignored and unknown keys are dropped. The page address is cleaned for its site and only its host, its path, the allowed query parameters and whether a click id was present are stored. The fragment, the rest of the query, a user name, a port and path parameters are dropped. The referrer is cleaned and is not stored yet. An event is dropped when its page is on a host name that is not on the site's list (which stops accidents and is not authentication, as anyone can send any host name), when it is on a path the site excludes, and when the site or the client address has sent more than the site's limits on rate allow. Every drop is counted by site, day and reason, and `GET /v1/sites/{id}/drops` and `GET /v1/drops` read the counts. The answer is 202 with an empty body in every case, including a malformed body, a wrong content type, a body over a cap or too slow, a site key that does not exist, an archived site and a drop for any reason, and it never reflects input or says why. A body that is too slow or over the cap also closes its connection. A request whose `Origin` host is on the host name list of a site that is not archived also gets `Access-Control-Allow-Origin` and `Vary: Origin`. That is not a filter on what is stored.",
	request: {
		body: {
			required: false,
			description:
				"One event. The schema is shown here as `text/plain` because that is how the script sends it, and `application/json` is read the same way. A page view needs `url`. An event needs `name`. An identify needs `user_id` and a `proof` made by the site's backend (#83). It is not stored as an event, links the sender's open session only when the proof checks, and is otherwise dropped and counted by its reason. Nothing in the answer depends on whether the body is valid.",
			content: { "text/plain": { schema: eventSchema } },
		},
	},
	responses: {
		202: {
			description: "Always. The body is empty.",
			headers: z.object({
				...requestIdHeader,
				"access-control-allow-origin": z
					.string()
					.optional()
					.describe(
						"Only when the request's Origin host is on a site's host name list.",
					),
				vary: z
					.string()
					.optional()
					.describe("`Origin`, with the header above."),
				connection: z
					.string()
					.optional()
					.describe(
						"`close` when the body did not arrive within the time limit or was over the cap of 8192 bytes.",
					),
			}),
		},
	},
});

export const eventPreflightRoute = createRoute({
	method: "options",
	path: "/api/event",
	summary:
		"Answer the preflight of a cross-origin request to the event endpoint",
	description:
		"Answers 204 with an empty body to every request. When the `Origin` host is on the host name list of a site that is not archived, it also allows `POST` and the `content-type` header for ten minutes, and never credentials.",
	responses: {
		204: {
			description: "Always. The body is empty.",
			headers: z.object({
				...requestIdHeader,
				"access-control-allow-origin": z.string().optional(),
				"access-control-allow-methods": z.string().optional(),
				"access-control-allow-headers": z.string().optional(),
				"access-control-max-age": z.string().optional(),
				vary: z.string().optional(),
			}),
		},
	},
});

const FORWARDED = "(dashboard)";

/** The bot count store of an app that was given none. It holds nothing. */
const EMPTY_BOT_COUNTS: BotCountStore = {
	addBotCounts: async () => {},
	listBotCounts: async () => ({
		bots: [],
		days: [],
		paths: [],
		pathsComplete: true,
	}),
};

/** The traffic count store of an app that was given none. It holds nothing. */
const EMPTY_TRAFFIC_COUNTS: TrafficCountStore = {
	addTrafficCounts: async () => {},
	listTrafficCounts: async () => ({ rules: [], days: [] }),
};

/** The drop store of an app that was given none. It holds nothing. */
const EMPTY_DROPS: DropStore = {
	addDrops: async () => {},
	listDrops: async () => [],
};

/**
 * The plan store of an app that was given none. A plan it cannot keep is not
 * pretended to be kept, so every call fails and the route answers 500.
 */
const NO_PLAN_STORE: TrackingPlanStore = {
	get: () => Promise.reject(new Error("This app has no tracking plan store.")),
	replace: () =>
		Promise.reject(new Error("This app has no tracking plan store.")),
	strictRules: () =>
		Promise.reject(new Error("This app has no tracking plan store.")),
	declaredNames: () =>
		Promise.reject(new Error("This app has no tracking plan store.")),
};

/**
 * The revenue store of an app that was given none. Money it cannot keep is
 * not pretended to be kept, so every call fails and the route answers 500.
 */
const NO_JOBS: Omit<JobRouteDeps, "now"> = {
	definitions: [],
	runsHere: false,
	store: {
		ensure: () => Promise.reject(new Error("This app has no job store.")),
		claim: () => Promise.reject(new Error("This app has no job store.")),
		succeed: () => Promise.reject(new Error("This app has no job store.")),
		fail: () => Promise.reject(new Error("This app has no job store.")),
		release: () => Promise.reject(new Error("This app has no job store.")),
		list: () => Promise.reject(new Error("This app has no job store.")),
		beat: () => Promise.reject(new Error("This app has no job store.")),
		snapshot: () => Promise.reject(new Error("This app has no job store.")),
	},
};

const NO_REVENUE_STORE: RevenueStore = {
	record: () => Promise.reject(new Error("This app has no revenue store.")),
	list: () => Promise.reject(new Error("This app has no revenue store.")),
	findSubscriptionPayment: () =>
		Promise.reject(new Error("This app has no revenue store.")),
	countHeld: () => Promise.reject(new Error("This app has no revenue store.")),
	dropHeld: () => Promise.reject(new Error("This app has no revenue store.")),
	paymentTarget: () =>
		Promise.reject(new Error("This app has no revenue store.")),
	linkPayment: () =>
		Promise.reject(new Error("This app has no revenue store.")),
	paymentStored: () =>
		Promise.reject(new Error("This app has no revenue store.")),
};

const NO_LATE_RESOLUTION: LateResolutionStore = {
	afterLink: () => Promise.reject(new Error("This app has no revenue store.")),
	settleBatch: () =>
		Promise.reject(new Error("This app has no revenue store.")),
	recompute: () => Promise.reject(new Error("This app has no revenue store.")),
	countStates: () =>
		Promise.reject(new Error("This app has no revenue store.")),
};

/**
 * The most bytes of a JSON body the /v1 routes read. The largest body the
 * schemas allow is a query with 10 filters of 50 values of 512 characters.
 * Written in plain ASCII that is about 258 KB, and written with a six byte
 * escape for every character, as some JSON libraries do for text that is not
 * ASCII, it is about 1.55 MB. A site body is far smaller. Two MiB holds all
 * of them, and a body over it is not a request any client of this API sends.
 */
export const MAX_V1_BODY_BYTES = 2 * 1024 * 1024;

export function createApp(options: AppOptions): App {
	const hash = actorHasher(options.encryptionKey);
	options.store.configureObjections?.(hash);
	options.revenue?.configureObjections?.(hash);
	options.stripeLinks?.configureObjections?.(hash);
	const forward = createForwarder(options.dashboardOrigin);
	const { logger } = options;
	const excluded = options.excluded ?? createExcludedCounter(logger);
	const identifier = trackPendingLinks(
		options.identifier ?? defaultIdentifier(options),
	);
	const persistence = options.store.persistence
		? new Persistence(options.store.persistence)
		: undefined;
	const drops = options.drops ?? NO_DROPS;
	// One limiter for the life of the app, so every request meets the same
	// buckets.
	const limiter = options.ingestLimiter ?? createIngestLimiter();
	// One register for the life of the app too, which ingest and the server
	// event route share (#180).
	const register =
		options.register ?? createNameRegister({ store: options.store });
	// The one check of the traits of both identify paths (#178), written on
	// the ingest pool's store.
	const traits = createTraitRecorder({ store: options.store, drops });

	const app = new OpenAPIHono<AppEnv>({
		// A validation failure is the same answer for every route. It names the
		// fields of the schema that failed and nothing the client sent.
		defaultHook: (result, c) => {
			if (!result.success) {
				return sendValidationFailure(c, failedFields(result.error.issues));
			}
		},
	});

	// First, so that every answer below has an id, a log line and a header.
	app.use("*", async (c, next) => {
		const requestId = randomUUID();
		c.set("requestId", requestId);
		const started = performance.now();
		await next();
		const forwarded = c.get("forwarded") === true;
		// The forwarder wrote its answer to the socket and set the header itself.
		if (!forwarded) {
			c.res.headers.set("x-request-id", requestId);
			// Even a rejected return (expired session, wrong Host) can carry a code.
			if (c.req.path === SEARCH_OAUTH_CALLBACK) {
				c.res.headers.set("cache-control", "no-store");
				c.res.headers.set("referrer-policy", "no-referrer");
			}
			// Under script-src 'self' a same-origin answer could be taken as a
			// script. nosniff keeps JSON and errors from ever being one.
			c.res.headers.set("x-content-type-options", "nosniff");
		}
		const status = forwarded ? c.env.outgoing.statusCode : c.res.status;
		logger.log({
			level: status >= 500 ? "error" : "info",
			event: "request",
			request_id: requestId,
			method: safeMethod(c.req.method),
			route: c.get("route") ?? routeLabel(c),
			status,
			duration_ms: Math.round((performance.now() - started) * 10) / 10,
			...c.get("errorInfo"),
		});
	});

	// The raw request target decides, not the URL the framework rebuilt from it.
	app.use("*", async (c, next) => {
		if (upstreamPath(c.env.incoming.url) === null) {
			c.set("route", "(refused)");
			return sendError(c, "bad_request");
		}
		await next();
	});

	// A Host that DNS rebinding could point here is refused before /v1 and the
	// dashboard (#164). Ingest, the tracker and the health probe take any.
	const hostAllowed = createHostCheck(options.publicUrl);
	app.use("*", async (c, next) => {
		if (
			needsHostCheck(c.env.incoming.url as string) &&
			!hostAllowed(c.req.header("host"))
		) {
			c.set("route", "(host)");
			return sendError(c, "forbidden");
		}
		await next();
	});

	app.openapi(healthRoute, async (c) => {
		const [database, dashboard] = await Promise.all([
			isUp(options.probes.database, DATABASE_PROBE_TIMEOUT_MS),
			isUp(options.probes.dashboard, DASHBOARD_PROBE_TIMEOUT_MS),
		]);
		const body = {
			status: database && dashboard ? ("ok" as const) : ("degraded" as const),
			version: options.version,
			commit: options.commit,
			startedAt: options.startedAt.toISOString(),
			database,
			dashboard,
		};
		return database && dashboard ? c.json(body, 200) : c.json(body, 503);
	});

	// Ingest. It answers 202 with an empty body whatever happened.
	app.openapi(eventRoute, async (c) => {
		const requestId = c.get("requestId");
		const failed = (
			error: unknown,
			event:
				| "event_write_failed"
				| "site_lookup_failed"
				| "name_register_read_failed" = "event_write_failed",
		) =>
			// The class and the code only. Never the message or the body.
			logger.log({
				level: "error",
				event,
				request_id: requestId,
				...describeError(error),
			});
		let headers: Record<string, string> = {};
		try {
			const dropped = await ingest(
				c.req.raw,
				{
					sink: options.sink,
					persistence,
					respond: (cookie) => {
						headers["set-cookie"] = cookie;
						headers["cache-control"] = "private, no-store";
					},
					userExcluded: async (site, user) =>
						options.store.userExcluded?.(site, user) ?? false,
					privacyPlan: options.planStore,
					sites: options.sites,
					visitors: options.visitors,
					...(options.testMarks === undefined
						? {}
						: { testMarks: options.testMarks }),
					excluded,
					identifier,
					traits,
					drops,
					limiter,
					...(options.trustedProxies === undefined
						? {}
						: { trusted: options.trustedProxies }),
					...(options.bodyTimeLimitMs === undefined
						? {}
						: { bodyTimeLimitMs: options.bodyTimeLimitMs }),
					...(options.plans === undefined ? {} : { plans: options.plans }),
					...(options.botCounts === undefined
						? {}
						: { botCounts: options.botCounts }),
					...(options.trafficCounts === undefined
						? {}
						: { trafficCounts: options.trafficCounts }),
					register,
					siteLookupFailed: (error) => failed(error, "site_lookup_failed"),
					registerFailed: (error) => failed(error, "name_register_read_failed"),
				},
				c.env.incoming.socket.remoteAddress,
			);
			// The rest of a body that stalled or ran over the cap is not read.
			// The connection closes once the answer is sent (#66).
			if (dropped === "body_too_slow" || dropped === "body_too_large") {
				headers = { connection: "close" };
			}
		} catch (error) {
			failed(error);
		}
		try {
			headers = {
				...headers,
				...(await corsHeadersFor(c.req.header("origin"), options.sites)),
			};
		} catch (error) {
			failed(error);
		}
		return c.body(null, 202, headers);
	});

	app.openapi(eventPreflightRoute, async (c) => {
		let headers: Record<string, string> = {};
		try {
			headers = await corsHeadersFor(c.req.header("origin"), options.sites);
			if (Object.keys(headers).length > 0) {
				headers = { ...headers, ...PREFLIGHT_HEADERS };
			}
		} catch (error) {
			logger.log({
				level: "error",
				event: "event_write_failed",
				request_id: c.get("requestId"),
				...describeError(error),
			});
		}
		return c.body(null, 204, headers);
	});

	// The ids of a page (#54), on the event endpoint's path.
	mountIdsRoute(app, {
		excluded: async (site, session) =>
			options.store.sessionExcluded?.(site, session) ?? false,
		persistence,
		sites: options.sites,
		visitors: options.visitors,
		limiter,
		drops,
		...(options.trustedProxies === undefined
			? {}
			: { trusted: options.trustedProxies }),
		hostAllowed,
		// The clock ingest uses, so the question looks at the day's salt its
		// sessions were made with. Sessions follow the real clock.
		now: () => new Date(),
	});

	// The tracker. A static file, so it is not a documented route.
	app.get("/script.js", (c) =>
		c.body(options.script, 200, {
			"content-type": "text/javascript; charset=utf-8",
			"x-content-type-options": "nosniff",
		}),
	);

	// The management and query API. Its routes are added here, each defined
	// with zod schemas. An unknown path under it answers 404 below.
	const v1 = new OpenAPIHono<AppEnv>();
	// A body over the cap is read no further and answers 400 `bad_request`.
	// Each signed webhook reads the original bytes with its own cap.
	const v1BodyLimit = bodyLimit({
		maxSize: MAX_V1_BODY_BYTES,
		onError: (c) => sendError(c, "bad_request"),
	});
	v1.use("*", async (c, next) => {
		if (isSignedV1(c.req.method, c.req.path)) return await next();
		return await v1BodyLimit(c, next);
	});
	const now = options.now ?? (() => new Date());
	const auth = {
		owners: options.owners,
		keys: options.keys,
		keyUses:
			options.keyUses ??
			createKeyUseWriter({ keys: options.keys, logger: options.logger }),
		...(options.bootstrapToken === undefined
			? {}
			: { bootstrapToken: options.bootstrapToken }),
		...(options.authLimits === undefined ? {} : { limits: options.authLimits }),
		...(options.trustedProxies === undefined
			? {}
			: { trusted: options.trustedProxies }),
		// Sessions follow the real clock, not the query routes' one.
		now: () => new Date(),
	};
	// Every route below needs the owner's session or an API key, except the
	// claim and the sign-in. There is no switch that turns this off (#47, #55).
	v1.use("*", authGate(auth));
	mountAuthRoutes(v1, auth);
	// The summary comes before the routes of one site, so that the word
	// `summary` is never read as a site id.
	mountSummaryRoutes(v1, {
		sites: options.sites,
		store: options.queryStore ?? options.store,
		now,
	});
	mountSiteRoutes(v1, options.sites, options.plans);
	mountPrivacyNotice(
		v1,
		options.sites,
		options.queryStore ?? options.store,
		now,
		() => options.drops?.health?.()?.complete === true,
		Boolean(options.countryMonth),
	);
	mountFunnelRoutes(
		v1,
		options.sites,
		options.funnels,
		options.planStore ?? NO_PLAN_STORE,
	);
	mountHistoryRoutes(v1, options.history);
	mountSearchReport(
		v1,
		options.searchConsole?.pool,
		options.queryStore ?? options.store,
		now,
	);
	mountSearchConsole(
		v1,
		options.searchConsole,
		options.encryptionKey,
		now,
		options.publicUrl,
	);
	mountDailySalesRoutes(v1, options.dailySales, now);
	mountMarkerRoutes(v1, options.markers, now);
	// The tracking plan of one site (#192).
	mountTrackingPlanRoutes(v1, {
		sites: options.sites,
		store: options.planStore ?? NO_PLAN_STORE,
		plans: options.plans,
	});
	// The data the `doctor` command's checks read (#97, #185, #186).
	mountDoctorRoutes(v1, {
		...(options.visitors.addressState && {
			addressState: options.visitors.addressState,
		}),
		sites: options.sites,
		store: options.queryStore ?? options.store,
		migrations: options.migrations,
		keys: options.keys,
		encryptionKey: options.encryptionKey,
		now,
	});
	mountKeyRoutes(v1, {
		keys: options.keys,
		sites: options.sites,
		encryptionKey: options.encryptionKey,
		now: auth.now,
	});
	mountQueryRoutes(v1, {
		...(options.funnels && { funnels: options.funnels }),
		...(options.countryMonth && { countryMonth: options.countryMonth }),
		sites: options.sites,
		store: options.queryStore ?? options.store,
		now,
		oldestPending(siteId) {
			const event = options.sink.oldestPending?.(siteId) ?? null;
			const link = identifier.oldestPending(siteId);
			if (event === null) return link;
			return link === null || event < link ? event : link;
		},
		cursorKey: cursorKey(options.encryptionKey),
		journeyCursorKey: journeyCursorKey(options.encryptionKey),
		plans: options.planStore ?? NO_PLAN_STORE,
	});
	// The revenue reports (#65), through the query pool like the query API.
	mountRevenueQueryRoutes(v1, {
		sites: options.sites,
		store: options.queryStore ?? options.store,
		now,
		rowsCursorKey: revenueRowsCursorKey(options.encryptionKey),
	});
	// Written on the ingest pool's store, never the query pool's.
	mountServerEventRoutes(v1, {
		store: options.store,
		sites: options.sites,
		excluded,
		now,
		register,
		...(options.plans === undefined ? {} : { plans: options.plans }),
		drops,
	});
	// What ingest dropped, by site, day and reason (#66).
	mountDropRoutes(v1, {
		sites: options.sites,
		drops: options.dropStore ?? EMPTY_DROPS,
		now: () => new Date(),
		health: () => options.drops?.health?.() ?? null,
	});
	// What ingest counted of declared bots, by site, day, bot and path (#57).
	mountBotRoutes(v1, {
		sites: options.sites,
		bots: options.botCountStore ?? EMPTY_BOT_COUNTS,
		now: () => new Date(),
		health: () => options.botCounts?.health?.() ?? null,
	});
	// Page requests a site's server reports (#89). The same checks as
	// `/api/event`, into the same buffer, with the same limiter and register.
	mountPageRequestRoutes(v1, {
		...(options.trustedProxies === undefined
			? {}
			: { trusted: options.trustedProxies }),
		sink: options.sink,
		sites: options.sites,
		visitors: options.visitors,
		excluded,
		drops,
		limiter,
		...(options.plans === undefined ? {} : { plans: options.plans }),
		// No `registerFailed`. A page request has no name and no properties, so
		// `acceptEvent` never asks the register to load and never reaches the
		// path that reports a failed read. If page requests ever carry
		// properties, pass it here as `/api/event` does.
		register,
		...(options.botCounts === undefined
			? {}
			: { botCounts: options.botCounts }),
		...(options.trafficCounts === undefined
			? {}
			: { trafficCounts: options.trafficCounts }),
	});
	// The traffic rules of a site and what each counted (#114).
	mountOverrides(v1, options.sites, options.store);
	mountActorRights(v1, options);
	mountPruneTraits(v1, options);
	mountTrafficRoutes(v1, {
		sites: options.sites,
		traffic: options.trafficCountStore ?? EMPTY_TRAFFIC_COUNTS,
		// The count a share is measured against, a read of the query store.
		events: options.queryStore ?? options.store,
		now: () => new Date(),
		health: () => options.trafficCounts?.health?.() ?? null,
		// One bit about the network, for the doctor check of #273. Never an entry.
		trustsProxies: (options.trustedProxies?.size ?? 0) > 0,
	});
	// The backend's identify (#83). Sessions follow the real clock.
	mountIdentifyRoutes(v1, {
		excluded: async (site, user) => {
			if (await options.store.userExcluded?.(site, user)) {
				drops.note(site, "actor_excluded");
				return true;
			}
			return false;
		},
		sites: options.sites,
		identifier,
		traits,
		now: auth.now,
	});
	// Revenue events (#14), written before the answer.
	mountRevenueRoutes(v1, {
		sites: options.sites,
		store: options.revenue ?? NO_REVENUE_STORE,
		identifier,
		now,
		drops,
	});
	// The states of a site's money and its recompute (#24).
	mountLateResolutionRoutes(v1, {
		sites: options.sites,
		store: options.lateResolution ?? NO_LATE_RESOLUTION,
		held: options.revenue ?? NO_REVENUE_STORE,
		now,
	});
	// The health of the background jobs (#63), read from the table.
	mountEmailRoutes(v1, now, options.sites, options.email, options.digest);
	mountSilence(v1, options.silence, now);
	mountJobRoutes(v1, { ...(options.jobs ?? NO_JOBS), now });
	mountPolar(v1, {
		pool: options.polar,
		sites: options.sites,
		box: createSecretBox(options.encryptionKey),
		publicUrl: options.publicUrl,
		now,
		trusted: options.trustedProxies,
		bodyTimeLimitMs: options.bodyTimeLimitMs,
		revenue: options.revenue ?? NO_REVENUE_STORE,
		identifier,
	});
	// The Stripe webhook (#29), gated by its signature and not by the session
	// or a key. Rows go through the revenue store of #14.
	mountStripeWebhook(v1, {
		sites: options.sites,
		secrets: options.stripeSecrets ?? NO_STRIPE_SECRETS,
		box: createSecretBox(options.encryptionKey),
		revenue: options.revenue ?? NO_REVENUE_STORE,
		links: options.stripeLinks ?? NO_STRIPE_LINKS,
		identifier,
		drops,
		failures:
			options.stripeFailures ??
			createStripeFailureWriter({
				secrets: options.stripeSecrets ?? NO_STRIPE_SECRETS,
				logger: options.logger,
			}),
		handlers: options.stripeHandlers ?? STRIPE_HANDLERS,
		now,
		...(options.bodyTimeLimitMs === undefined
			? {}
			: { bodyTimeLimitMs: options.bodyTimeLimitMs }),
		...(options.stripeBodySlots === undefined
			? {}
			: { slots: options.stripeBodySlots }),
		...(options.trustedProxies === undefined
			? {}
			: { trusted: options.trustedProxies }),
	});
	// A site's connection to Stripe (#42). The event set it answers is the
	// webhook's own handlers, so the two cannot differ.
	mountStripeConnectRoutes(v1, {
		sites: options.sites,
		secrets: options.stripeSecrets ?? NO_STRIPE_SECRETS,
		box: createSecretBox(options.encryptionKey),
		handlers: options.stripeHandlers ?? STRIPE_HANDLERS,
		publicUrl: options.publicUrl,
		now: () => new Date(),
	});
	app.route("/v1", v1);

	options.mount?.(app);

	app.all("*", async (c) => {
		const target = c.env.incoming.url as string;
		const path = upstreamPath(target);
		// The raw target decides here too, so a reserved prefix is never forwarded
		// even when the router read the path another way.
		if (path === null) {
			c.set("route", "(refused)");
			return sendError(c, "bad_request");
		}
		if (isReserved(target)) {
			c.set("route", "(reserved)");
			return sendError(c, "not_found");
		}
		// A dashboard page is passed on only for the signed-in owner. The
		// sign-in page and the files it needs are the exceptions (#47).
		if (
			!isOpenDashboardPath(path) &&
			(await sessionOf(c.req.header("cookie"), auth.owners, auth.now())) ===
				null
		) {
			c.set("route", "(sign-in)");
			c.header("cache-control", "no-store");
			return c.redirect(SIGN_IN_PAGE, 303);
		}
		c.set("route", FORWARDED);
		c.set("forwarded", true);
		await forward(c.env.incoming, c.env.outgoing, path, c.get("requestId"));
		return RESPONSE_ALREADY_SENT;
	});

	app.notFound((c) => {
		c.set("route", "(unmatched)");
		return sendError(c, "not_found");
	});

	app.onError((error, c) => {
		// A body that is not JSON is the client's mistake and a 400. So is a body
		// with a content type the route does not read (415 from the route's
		// gate) and one over the size cap (413).
		if (
			error instanceof HTTPException &&
			[400, 413, 415].includes(error.status)
		) {
			return sendError(c, "bad_request");
		}
		// The class and the driver code are logged. The message never is, and
		// never reaches the client either.
		c.set("errorInfo", describeError(error));
		return sendError(c, "internal_error");
	});

	return app;
}

/**
 * The identifier of an app that was given none: the identity links on the
 * app's store and resolver, with `sink` asked to write first when it is the
 * write buffer, and the identify secrets opened with the app's key.
 */
function defaultIdentifier(options: AppOptions): Identifier {
	const sink = options.sink as Partial<{
		settle(): Promise<void>;
		backingOff(): boolean;
		waitForWrite(limitMs: number): Promise<boolean>;
	}>;
	const buffer =
		typeof sink.settle === "function" && typeof sink.backingOff === "function"
			? {
					settle: () => (sink.settle as () => Promise<void>).call(options.sink),
					backingOff: () =>
						(sink.backingOff as () => boolean).call(options.sink),
					...(typeof sink.waitForWrite === "function"
						? {
								waitForWrite: (limitMs: number) =>
									(
										sink.waitForWrite as (limitMs: number) => Promise<boolean>
									).call(options.sink, limitMs),
							}
						: {}),
				}
			: { settle: async () => {}, backingOff: () => false };
	return createIdentifier({
		keys: options.keys,
		box: createSecretBox(options.encryptionKey),
		visitors: options.visitors,
		linker: createIdentityLinker({
			store: options.store,
			visitors: options.visitors,
			buffer,
			// A link resolves again the money that came before it (#24).
			...(options.lateResolution === undefined
				? {}
				: {
						onLinked: createLateResolution({
							sites: options.sites,
							store: options.lateResolution,
							logger: options.logger,
						}).afterLink,
					}),
		}),
	});
}

/** The matched pattern, for example `/v1/sites/:id`. Never the path. */
function routeLabel(c: Parameters<typeof routePath>[0]): string {
	const pattern = routePath(c);
	return pattern === "*" || pattern === "/*" ? "(unmatched)" : pattern;
}
