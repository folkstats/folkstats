import {
	type ApiClient,
	type components,
	createApiClient,
	type paths,
	validLiveCountries,
} from "@folkstats/api-client";
import { composeImports, managedOrigin } from "../../edition/imports";

/** The freshness block of a query answer, as the generated client types it. */
export type FreshnessBlock = components["schemas"]["QueryFreshness"];

/** The answers of the query routes, as the generated client types them. */
export type TotalsAnswer = components["schemas"]["TotalsAnswer"];
export type SeriesAnswer = components["schemas"]["TimeSeriesAnswer"];
export type BreakdownAnswer = components["schemas"]["BreakdownAnswer"];
export type Site = components["schemas"]["Site"];
export type CreateSite = components["schemas"]["CreateSite"];
export type SitesSummary = components["schemas"]["SitesSummary"];
export type SiteSummaryRow = components["schemas"]["SiteSummaryRow"];
export type Funnel = components["schemas"]["Funnel"];
export type TotalsQuery = components["schemas"]["TotalsQuery"];
export type FunnelResult = components["schemas"]["FunnelResult"];
export type FunnelQuery = components["schemas"]["FunnelQuery"];
export type OwnerSession = components["schemas"]["OwnerSession"];
/** A row of the actors list (#68), which the Visitors page reads (#78). */
export type ActorRow = components["schemas"]["Actor"];
export type Decision = NonNullable<
	components["schemas"]["ActorOverride"]["override"]
>;
export { dailyRows, paymentIssueLabel } from "@folkstats/api-client";
export type { ApiClient };

/** A fixed attribution link. Never direct the browser to a returned URL. */
export const COUNTRY_CREDIT: components["schemas"]["CountryLookup"]["attribution_url"] =
	"https://db-ip.com";

/** Rechecking a saved definition after reading its counts needs a
 * distinct request even under one render's GET memoization. */
export function getDefinition(
	api: ApiClient,
	id: string,
	slug: string,
	recheck = false,
) {
	return api.GET("/v1/sites/{id}/funnels/{slug}", {
		params: { path: { id, slug }, query: { include_revision: "true" } },
		...(recheck
			? { cache: "no-store" as const, headers: { "cache-control": "no-cache" } }
			: {}),
	});
}
const TIMEOUT_MS = 2_000;

/**
 * The server paths the dashboard's forms post to (#47). Plain HTML forms with
 * no script, so the browser posts them itself, and the server answers each
 * with a 303 to a fixed page. Each is a POST route in the OpenAPI document,
 * which a guard checks. They are named here, in the one module that names the
 * API's routes outside a client call.
 *
 * The pin of a site (#147) is the one path that holds a value, the site's id,
 * a UUID the server made. It is encoded and put into one place of the path,
 * and the guard reads that the template does nothing else.
 */
export const FORM_ACTIONS = {
	claim: "/v1/claim",
	signIn: "/v1/auth/sign-in",
	signOut: "/v1/auth/sign-out",
	decision: (id: string) =>
		`/v1/sites/${encodeURIComponent(id)}/traffic-override/decision`,
	pin: (siteId: string) => `/v1/sites/${encodeURIComponent(siteId)}/pin`,
} as const;

function address(): string | null {
	const baseUrl = process.env.METRICS_API_URL;
	return baseUrl === undefined || baseUrl === "" ? null : baseUrl;
}

/**
 * The owner's session, from `GET /v1/auth/session` with the incoming cookie,
 * or null when there is no cookie, no session or no answer. It is read once
 * for each request. Its CSRF token goes with every request the server
 * components make, and into the sign-out form.
 */
export async function readSession(
	cookie: string,
): Promise<OwnerSession | null> {
	try {
		const baseUrl = address();
		if (baseUrl === null) return null;

		const { data, response } = await createApiClient({
			baseUrl,
			signal: AbortSignal.timeout(TIMEOUT_MS),
			cookie,
		}).GET("/v1/auth/session");
		if (response.status !== 200 || !data) return null;
		return typeof data.csrf_token === "string" ? data : null;
	} catch {
		return null;
	}
}

/**
 * The only routes a server component sends the CSRF token to (#164). They are
 * POST requests that only read, and the server asks for the token on every
 * POST made with the cookie. Every other call goes without it, so a write
 * route can never borrow it from a page. A write route must never be added
 * here.
 */
const TOKEN_ROUTES = new Set([
	"/v1/sites/{id}/query/traffic",
	"/v1/sites/{id}/query/funnel",
	"/v1/sites/{id}/traffic-override",
	"/v1/sites/{id}/query/totals",
	"/v1/sites/{id}/query/timeseries",
	"/v1/sites/{id}/query/breakdown",
	"/v1/sites/{id}/query/actors",
	"/v1/sites/{id}/query/buyer-paths",
	"/v1/sites/{id}/query/journey",
	"/v1/sites/{id}/query/marker-comparison",
	"/v1/sites/{id}/query/purchase-time",
	"/v1/sites/{id}/query/revenue/totals",
	"/v1/sites/{id}/query/revenue/timeseries",
	"/v1/sites/{id}/query/revenue/breakdown",
	"/v1/sites/{id}/query/revenue/rows",
]);

/**
 * The client for a server component. It is made for one request. It reads
 * the API's address from METRICS_API_URL and forwards the incoming Cookie
 * header, which is how the signed-in owner reaches the API. Nothing else
 * from the incoming request is passed on, and the dashboard holds no
 * credential of its own. The read-only query routes also get the session's
 * CSRF token, which the client read from the API itself and not from the
 * request (#47, #164). It returns null when no address is set, so a page can
 * say that data is not available without calling anything.
 */
export function serverClient(
	cookie: string | undefined,
	session: OwnerSession | null,
): ApiClient | null {
	const baseUrl = address();
	if (baseUrl === null) return null;

	const api = createApiClient({
		baseUrl,
		signal: AbortSignal.timeout(TIMEOUT_MS),
		...(cookie ? { cookie } : {}),
	});
	if (session !== null) {
		const token = session.csrf_token;
		api.use({
			onRequest({ request, schemaPath }) {
				if (request.method === "POST" && TOKEN_ROUTES.has(schemaPath)) {
					request.headers.set("x-csrf-token", token);
				}
				return request;
			},
		});
	}
	return api;
}

export type Notice = components["schemas"]["PrivacyNotice"];
export type PrivacySettings = Pick<
	Notice["live"]["settings"],
	"require_consent" | "respect_gpc" | "identity_mode" | "cookie_lifetime"
>;
export class PermissionError extends Error {}

export type SearchReport = components["schemas"]["SearchReport"];
export type SearchSync = components["schemas"]["SearchSync"];
export type SearchOAuth = components["schemas"]["SearchOAuthStatus"];
export type SearchHandoff = components["schemas"]["SearchOAuthStart"];
export type SearchChoice = {
	property: string;
	schedule: "manual" | "daily";
	refresh_days: number;
};
export type SearchGrant = components["schemas"]["SearchConsoleStatus"];
export type SearchTerms = components["schemas"]["SearchTerms"];
export type SearchAccess = {
	searchOrigin?: string;
	id: string;
	extended: boolean;
	csrf: string;
};
export interface ImportClient {
	id: string;
	make: () => Pick<ApiClient, "POST" | "DELETE">;
	checked: <T extends { site_id: string }>(result: {
		data?: T | undefined;
		response: Response;
	}) => T;
	fixed: {
		params: { path: { id: string } };
		redirect: "error";
		credentials: "same-origin";
	};
	readProgress: () => Promise<SearchSync>;
}
export interface ImportActions {
	progress(current: SearchGrant): Promise<SearchSync>;
	refresh(current: SearchGrant): Promise<void>;
	erase(active: SearchSync, connection_id: string): Promise<void>;
}
export type SearchSelection = Pick<
	SearchReport,
	"sort" | "touch" | "offset"
> & { from: string; to: string };
export class SearchChanged extends Error {}
export class SearchPending extends Error {}
export function priorWindow({ from, to }: { from: string; to: string }) {
	const day = (n: number) => new Date(n).toISOString().slice(0, 10);
	const end = Date.parse(from) - 86400000;
	return { from: day(end - (Date.parse(to) - Date.parse(from))), to: day(end) };
}
export type LiveCountry = NonNullable<
	components["schemas"]["LiveAnswer"]["countries"]
>[number];

// The Live tab only reads aggregate counts from the signed-in origin.
export async function readLive(
	id: string,
	signal: AbortSignal,
	countries = false,
) {
	const api = createApiClient({
		baseUrl: window.location.origin,
		signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
	});
	const { data } = await api.GET("/v1/sites/{id}/query/live", {
		params: {
			path: { id },
			query: countries ? { countries: "true" } : undefined,
		},
		redirect: "error",
	});
	if (
		!data ||
		data.site_id !== id ||
		data.window_seconds !== 300 ||
		!Number.isSafeInteger(data.visitors) ||
		data.visitors < 0 ||
		Date.parse(data.until) - Date.parse(data.since) !== 300000
	)
		throw new Error("Invalid live count");
	return {
		at: Date.parse(data.until),
		visitors: data.visitors,
		lookup: countries ? data.country_lookup?.status : undefined,
		countries:
			countries && validLiveCountries(data.countries, data.visitors)
				? data.countries
				: null,
	};
}

// Only the Live day chart can ask for today's people and optional live money.
// The five-minute count and navigation never need the owner's CSRF token.
export async function readLiveDay(
	id: string,
	csrf: string,
	extended: boolean,
	signal: AbortSignal,
) {
	if (typeof window === "undefined" || !csrf) throw new PermissionError();
	const api = createApiClient({
		baseUrl: window.location.origin,
		csrfToken: csrf,
		signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
	});
	const request = { params: { path: { id } }, redirect: "error" as const };
	const body: TotalsQuery = {
		range: { preset: "today" },
		filters: [{ dimension: "kind", operator: "in", values: ["person"] }],
		metrics: ["visitors", "sessions", "pageviews", "bounce_rate"],
		conversions: true,
		compare: true,
	};
	const [{ data: totals }, { data: traffic }] = await Promise.all([
		api.POST("/v1/sites/{id}/query/totals", { ...request, body }),
		api.POST("/v1/sites/{id}/query/timeseries", {
			...request,
			body: { ...body, interval: "hour" },
		}),
	]);
	if (!totals || totals.site_id !== id || !traffic || traffic.site_id !== id)
		throw new Error("Missing day");
	// Resolve exact dates from the response, even across a midnight rollover.
	async function money(range: TotalsAnswer["range"]) {
		try {
			const { data } = await api.POST(
				"/v1/sites/{id}/query/revenue/timeseries",
				{
					...request,
					body: {
						range: { from: range.from_date, to: range.to_date },
						touch: "first",
						mode: "live",
						interval: "hour",
						filters: [],
					},
				},
			);
			return data ?? null;
		} catch {
			return null;
		}
	}
	const [revenue, priorRevenue, changes] = await Promise.all([
		extended ? money(totals.range) : null,
		extended && totals.comparison ? money(totals.comparison.range) : null,
		listChanges(api, id, totals.range)
			.then((page) => page.markers)
			.catch(() => []),
	]);
	return { totals, traffic, revenue, priorRevenue, changes };
}

// Browser-only owner operations. Keep the target in the JSON body.
export function actorApi(
	id: string,
	csrf: string,
	action: "delete" | "exclude",
	actor: { type: "visitor" | "user"; actor: string },
) {
	if (typeof window === "undefined" || !csrf) throw new PermissionError();
	const api = createApiClient({
		baseUrl: window.location.origin,
		csrfToken: csrf,
		signal: AbortSignal.timeout(30000),
	});
	const params = { path: { id } };
	const body = { type: actor.type, actor: actor.actor, confirm: true } as const;
	const result =
		action === "delete"
			? api.POST("/v1/sites/{id}/actors/delete", {
					params,
					body,
					redirect: "error",
				})
			: api.POST("/v1/sites/{id}/actors/exclude", {
					params,
					body,
					redirect: "error",
				});
	return result.then(({ response, data }) => {
		if (
			!response.ok ||
			data?.outcome !== (action === "delete" ? "deleted" : "excluded")
		)
			throw new Error("Cannot verify action.");
	});
}

// No provider requests here. Authorize only an explicit navigation with
// the exact Google endpoint, read-only scope and this dashboard's callback.
export class SearchDestinationChanged extends SearchChanged {}
function googleHandoff(data: SearchHandoff, searchOrigin?: string) {
	const { url } = data;
	const endpoint = "https://accounts.google.com/o/oauth2/v2/auth?";
	const origin = window.location.origin;
	const server = new URL(origin);
	const nonce = /^[a-zA-Z0-9_-]{43}$/;
	if (
		typeof url !== "string" ||
		(server.protocol !== "https:" &&
			!(
				server.protocol === "http:" &&
				["localhost", "127.0.0.1", "[::1]"].includes(server.hostname)
			))
	)
		throw new SearchDestinationChanged();
	// Comparing the entire canonical string also rejects credentials,
	// fragments, normalized paths, extra encoding and lookalike domains.
	const params = new URLSearchParams(url.slice(endpoint.length));
	const client = params.get("client_id") ?? "";
	if (
		url !== endpoint + params.toString() ||
		params.size !== 9 ||
		client.length > 512 ||
		!/^[\w-]+\.apps\.googleusercontent\.com$/.test(client) ||
		params.get("redirect_uri") !==
			`${searchOrigin ?? origin}/v1/search-console/oauth/callback` ||
		params.get("response_type") !== "code" ||
		params.get("access_type") !== "offline" ||
		params.get("scope") !==
			"https://www.googleapis.com/auth/webmasters.readonly" ||
		params.get("prompt") !== "consent" ||
		params.get("code_challenge_method") !== "S256" ||
		!nonce.test(params.get("state") ?? "") ||
		!nonce.test(params.get("code_challenge") ?? "") ||
		!data.flow_id
	)
		throw new SearchDestinationChanged();
	return data;
}
function sameHosts(a: string[], b: string[]) {
	return (
		Array.isArray(a) &&
		a.length > 0 &&
		a.length === b.length &&
		a.every((h, i) => typeof h === "string" && h === b[i])
	);
}
function eligible(property: string, grant: SearchGrant) {
	if (
		typeof property !== "string" ||
		property.length > 512 ||
		(grant.property !== null && grant.property !== property)
	)
		return false;
	const host = property.startsWith("sc-domain:")
		? property.slice(10)
		: /^https?:\/\/([^/]+)\/(?:[A-Za-z0-9_-]+\/)*$/.exec(property)?.[1];
	return !!host && grant.hosts.includes(host);
}

// A fixed same-origin, owner-only client. Term text never becomes a
// parameter, a navigation target or part of a later request.
export function searchApi(
	{ id, extended, csrf, searchOrigin: supplied }: SearchAccess,
	signal: AbortSignal,
) {
	if (typeof window === "undefined" || !csrf) throw new PermissionError();
	const searchOrigin = managedOrigin(supplied);
	const make = (post = false) =>
		createApiClient({
			baseUrl: window.location.origin,
			...(post ? { csrfToken: csrf } : {}),
			signal: AbortSignal.any([
				signal,
				AbortSignal.timeout(post ? 24000 : 8000),
			]),
		});
	const fixed = {
		params: { path: { id } },
		redirect: "error" as const,
		credentials: "same-origin" as const,
	};
	function checked<T extends { site_id: string }>(result: {
		data?: T | undefined;
		response: Response;
	}) {
		if ([401, 403, 404].includes(result.response.status))
			throw new PermissionError();
		if (result.response.status === 409) throw new SearchPending();
		if (!result.response.ok || !result.data) throw Error();
		if (result.data.site_id !== id) throw new SearchChanged();
		return result.data;
	}
	function sameDates(
		actual: { from: string; to: string },
		dates: { from: string; to: string },
	) {
		return actual.from === dates.from && actual.to === dates.to;
	}
	function matches(
		actual: { site_id: string; property: string; from: string; to: string },
		grant: SearchSync,
		dates: { from: string; to: string },
	) {
		return (
			actual.site_id === id &&
			actual.property === grant.property &&
			sameDates(actual, dates)
		);
	}
	const grant = async () => {
		const answer = checked(
			await make().GET("/v1/sites/{id}/search-console", fixed),
		);
		if (
			!Array.isArray(answer.hosts) ||
			answer.hosts.some((host) => typeof host !== "string") ||
			(answer.property !== null && typeof answer.property !== "string") ||
			typeof answer.state !== "string"
		)
			throw new SearchChanged();
		return answer;
	};
	const readProgress = async () =>
		checked(await make().GET("/v1/sites/{id}/search-console/sync", fixed));
	async function sync(selected: SearchGrant) {
		if (
			selected.site_id !== id ||
			selected.state !== "connected" ||
			typeof selected.property !== "string" ||
			!selected.revision
		)
			throw new SearchChanged();
		const result = await readProgress();
		if (
			result.property !== selected.property ||
			result.revision !== selected.revision ||
			!result.connection_id ||
			!Array.isArray(result.pending_days)
		)
			throw new SearchChanged();
		return result;
	}
	function verify(active: SearchSync) {
		if (
			active.site_id !== id ||
			!active.property ||
			!active.connection_id ||
			!active.revision ||
			active.state === "blocked" ||
			active.state === "disconnected"
		)
			throw new SearchChanged();
		return active.revision;
	}
	async function recheck(active: SearchSync) {
		const latest = await sync(await grant());
		if (
			latest.revision !== active.revision ||
			latest.connection_id !== active.connection_id ||
			latest.property !== active.property ||
			latest.state !== active.state ||
			latest.failure !== active.failure ||
			latest.next_day !== active.next_day ||
			latest.retry_at !== active.retry_at ||
			latest.today !== active.today ||
			latest.delay_days !== active.delay_days ||
			latest.last_success !== active.last_success ||
			latest.data_through !== active.data_through ||
			latest.pending_days.join() !== active.pending_days.join()
		)
			throw new SearchChanged();
	}
	return {
		grant,
		sync,
		imports: composeImports({
			id,
			make: () => make(true),
			checked,
			fixed,
			readProgress,
		}),
		async oauth(current: SearchGrant) {
			const review = checked(
				await make().GET("/v1/sites/{id}/search-console/oauth", fixed),
			);
			const live = review.state === "ready" || review.state === "pending";
			if (
				current.site_id !== id ||
				typeof review.enabled !== "boolean" ||
				!(
					review.method === null ||
					review.method === "oauth" ||
					review.method === "service_account"
				) ||
				(!live && (review.flow_id !== null || review.expires_at !== null)) ||
				![
					"idle",
					"pending",
					"ready",
					"denied",
					"no_matches",
					"expired",
					"failed",
					"stale",
				].includes(review.state) ||
				!sameHosts(review.hosts, current.hosts) ||
				review.property !== current.property ||
				!["manual", "daily"].includes(review.schedule) ||
				!Number.isInteger(review.refresh_days) ||
				review.refresh_days < 1 ||
				review.refresh_days > 7 ||
				!Array.isArray(review.properties) ||
				(review.state === "ready") !== Boolean(review.properties.length) ||
				new Set(review.properties).size !== review.properties.length ||
				review.properties.some(
					(p) =>
						!eligible(
							p,
							searchOrigin && !current.revision
								? { ...current, property: null }
								: current,
						),
				) ||
				(live &&
					(!review.enabled ||
						!review.flow_id ||
						!review.expires_at ||
						!Number.isFinite(Date.parse(review.expires_at))))
			)
				throw new SearchChanged();
			return review;
		},
		async start() {
			return googleHandoff(
				checked(
					await make(true).POST("/v1/sites/{id}/search-console/oauth/start", {
						...fixed,
						body: {},
					}),
				),
				searchOrigin,
			);
		},
		async cancel(flow_id: string) {
			const reply = checked(
				await make(true).POST("/v1/sites/{id}/search-console/oauth/cancel", {
					...fixed,
					body: { flow_id },
				}),
			);
			if (reply.state !== "idle") throw new SearchChanged();
		},
		async confirm(
			review: SearchOAuth,
			{ property, schedule, refresh_days }: SearchChoice,
		) {
			const { flow_id } = review;
			if (
				!review.enabled ||
				review.site_id !== id ||
				review.state !== "ready" ||
				!flow_id ||
				!review.expires_at ||
				!(Date.parse(review.expires_at) > Date.now()) ||
				!review.properties.includes(property)
			)
				throw new SearchChanged();
			const reply = checked(
				await make(true).POST("/v1/sites/{id}/search-console/oauth/confirm", {
					...fixed,
					body: { flow_id, property, schedule, refresh_days },
				}),
			);
			if (
				reply.state !== "connected" ||
				!reply.revision ||
				reply.property !== property ||
				!sameHosts(reply.hosts, review.hosts)
			)
				throw new SearchChanged();
		},
		async disconnect(current: SearchGrant) {
			const { site_id, property, hosts, revision } = current;
			if (site_id !== id || !property || !revision || !hosts.length)
				throw new SearchChanged();
			const reply = checked(
				await make(true).DELETE("/v1/sites/{id}/search-console", {
					...fixed,
					body: { property, hosts, revision },
				}),
			);
			if (
				reply.state !== "disconnected" ||
				reply.revision !== null ||
				reply.property !== property ||
				!sameHosts(reply.hosts, hosts)
			)
				throw new SearchChanged();
		},
		async report(active: SearchSync, choice: SearchSelection) {
			verify(active);
			const { from, to, offset, sort, touch } = choice;
			const result = checked(
				await make(true).POST("/v1/sites/{id}/query/search-console", {
					...fixed,
					body: { from, to, offset, sort, touch, compare: true },
				}),
			);
			if (
				!result.previous ||
				!result.changes ||
				result.property !== active.property ||
				!sameDates(result.current, choice) ||
				!sameDates(result.previous, priorWindow(choice)) ||
				result.mode !== (extended ? "extended" : "privacy") ||
				result.zone !== "America/Los_Angeles" ||
				result.sort !== sort ||
				result.touch !== touch ||
				result.offset !== offset ||
				!Array.isArray(result.pages) ||
				result.pages.length > 250 ||
				result.pages.some(
					(p) =>
						typeof p.host !== "string" ||
						typeof p.path !== "string" ||
						!p.current ||
						!p.previous,
				)
			)
				throw new SearchChanged();
			await recheck(active);
			return result;
		},
		async terms(active: SearchSync, { from, to }: SearchSelection) {
			if (!extended) throw new PermissionError();
			const revision = verify(active);
			const result = checked(
				await make(true).POST("/v1/sites/{id}/search-console/terms", {
					...fixed,
					body: { from, to, confirm: true, compare: true, revision },
				}),
			);
			const past = result.previous;
			if (
				!past ||
				!result.comparisons ||
				!matches(result, active, { from, to }) ||
				!matches(past, active, priorWindow({ from, to })) ||
				result.scope !== "overall" ||
				past.scope !== "overall" ||
				past.aggregation !== result.aggregation ||
				!Array.isArray(result.terms) ||
				!Array.isArray(past.terms) ||
				!Array.isArray(result.comparisons) ||
				result.terms.length > 20 ||
				past.terms.length > 20 ||
				result.comparisons.length > 40 ||
				[result.terms, past.terms, result.comparisons].some(
					(rows) => new Set(rows.map((t) => t.term)).size !== rows.length,
				) ||
				[...result.terms, ...past.terms, ...result.comparisons].some(
					(t) => typeof t.term !== "string" || t.term.length > 200,
				)
			)
				throw new SearchChanged();
			await recheck(active);
			return result;
		},
	};
}

// The separate browser-side privacy client. Fix the three operations, host
// and write fields here. A redirect must never forward the owner's token.
export function privacyApi(
	id: string,
	slug: string,
	csrf: string,
	signal: AbortSignal,
) {
	if (typeof window === "undefined" || !csrf)
		throw new PermissionError("Owner session required");
	const api = createApiClient({
		baseUrl: window.location.origin,
		csrfToken: csrf,
		signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
	});
	const params = { path: { id } };
	function project({
		require_consent,
		respect_gpc,
		identity_mode,
		cookie_lifetime,
	}: Partial<PrivacySettings>) {
		return { require_consent, respect_gpc, identity_mode, cookie_lifetime };
	}
	function checked<T>(data: T | undefined, response: Response): T {
		if ([401, 403, 404].includes(response.status)) throw new PermissionError();
		if (!response.ok || !data)
			throw new Error("Cannot verify privacy settings");
		return data;
	}
	return {
		async read(settings?: Partial<PrivacySettings>) {
			const { data, response } = await api.POST(
				"/v1/sites/{id}/privacy-notice",
				{
					params,
					body: { preview: { slug, settings: project(settings ?? {}) } },
					redirect: "error",
				},
			);
			const result = checked(data, response);
			if (result.version !== 1 || result.draft !== true || !result.proposal)
				throw new Error("Unsupported draft");
			const proposal = result.proposal.draft;
			for (const [key, value] of Object.entries(project(settings ?? {}))) {
				if (
					value !== undefined &&
					proposal.settings[key as keyof PrivacySettings] !== value
				)
					throw new Error("Preview mismatch");
			}
			return settings ? result : { ...result, proposal: null };
		},
		async review(revision: string) {
			const { data, response } = await api.POST(
				"/v1/sites/{id}/privacy-review",
				{ params, body: { revision }, redirect: "error" },
			);
			checked(data, response);
		},
		async save(settings: Partial<PrivacySettings>) {
			const { data, response } = await api.PATCH("/v1/sites/{id}", {
				params,
				body: { settings: project(settings) },
				redirect: "error",
			});
			const updated = checked(data, response);
			if (updated.id !== id || updated.slug !== slug)
				throw new Error("Site changed");
		},
	};
}

export type MarkerComparison = components["schemas"]["MarkerComparison"];
export type MarkerQuery = components["schemas"]["MarkerComparisonQuery"];
export type Change =
	paths["/v1/sites/{id}/markers"]["get"]["responses"][200]["content"]["application/json"]["markers"][number];
export type ChartWindow = {
	from_date: string;
	to_date: string;
	time_zone: string;
};
export type ChangeDraft = Pick<Change, "label" | "category" | "occurred_at">;

// Only the owner change panel may send these requests. No caller-supplied
// destinations, API keys, Origin, cookie headers or redirects.
export function markerApi(
	id: string,
	range: ChartWindow,
	csrf: string,
	signal: AbortSignal,
) {
	if (typeof window === "undefined" || !csrf) throw new PermissionError();
	const api = createApiClient({
		baseUrl: window.location.origin,
		csrfToken: csrf,
		signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
	});
	const params = { path: { id } };
	return {
		list(cursor?: string) {
			return listChanges(api, id, range, cursor);
		},
		async compare(
			marker: Change,
			question: Omit<MarkerQuery, "marker_id" | "revision">,
		) {
			const { data } = await api.POST(
				"/v1/sites/{id}/query/marker-comparison",
				{
					params,
					body: {
						...question,
						marker_id: marker.id,
						revision: marker.revision,
					},
					redirect: "error",
				},
			);
			if (
				!data ||
				data.site_id !== id ||
				data.marker_id !== marker.id ||
				data.revision !== marker.revision ||
				data.day !== marker.day ||
				data.time_zone !== range.time_zone ||
				data.history !== (question.history ?? "native") ||
				data.revenue?.mode !== question.revenue?.mode ||
				data.revenue?.touch !== question.revenue?.touch
			)
				throw new Error("Comparison changed");
			return data;
		},
		async save(
			{ label, category, occurred_at }: ChangeDraft,
			marker: Change | null,
			reference: string,
		) {
			const fields = { label, category, occurred_at };
			const { data } = marker
				? await api.PUT("/v1/sites/{id}/markers/{marker}", {
						params: { path: { id, marker: marker.id } },
						body: {
							...fields,
							source: marker.source,
							revision: marker.revision,
						},
						redirect: "error",
					})
				: await api.POST("/v1/sites/{id}/markers", {
						params,
						body: { ...fields, reference },
						redirect: "error",
					});
			if (!data || (marker && data.marker.id !== marker.id))
				throw new Error("Save could not be verified");
			return data.marker;
		},
		async remove(marker: Change) {
			const { response } = await api.DELETE("/v1/sites/{id}/markers/{marker}", {
				params: {
					path: { id, marker: marker.id },
					query: { revision: String(marker.revision) },
				},
				redirect: "error",
			});
			if (response.status !== 204)
				throw new Error("Removal could not be verified");
		},
	};
}

// Live can read the same date-checked aggregate annotations, without
// exposing the change panel's editing or comparison operations to it.
export async function listChanges(
	api: ApiClient,
	id: string,
	range: ChartWindow,
	cursor?: string,
) {
	const { data } = await api.GET("/v1/sites/{id}/markers", {
		params: {
			path: { id },
			query: {
				from: range.from_date,
				to: range.to_date,
				limit: "100",
				...(cursor ? { cursor } : {}),
			},
		},
		redirect: "error",
	});
	if (
		!data ||
		data.site_id !== id ||
		data.time_zone !== range.time_zone ||
		data.from !== range.from_date ||
		data.to !== range.to_date ||
		data.next_cursor === cursor ||
		data.markers.some((m) => m.day < data.from || m.day > data.to)
	)
		throw new Error("Changes do not match this view");
	return data;
}

export type SavedFunnel = components["schemas"]["ListedFunnel"];
export type FunnelInput = Omit<Funnel, "managed_by">;

// Project every field, including nested filters. Ownership, revisions
// and settings must never travel in a dashboard definition.
function funnelFields({
	slug,
	name,
	purpose,
	window_days,
	steps,
}: FunnelInput): FunnelInput {
	return {
		slug,
		name,
		...(purpose && { purpose }),
		window_days,
		steps: steps.map((step) => ({
			...("event" in step ? { event: step.event } : { path: step.path }),
			...(step.filters && {
				filters: step.filters.map(({ key, value }) => ({ key, value })),
			}),
		})),
	};
}

// Only the signed-in owner's Funnels page can send these writes. A
// primary selection is a separate operation, even for config definitions.
export function funnelApi(id: string, csrf: string) {
	if (typeof window === "undefined" || !csrf) throw new PermissionError();
	const api = createApiClient({
		baseUrl: window.location.origin,
		csrfToken: csrf,
		signal: AbortSignal.timeout(10000),
	});
	const options = { credentials: "same-origin", redirect: "error" } as const;
	return {
		async save(input: FunnelInput, existing: SavedFunnel | null) {
			const body = funnelFields(input);
			const { slug } = body;
			if (
				existing &&
				(existing.managed_by !== "dashboard" ||
					existing.slug !== slug ||
					!existing.revision)
			)
				throw new PermissionError();
			const { data, response } = existing?.revision
				? await api.PUT("/v1/sites/{id}/funnels/{slug}", {
						...options,
						params: {
							path: { id, slug },
							query: { if_revision: existing.revision },
						},
						body,
					})
				: await api.POST("/v1/sites/{id}/funnels", {
						...options,
						params: { path: { id } },
						body,
					});
			if (response.status === 409)
				return existing
					? "This funnel changed while you were editing. Reload before editing again."
					: "A funnel already uses this slug. Choose another.";
			if (response.status === 403)
				return "Check your session and funnel ownership. Privacy sites require public paths, declared events and matching public properties.";
			if (response.status === 401) throw new PermissionError();
			if (response.status === 400)
				return "Check the name, slug, paths, events and filters before saving.";
			if (response.status === 404)
				return "This site or funnel is no longer available. Reload the page.";
			if (
				response.status !== (existing ? 200 : 201) ||
				data?.managed_by !== "dashboard" ||
				JSON.stringify(funnelFields(data)) !== JSON.stringify(body)
			)
				throw new Error("Could not verify the saved definition");
			return null;
		},
		async primary(slug: string | null) {
			const { data, response } = await api.PATCH("/v1/sites/{id}", {
				...options,
				params: { path: { id } },
				body: { settings: { primary_funnel: slug } },
			});
			if (response.status === 401 || response.status === 403)
				throw new PermissionError();
			if ([400, 404, 409].includes(response.status))
				return "This funnel may have changed. Reload and select it again.";
			if (
				response.status !== 200 ||
				data?.id !== id ||
				!data.settings ||
				(data.settings.primary_funnel ?? null) !== slug
			)
				throw new Error("Could not verify the primary funnel");
			return null;
		},
	};
}

// Only the signed-in owner's Add site form may create a site. Do not
// forward arbitrary settings or expose any part of the server's reply.
export function createSiteApi(
	csrf: string,
	input: Pick<CreateSite, "name" | "slug" | "time_zone"> & {
		hostname: string;
		analytics_mode: Site["settings"]["analytics_mode"];
		require_consent: boolean;
		respect_gpc: boolean;
	},
) {
	if (typeof window === "undefined" || !csrf) throw new PermissionError();
	const api = createApiClient({
		baseUrl: window.location.origin,
		csrfToken: csrf,
		signal: AbortSignal.timeout(10000),
	});
	const {
		name,
		slug,
		hostname,
		time_zone,
		analytics_mode,
		require_consent,
		respect_gpc,
	} = input;
	const body = {
		name,
		slug,
		hostnames: [hostname],
		time_zone,
		base_currency: "USD",
		settings: { analytics_mode, require_consent, respect_gpc },
	};
	return api
		.POST("/v1/sites", {
			body,
			credentials: "same-origin",
			redirect: "error",
		})
		.then(({ data, response, error }) => {
			const field = error?.error?.fields?.[0];
			if ([401, 403].includes(response.status)) throw new PermissionError();
			if (response.status === 409 && field === "slug") return "slug";
			if (response.status === 409 && field === "hostnames") return "domain";
			if (response.status === 400)
				return field === "time_zone" ? "zone" : "invalid";
			if (
				response.status !== 201 ||
				!data?.id ||
				!data.site_key ||
				data.demo !== false ||
				data.archived_at !== null ||
				data.slug !== slug ||
				data.name !== name ||
				!sameHosts(data.hostnames, body.hostnames) ||
				data.time_zone !== time_zone ||
				data.base_currency !== body.base_currency ||
				data.settings?.analytics_mode !== analytics_mode ||
				data.settings.require_consent !== require_consent ||
				data.settings.respect_gpc !== respect_gpc ||
				data.settings.identity_mode !== "cookieless" ||
				data.settings.retention_months !== 24
			)
				throw new Error("Cannot verify site");
			return "created";
		});
}
