import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { connect } from "node:net";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAddressWatch } from "./address-watch.js";
import { type AppEnv, createApp } from "./app.js";
import { hashApiKey } from "./auth/keys.js";
import { AUTH_LIMITS } from "./auth/rate-limit.js";
import { createSecretBox } from "./auth/secret-box.js";
import { createTrustedProxies } from "./client-address.js";
import { createEventBuffer } from "./event-buffer.js";
import type { JobStore } from "./jobs/job-store.js";
import { createJobRunner } from "./jobs/runner.js";
import { createLogger, type Logger } from "./log.js";
import { reportPartitions } from "./partition-check.js";
import {
	DataRefusedError,
	type NewEvent,
	QueryTimeoutError,
} from "./store/event-store.js";
import { sealStripeSecret } from "./store/stripe-secret-store.js";
import { STRIPE_HANDLERS, stripeEventTypes } from "./stripe/handlers.js";
import {
	BROWSER_USER_AGENT,
	captureLogger,
	closeServer,
	fakeKeyStore,
	fakeOwnerStore,
	fakeSiteStore,
	fakeStore,
	fakeStripeSecretStore,
	get,
	listen,
	ownerSession,
	rawSend,
	requestFromPeer,
	serveApp,
	testKey,
	testOptions,
} from "./test-helpers.js";
import { newSigningSecret } from "./testing/fake-stripe.js";
import { createVisitorResolver } from "./visitors.js";

/**
 * The log leak test. One request carries an address, a user agent, a cookie,
 * an authorization header and a key-shaped value, and the same markers sit in
 * the path, the query and the body. Every log line written while it is
 * handled is captured, and none may hold any marker.
 *
 * It runs for a normal route, a validation failure, a reserved path, a
 * refused target, a forwarded page, a bad gateway, an unexpected error and
 * four kinds of request the HTTP parser refuses (no Host header, an unknown
 * method, garbage, a 70 KB header). It also runs for the summary route's
 * answers, `POST /api/event` (a stored page view and custom event with the
 * markers in the name, the address, the referrer and the properties, an
 * unknown site key, a body that is refused, an `Origin` that is on a site's
 * list and one that is not, once with a store that works and once with one
 * whose write fails with an error whose message holds the markers), the
 * preflight `OPTIONS /api/event` for both kinds of origin, an event on a path
 * that the site excludes (#32, its path and its click id hold markers and the
 * one `event_excluded` line must hold neither),
 * `GET /script.js` and `GET /v1/sites/summary`. It also covers the six
 * answers of the site routes under `/v1/sites`: a create, a create that is
 * refused as a duplicate (409), a create with a bad body (400), a list, a
 * show with a bad id (400) and an update of a site that does not exist (404).
 * The markers sit in the site's name, in unknown keys and in the path. It
 * also covers the three query routes of one site (#13): a totals, a time
 * series and a breakdown that answer, a breakdown with a dimension that is
 * not on the list (400), a query for a site that does not exist (404), a
 * query that ran too long (504) and a read that fails with an error whose
 * message holds the markers (500). The markers sit in a filter value, in a
 * property key, in the list of an `in` filter and in the name of a dimension.
 *
 * Since #47 it also covers the claim, the sign-in, the session, the sign-out
 * and the gate: a claim that is open, a wrong token, a body that is refused, a
 * form from another origin, a form with a wrong token, the claim, a second
 * claim, a wrong password, a sign-in by JSON and by form, the session route, a
 * sign-out without the CSRF token and with it, the cookie replayed after it, a
 * page without a session and both routes over their attempt limit. The
 * bootstrap token, a wrong token, the email, the passwords and the session's
 * cookie and CSRF token must be in no line, and the first four in no answer
 * except the email in the session route's answer to the owner.
 *
 * Since #55 every request to /v1 that `send` makes carries a live API key in
 * `Authorization`, with the owner's cookie beside it. One more carries the
 * authorization marker, a Bearer value that is not a key, which the cookie
 * decides (#165), and one carries a key of the wrong shape. It also covers the key routes and
 * the identify secret: a key made, one refused for a wider scope, a body that
 * is refused, the list, a read with the new key, a write it may not make, a
 * revoke, the revoked key, another site for a key restricted to one, a key
 * on the session route, an unknown id, and the identify secret made and
 * rotated. No key, secret, hash or identify secret is in any line. A key is
 * in the one answer that made it, an identify secret in the one answer that
 * made it, and a hash in none. A last-used write that fails, with the key in
 * its error's message, is logged by class and code only (#165).
 *
 * Since #66 it covers the drops of ingest: a host name that is not the
 * site's, a name and a property over their caps, an unknown key, a body that
 * is not JSON and a flood past the limit of one address, with the markers in
 * the body, the address, the headers and the query. No line holds a marker,
 * the address, the site's id or its key. A failed write of the drop counts is
 * logged by class and code only.
 *
 * Since #305 it covers a key the schema does not take, at the top of a
 * body, inside a list, inside the tracking plan and in a strict query. The
 * keys are very long, hold control characters or are shaped like a secret,
 * and none reaches an answer or a line.
 *
 * Since #63 it covers the background jobs: a job that throws an error whose
 * message holds the markers, on its last attempt, a job that succeeds, a
 * finish whose claim was taken over, a holder that died on its last attempt,
 * and a tick whose database call fails with the markers in its message. A
 * job line names the job, which is written in code, and nothing else.
 *
 * Fields this test covers, which is every field the logger can write today
 * (see LogEntry in log.ts): time, level, event, request_id, method, route,
 * status, duration_ms, error_class, error_code, port, count, reason,
 * signal, handler, job, message.
 *
 * A field added to the logger later is NOT covered until it is listed here.
 * The test below fails when the logger writes a field this list lacks, so
 * the author of a new field has to come here and decide.
 */
const COVERED_FIELDS = [
	"time",
	"level",
	"event",
	"request_id",
	"method",
	"route",
	"status",
	"duration_ms",
	"error_class",
	"error_code",
	"port",
	"count",
	"reason",
	"signal",
	"handler",
	"job",
	"message",
];

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

// Built at runtime. A literal that looks like a key would trip the secret scan.
const hex = (n = 10) => randomBytes(n).toString("hex");
const markers = {
	address: "203.0.113.77", // documentation range, RFC 5737
	userAgent: `Probe/${hex(4)}`,
	cookie: `session=${hex()}`,
	authorization: `Bearer ${hex()}`,
	key: ["sk", "live", hex(12)].join("_"),
	clientRequestId: `client-${hex(6)}`,
	path: `path-${hex(6)}`,
	query: `query-${hex(6)}`,
	body: `body-${hex(6)}`,
};

/**
 * What the claim and the sign-in carry (#47). The bootstrap token, a wrong
 * token, the owner's email and password, and the session's cookie and CSRF
 * token. None may reach a log line, and only the session route's answer may
 * hold the email, which it gives to the owner's own session.
 */
const owner = {
	token: `boot${hex(16)}`,
	wrongToken: `wrong${hex(16)}`,
	email: `own${hex(5)}@example.test`,
	password: `pw${hex(10)}`,
	wrongPassword: `pw${hex(10)}`,
};

/** The session of the apps' owner, set by `stack`. Sent with every request of `send`. */
let signedIn: Record<string, string> = {};

function mountTestRoutes(app: OpenAPIHono<AppEnv>) {
	const echo = createRoute({
		method: "post",
		path: "/__test/echo",
		request: {
			body: {
				content: {
					"application/json": { schema: z.object({ n: z.number() }) },
				},
			},
		},
		responses: {
			200: {
				description: "ok",
				content: {
					"application/json": { schema: z.object({ ok: z.boolean() }) },
				},
			},
		},
	});
	app.openapi(echo, (c) => c.json({ ok: true }, 200));
	app.post("/__test/boom/:id", (c) => {
		class DriverError extends Error {
			code = "23505";
		}
		// The message holds request data on purpose. It must never be logged.
		throw new DriverError(
			`duplicate ${c.req.param("id")} ${markers.key} ${markers.body}`,
		);
	});
}

function send(
	port: number,
	method: string,
	path: string,
	body: string,
	extraHeaders: Record<string, string | undefined> = {},
): Promise<number> {
	return new Promise((resolve, reject) => {
		const headers: Record<string, string> = {
			"x-forwarded-for": markers.address,
			"x-real-ip": markers.address,
			forwarded: `for=${markers.address}`,
			"user-agent": markers.userAgent,
			cookie: [markers.cookie, signedIn.cookie]
				.filter((part) => part !== undefined)
				.join("; "),
			"x-csrf-token": signedIn["x-csrf-token"] ?? "",
			// A live key once `stack` has made one (#55). The marker otherwise.
			authorization: signedIn.authorization ?? markers.authorization,
			"x-api-key": markers.key,
			"x-request-id": markers.clientRequestId,
			"content-type": "application/json",
			"content-length": String(Buffer.byteLength(body)),
		};
		// A header given as undefined is left out, so a request can go without the key.
		for (const [name, value] of Object.entries(extraHeaders)) {
			if (value === undefined) delete headers[name];
			else headers[name] = value;
		}
		const req = request(
			{
				host: "127.0.0.1",
				port,
				path,
				method,
				agent: false,
				headers,
			},
			(res) => {
				res.resume();
				res.on("end", () => resolve(res.statusCode ?? 0));
			},
		);
		req.on("error", reject);
		req.end(body);
	});
}

function sendRefused(port: number, target: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const socket = connect(port, "127.0.0.1");
		socket.resume();
		socket.on("error", reject);
		socket.on("close", () => resolve());
		socket.write(
			[
				`GET ${target} HTTP/1.1`,
				"Host: 127.0.0.1",
				"Connection: close",
				`User-Agent: ${markers.userAgent}`,
				`Cookie: ${markers.cookie}`,
				`Authorization: ${markers.authorization}`,
				`X-Forwarded-For: ${markers.address}`,
				"",
				"",
			].join("\r\n"),
		);
	});
}

const NEW_SITE = {
	timeZone: "UTC",
	baseCurrency: "USD",
	settings: {} as Record<string, never>,
};

async function stack() {
	const { logger, lines } = captureLogger();
	// One owner for the three apps below, so one session opens /v1 on each.
	const owners = fakeOwnerStore();
	const session = await ownerSession(owners);
	// One key store for the apps too, and a key that may read and manage (#55).
	const keys = fakeKeyStore();
	const liveKey = await testKey(keys, {
		scopes: ["read", "manage"],
		name: markers.body,
	});
	signedIn = { ...session.headers, ...liveKey.headers };
	// A site for ingest, so that events are stored and an origin is allowed.
	const sites = fakeSiteStore("extended");
	const ingestSite = await sites.create({
		...NEW_SITE,
		slug: "ingest-leak",
		name: "Ingest",
		hostnames: ["ingest.example.test"],
		settings: { excluded_paths: ["/private/*"] },
	});
	const up = await listen((_req, res) => {
		res.writeHead(200, { "content-type": "text/plain" });
		res.end("page");
	});
	cleanups.push(() => closeServer(up.server));
	const down = await listen(() => {});
	await closeServer(down.server);
	const app = (port: number) =>
		createApp(
			testOptions({
				dashboardOrigin: `http://127.0.0.1:${port}`,
				logger,
				sites,
				owners,
				keys,
				// A store for the Stripe signing secrets of #42.
				stripeSecrets: fakeStripeSecretStore(),
				mount: mountTestRoutes,
			}),
		);
	const good = await serveApp(app(up.port), logger);
	cleanups.push(good.close);
	class DriverError extends Error {
		code = "57P01";
	}
	// A write that fails with a message that holds request data, on purpose.
	// The event goes through the real buffer, as in the server. The buffer is
	// small so that a second event is dropped.
	const failingStore = fakeStore({
		failWith: new DriverError(`write ${markers.body} ${markers.key}`),
	});
	// The query routes' two failures. A query that ran too long, and a read
	// that fails with a message that holds request data, on purpose.
	failingStore.timeSeriesMany = async () => {
		throw new QueryTimeoutError();
	};
	failingStore.breakdown = async () => {
		throw new DriverError(`read ${markers.body} ${markers.key}`);
	};
	const buffer = createEventBuffer({
		store: failingStore,
		logger,
		capacity: 1,
		drainDeadlineMs: 20,
	});
	// The failing app hands its event over after the requests, so the buffer's
	// timer cannot fire in the middle of the run.
	const held: NewEvent[] = [];
	const failing = await serveApp(
		createApp(
			testOptions({
				dashboardOrigin: `http://127.0.0.1:${up.port}`,
				logger,
				sites,
				mount: mountTestRoutes,
				owners,
				keys,
				store: failingStore,
				sink: { add: (event) => held.push(event) > 0 },
			}),
		),
		logger,
	);
	cleanups.push(failing.close);
	const broken = await serveApp(app(down.port), logger);
	cleanups.push(broken.close);
	// The claim and the sign-in, on an install that is not claimed yet, and on
	// one whose attempt limit is spent from the start.
	const unclaimed = (attempts: number) =>
		serveApp(
			createApp(
				testOptions({
					dashboardOrigin: `http://127.0.0.1:${up.port}`,
					logger,
					owners: fakeOwnerStore(),
					bootstrapToken: owner.token,
					authLimits: {
						...AUTH_LIMITS,
						perClient: attempts,
						maxClients: 100,
					},
				}),
			),
			logger,
		);
	const auth = await unclaimed(100);
	cleanups.push(auth.close);
	const limited = await unclaimed(0);
	cleanups.push(limited.close);
	return {
		lines,
		logger,
		siteKey: ingestSite.siteKey,
		siteId: ingestSite.id,
		good: good.port,
		broken: broken.port,
		failing: failing.port,
		auth: auth.port,
		limited: limited.port,
		session,
		keys,
		liveKey,
		buffer,
		held,
	};
}

const p = markers.path;
const q = markers.query;
const b = JSON.stringify({ n: markers.body, [markers.body]: markers.key });
// An event the ingest accepts, with the markers in every place a visitor
// chooses: the name, the address, the referrer, a property key and value.
const eventBody = (
	siteKey: string,
	type: "pageview" | "event" = "event",
	path: string = `/${markers.path}`,
) =>
	JSON.stringify({
		site: siteKey,
		type,
		name: markers.body,
		url: `https://ingest.example.test${path}?q=${markers.query}&gclid=${markers.key}#${markers.key}`,
		referrer: `https://${markers.path}.example.test/${markers.query}`,
		properties: { [markers.body]: markers.key, other: markers.cookie },
		[markers.userAgent]: markers.address,
	});

// A site that is valid, with a marker as its name. A name is stored text and
// must never reach a log line.
const site = JSON.stringify({
	name: markers.body,
	slug: "leak-test",
	hostnames: ["leak.example.test"],
});
// A site that is refused, with markers in every place a client chooses.
const badSite = JSON.stringify({
	name: markers.body,
	slug: markers.key,
	hostnames: [`https://${markers.path}/${markers.query}`],
	site_key: markers.key,
	[markers.body]: markers.key,
});

// The query routes, with the markers where a stranger chooses: a filter
// value, a property key and the name of a dimension.
const queryBody = (over: Record<string, unknown> = {}) =>
	JSON.stringify({
		range: { preset: "7d" },
		metrics: ["events"],
		filters: [
			{
				dimension: "event_property",
				property_key: markers.body,
				operator: "contains",
				value: markers.key,
			},
			{ dimension: "source", operator: "in", values: [markers.cookie] },
		],
		...over,
	});

async function driveEverything() {
	const s = await stack();
	const query = (kind: string, site = s.siteId) =>
		`/v1/sites/${site}/query/${kind}?k=${q}`;
	const statuses = {
		route: await send(s.good, "GET", `/health?k=${q}`, b),
		validation: await send(s.good, "POST", `/__test/echo?k=${q}`, b),
		// With the owner's cookie and no key, so the path reaches the router.
		reserved: await send(s.good, "POST", `/v1/${p}?k=${q}`, b, {
			authorization: undefined,
		}),
		forwarded: await send(s.good, "POST", `/${p}/page?k=${q}`, b),
		badGateway: await send(s.broken, "POST", `/${p}/page?k=${q}`, b),
		unexpected: await send(s.good, "POST", `/__test/boom/${p}?k=${q}`, b),
		ingest: await send(
			s.good,
			"POST",
			`/api/event?k=${q}`,
			eventBody(s.siteKey, "pageview"),
		),
		ingestEvent: await send(
			s.good,
			"POST",
			`/api/event?k=${q}`,
			eventBody(s.siteKey),
			{ origin: "http://ingest.example.test" },
		),
		ingestOtherOrigin: await send(
			s.good,
			"POST",
			`/api/event?k=${q}`,
			eventBody(s.siteKey),
			{ origin: `http://${markers.path}.example.test` },
		),
		ingestUnknownSite: await send(
			s.good,
			"POST",
			`/api/event?k=${q}`,
			eventBody(markers.key),
		),
		ingestDropped: await send(s.good, "POST", `/api/event?k=${q}`, b),
		// An event on a path the site excludes. Its path holds the markers.
		ingestExcluded: await send(
			s.good,
			"POST",
			`/api/event?k=${q}`,
			eventBody(s.siteKey, "pageview", `/private/${markers.path}`),
		),
		ingestWriteFailed: await send(
			s.failing,
			"POST",
			`/api/event?k=${q}`,
			eventBody(s.siteKey),
		),
		preflightAllowed: await send(s.good, "OPTIONS", `/api/event?k=${q}`, "", {
			origin: "http://ingest.example.test",
			"access-control-request-method": "POST",
			"access-control-request-headers": markers.body,
		}),
		preflightOther: await send(s.good, "OPTIONS", `/api/event?k=${q}`, "", {
			origin: `http://${markers.path}.example.test`,
			"access-control-request-method": "POST",
			"access-control-request-headers": markers.body,
		}),
		script: await send(s.good, "GET", `/script.js?k=${q}`, b),
		totals: await send(s.good, "GET", `/v1/sites/summary?k=${q}`, b),
		siteCreated: await send(s.good, "POST", `/v1/sites?k=${q}`, site),
		siteConflict: await send(s.good, "POST", `/v1/sites?k=${q}`, site),
		siteInvalid: await send(s.good, "POST", `/v1/sites?k=${q}`, badSite),
		siteList: await send(s.good, "GET", `/v1/sites?k=${q}`, b),
		siteShowBadId: await send(s.good, "GET", `/v1/sites/${p}?k=${q}`, b),
		siteUpdateMissing: await send(
			s.good,
			"PATCH",
			`/v1/sites/00000000-0000-4000-8000-000000000000?k=${q}`,
			JSON.stringify({ name: markers.body }),
		),
		queryTotals: await send(s.good, "POST", query("totals"), queryBody()),
		querySeries: await send(s.good, "POST", query("timeseries"), queryBody()),
		queryBreakdown: await send(
			s.good,
			"POST",
			query("breakdown"),
			queryBody({
				dimension: "event_property",
				property_key: markers.body,
			}),
		),
		queryBadDimension: await send(
			s.good,
			"POST",
			query("breakdown"),
			queryBody({ dimension: markers.body }),
		),
		queryUnknownSite: await send(
			s.good,
			"POST",
			query("totals", "00000000-0000-4000-8000-000000000000"),
			queryBody(),
		),
		queryTimeout: await send(s.failing, "POST", query("totals"), queryBody()),
		// A Host that DNS rebinding could send, with a marker as the name (#164).
		hostRefused: await send(s.good, "GET", `/v1/sites?k=${q}`, b, {
			host: `${markers.path}.example.test`,
		}),
		queryUnexpected: await send(
			s.failing,
			"POST",
			query("breakdown"),
			queryBody({
				dimension: "event_property",
				property_key: markers.body,
			}),
		),
		// The authorization marker is a Bearer value that is not an API key, so
		// it is not read for access and the owner's cookie decides (#165).
		otherAuthorization: await send(s.good, "GET", `/v1/sites?k=${q}`, b, {
			authorization: markers.authorization,
		}),
		keyOfOtherShape: await send(s.good, "GET", `/v1/sites?k=${q}`, b, {
			authorization: `Bearer mmk_${markers.path}_${markers.key}`,
		}),
	};
	// The claim, the sign-in, the session and the sign-out (#47). Each answer is
	// kept, to check that none holds the token, the email or the password.
	const answers: { label: string; text: string; status: number }[] = [];
	const authCall = async (
		label: string,
		port: number,
		method: string,
		path: string,
		body?: Record<string, string>,
		headers: Record<string, string> = {},
		form = false,
	) => {
		const text =
			body === undefined
				? undefined
				: form
					? new URLSearchParams(body).toString()
					: JSON.stringify(body);
		const res = await get(port, `${path}?k=${q}`, {
			method,
			headers: {
				"user-agent": markers.userAgent,
				"x-forwarded-for": markers.address,
				...(text === undefined
					? {}
					: {
							"content-type": form
								? "application/x-www-form-urlencoded"
								: "application/json",
						}),
				...headers,
			},
			...(text === undefined ? {} : { body: text }),
		});
		answers.push({
			label,
			status: res.status,
			text: `${res.rawHeaders.join("\n")}\n${res.body.toString()}`,
		});
		return res;
	};
	const claim = (token: string, password = owner.password) => ({
		token,
		email: owner.email,
		password,
	});
	const authOrigin = `http://127.0.0.1:${s.auth}`;
	await authCall("claim open", s.auth, "GET", "/v1/claim");
	await authCall(
		"claim wrong token",
		s.auth,
		"POST",
		"/v1/claim",
		claim(owner.wrongToken),
	);
	await authCall("claim invalid", s.auth, "POST", "/v1/claim", {
		token: owner.token,
		email: markers.body,
		password: markers.key.slice(0, 5),
	});
	await authCall(
		"claim form from elsewhere",
		s.auth,
		"POST",
		"/v1/claim",
		claim(owner.token),
		{ origin: `http://${markers.path}.example.test` },
		true,
	);
	await authCall(
		"claim form wrong token",
		s.auth,
		"POST",
		"/v1/claim",
		claim(owner.wrongToken),
		{ origin: authOrigin },
		true,
	);
	await authCall("claim", s.auth, "POST", "/v1/claim", claim(owner.token));
	await authCall(
		"claim again",
		s.auth,
		"POST",
		"/v1/claim",
		claim(owner.token),
	);
	await authCall("sign-in wrong", s.auth, "POST", "/v1/auth/sign-in", {
		email: owner.email,
		password: owner.wrongPassword,
	});
	const signIn = await authCall("sign-in", s.auth, "POST", "/v1/auth/sign-in", {
		email: owner.email,
		password: owner.password,
	});
	const cookie = (signIn.headers["set-cookie"]?.[0] ?? "").split(";")[0] ?? "";
	const csrf = JSON.parse(signIn.body.toString()).csrf_token as string;
	const formSignIn = await authCall(
		"sign-in form",
		s.auth,
		"POST",
		"/v1/auth/sign-in",
		{ email: owner.email, password: owner.password },
		{ origin: authOrigin },
		true,
	);
	const formCookie =
		(formSignIn.headers["set-cookie"]?.[0] ?? "").split(";")[0] ?? "";
	await authCall("session", s.auth, "GET", "/v1/auth/session", undefined, {
		cookie,
	});
	await authCall(
		"sign-out without csrf",
		s.auth,
		"POST",
		"/v1/auth/sign-out",
		undefined,
		{
			cookie,
		},
	);
	await authCall("sign-out", s.auth, "POST", "/v1/auth/sign-out", undefined, {
		cookie,
		"x-csrf-token": csrf,
	});
	await authCall("replayed", s.auth, "GET", "/v1/sites", undefined, { cookie });
	await authCall(
		"page without session",
		s.auth,
		"GET",
		`/${markers.path}`,
		undefined,
		{
			cookie: markers.cookie,
		},
	);
	await authCall(
		"claim limited",
		s.limited,
		"POST",
		"/v1/claim",
		claim(owner.token),
	);
	await authCall("sign-in limited", s.limited, "POST", "/v1/auth/sign-in", {
		email: owner.email,
		password: owner.password,
	});
	// The key routes and the identify secret (#55), on the app that holds
	// the key store. Each answer is kept, to check what it may and may not
	// hold.
	const keyAnswers: { label: string; text: string; status: number }[] = [];
	const keyCall = async (
		label: string,
		method: string,
		path: string,
		key: string,
		body?: unknown,
	) => {
		const res = await get(s.good, `${path}?k=${q}`, {
			method,
			headers: {
				"user-agent": markers.userAgent,
				"x-forwarded-for": markers.address,
				cookie: markers.cookie,
				authorization: `Bearer ${key}`,
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		keyAnswers.push({
			label,
			status: res.status,
			text: `${res.rawHeaders.join("\n")}\n${res.body.toString()}`,
		});
		return res;
	};
	const live = s.liveKey.key;
	const made = await keyCall("key create", "POST", "/v1/keys", live, {
		name: "Leak test key",
		scopes: ["read"],
	});
	const newKey = JSON.parse(made.body.toString()) as {
		id: string;
		key: string;
	};
	await keyCall("key create wider", "POST", "/v1/keys", live, {
		name: markers.body,
		scopes: ["revenue"],
	});
	await keyCall("key create invalid", "POST", "/v1/keys", live, {
		name: markers.body,
		scopes: [markers.key],
		[markers.body]: markers.key,
	});
	await keyCall("key list", "GET", "/v1/keys", live);
	await keyCall("key used", "GET", "/v1/sites", newKey.key);
	await keyCall("key write refused", "POST", "/v1/sites", newKey.key, {
		name: markers.body,
		slug: "leak-key",
		hostnames: ["leak-key.example.test"],
	});
	await keyCall("key revoke", "DELETE", `/v1/keys/${newKey.id}`, live);
	await keyCall("key revoked", "GET", "/v1/sites", newKey.key);
	const restricted = await testKey(s.keys, {
		scopes: ["read"],
		siteId: "00000000-0000-4000-8000-0000000000aa",
	});
	await keyCall(
		"key other site",
		"GET",
		`/v1/sites/${s.siteId}`,
		restricted.key,
	);
	await keyCall("key on session", "GET", "/v1/auth/session", live);
	await keyCall("key revoke unknown", "DELETE", "/v1/keys/zzzzzzzzzzzz", live);
	const firstSecret = await keyCall(
		"identify secret",
		"POST",
		`/v1/sites/${s.siteId}/identify-secret`,
		live,
	);
	const secondSecret = await keyCall(
		"identify secret rotated",
		"POST",
		`/v1/sites/${s.siteId}/identify-secret`,
		live,
	);
	// A Stripe signing secret stored (#42), and one in a body that is refused,
	// next to a marker. Neither may reach a line or an answer.
	// Storing a secret needs manage and revenue together (review of #42).
	const stripeKey = (await testKey(s.keys, { scopes: ["manage", "revenue"] }))
		.key;
	const stripeSecret = newSigningSecret();
	const refusedStripeSecret = `${newSigningSecret()} ${markers.key}`;
	await keyCall(
		"stripe secret",
		"PUT",
		`/v1/sites/${s.siteId}/stripe/test`,
		stripeKey,
		{
			endpoint_id: `we_${randomBytes(12).toString("hex")}`,
			event_types: stripeEventTypes(STRIPE_HANDLERS),
			signing_secret: stripeSecret,
		},
	);
	await keyCall(
		"stripe secret refused",
		"PUT",
		`/v1/sites/${s.siteId}/stripe/live`,
		stripeKey,
		{
			endpoint_id: markers.key,
			event_types: [markers.body],
			signing_secret: refusedStripeSecret,
		},
	);
	const keySecrets = {
		stripeKey,
		stripeSecret,
		refusedStripeSecret,
		liveKey: live,
		newKey: newKey.key,
		restrictedKey: restricted.key,
		liveHash: hashApiKey(live).toString("hex"),
		liveHash64: hashApiKey(live).toString("base64"),
		newHash: hashApiKey(newKey.key).toString("hex"),
		newHash64: hashApiKey(newKey.key).toString("base64"),
		firstIdentify: JSON.parse(firstSecret.body.toString()).secret as string,
		secondIdentify: JSON.parse(secondSecret.body.toString()).secret as string,
	};
	const secrets = {
		sessionCookie: cookie.slice("mm_session=".length),
		formSessionCookie: formCookie.slice("mm_session=".length),
		csrf,
		appSession: s.session.cookie.slice("mm_session=".length),
		appCsrf: s.session.csrf,
	};
	// The write buffer's trouble. The one event the failing app accepted is
	// waiting, so a second one is dropped, the flush fails, and the drain gives
	// up. Each event the buffer holds carries the markers in its name and
	// properties, and none of it may reach a line.
	for (const event of s.held) s.buffer.add(event);
	s.buffer.add({
		siteId: markers.key,
		type: "event",
		name: markers.body,
		receivedAt: new Date(),
		properties: { [markers.body]: markers.key, other: markers.cookie },
		hostname: null,
		path: null,
		params: {},
		hasClickId: false,
	});
	// One accepted and one dropped, with a buffer that holds one.
	expect(s.held).toHaveLength(1);
	await s.buffer.flush();
	await s.buffer.drain().catch(() => {});
	// The boot's partition check, with a missing month, strays, and a check
	// that cannot run and throws an error whose message holds the markers.
	const partitionStore = fakeStore();
	partitionStore.checkPartitions = async () => ({
		missingMonths: ["2027-01"],
		defaultPartitionRows: 7,
	});
	await reportPartitions(partitionStore, s.logger, new Date());
	class CatalogError extends Error {
		code = "42P01";
	}
	partitionStore.checkPartitions = async () => {
		throw new CatalogError(`catalog ${markers.body} ${markers.key}`);
	};
	await reportPartitions(partitionStore, s.logger, new Date());
	await driveJobs(s.logger);
	// One the app refuses and one the HTTP adapter refuses before the app runs.
	await sendRefused(s.good, `//${p}?q=${q}`);
	await sendRefused(s.good, `/${p}\\x?q=${q}`);
	// What the HTTP parser refuses before the adapter or the app runs.
	const m = markers;
	const carried = `User-Agent: ${m.userAgent}\r\nCookie: ${m.cookie}\r\nAuthorization: ${m.authorization}\r\nX-Forwarded-For: ${m.address}\r\nX-Request-Id: ${m.clientRequestId}\r\nConnection: close\r\n`;
	await rawSend(s.good, `GET /${p}?q=${q} HTTP/1.1\r\n${carried}\r\n`);
	await rawSend(
		s.good,
		`X${p.toUpperCase()} /${p}?q=${q} HTTP/1.1\r\nHost: 127.0.0.1\r\n${carried}\r\n`,
	);
	await rawSend(s.good, `${m.key}\r\n${m.body}\r\n${carried}\r\n`);
	await rawSend(
		s.good,
		`GET /${p} HTTP/1.1\r\nHost: 127.0.0.1\r\n${carried}X-Big: ${m.key}${"a".repeat(70_000)}\r\n\r\n`,
	);
	return { ...s, statuses, answers, secrets, keyAnswers, keySecrets };
}

/** Every line the job runner writes (#63), with the markers in each error. */
async function driveJobs(logger: Logger) {
	class JobFailed extends Error {
		code = "57P01";
	}
	const claims = [
		{
			kind: "claimed",
			claim: { startedAt: new Date(), name: "tidy", token: "a", attempts: 5 },
		},
		{
			kind: "claimed",
			claim: { startedAt: new Date(), name: "fine", token: "b", attempts: 1 },
		},
		{
			kind: "claimed",
			claim: { startedAt: new Date(), name: "fine", token: "c", attempts: 1 },
		},
		{ kind: "expired", name: "tidy", attempts: 5 },
	] as const;
	let claimed = 0;
	let finished = 0;
	const store: JobStore = {
		ensure: async () => {},
		claim: async () => claims[claimed++] ?? null,
		// The first success finds its claim taken over.
		succeed: async () => finished++ > 0,
		fail: async () => true,
		release: async () => true,
		list: async () => [],
		beat: async () => {},
		snapshot: async () => ({ now: new Date(), seenAt: null }),
	};
	const jobs = [
		{
			name: "tidy",
			summary: "Throws.",
			everyMs: 1000,
			run: async () => {
				throw new JobFailed(
					`job ${markers.body} ${markers.key} ${markers.address}`,
				);
			},
		},
		{ name: "fine", summary: "Works.", everyMs: 1000, run: async () => {} },
	];
	await createJobRunner({ store, jobs, logger }).tick();
	const down: JobStore = {
		...store,
		ensure: async () => {
			throw new JobFailed(`connect ${markers.address} ${markers.key}`);
		},
	};
	const failing = createJobRunner({
		store: down,
		jobs,
		logger,
		pollMs: 60_000,
	});
	failing.start();
	await new Promise<void>((done) => setImmediate(done));
	await failing.stop();
}

describe("logs hold nothing a visitor sent", () => {
	it("writes one request line per request and no marker appears in any line", async () => {
		const {
			lines,
			statuses,
			siteKey,
			answers,
			secrets,
			keyAnswers,
			keySecrets,
		} = await driveEverything();
		expect(statuses).toEqual({
			route: 200,
			validation: 400,
			reserved: 404,
			forwarded: 200,
			badGateway: 502,
			unexpected: 500,
			ingest: 202,
			ingestEvent: 202,
			ingestOtherOrigin: 202,
			ingestUnknownSite: 202,
			ingestDropped: 202,
			ingestExcluded: 202,
			ingestWriteFailed: 202,
			preflightAllowed: 204,
			preflightOther: 204,
			script: 200,
			totals: 200,
			siteCreated: 201,
			siteConflict: 409,
			siteInvalid: 400,
			siteList: 200,
			siteShowBadId: 400,
			siteUpdateMissing: 404,
			queryTotals: 200,
			querySeries: 200,
			queryBreakdown: 200,
			queryBadDimension: 400,
			queryUnknownSite: 404,
			queryTimeout: 504,
			queryUnexpected: 500,
			hostRefused: 403,
			otherAuthorization: 200,
			keyOfOtherShape: 401,
		});
		expect(keyAnswers.map((a) => `${a.label} ${a.status}`)).toEqual([
			"key create 201",
			"key create wider 403",
			"key create invalid 400",
			"key list 200",
			"key used 200",
			"key write refused 403",
			"key revoke 200",
			"key revoked 401",
			"key other site 404",
			"key on session 403",
			"key revoke unknown 404",
			"identify secret 200",
			"identify secret rotated 200",
			"stripe secret 200",
			"stripe secret refused 400",
		]);
		expect(answers.map((a) => `${a.label} ${a.status}`)).toEqual([
			"claim open 204",
			"claim wrong token 401",
			"claim invalid 400",
			"claim form from elsewhere 403",
			"claim form wrong token 303",
			"claim 204",
			"claim again 404",
			"sign-in wrong 401",
			"sign-in 200",
			"sign-in form 303",
			"session 200",
			"sign-out without csrf 403",
			"sign-out 204",
			"replayed 401",
			"page without session 303",
			"claim limited 429",
			"sign-in limited 429",
		]);
		// Seventy-one requests were made and each one wrote a line. The buffer
		// and the partition check wrote the rest, and the next test names them.
		// A test that sees no line proves nothing, so this guards the leak
		// check below.
		const kinds = lines.map((line) => JSON.parse(line).event as string);
		expect(kinds.filter((kind) => kind === "request")).toHaveLength(71);
		expect(lines).toHaveLength(71 + 14);
		const all = lines.join("\n");
		// No key, hash or identify secret is in any line (#55).
		for (const [name, value] of Object.entries(keySecrets)) {
			expect(value.length, name).toBeGreaterThan(20);
			expect(all, name).not.toContain(value);
		}
		// A key is in the one answer that made it, an identify secret in the
		// one answer that made it, and a hash in none. No answer holds a marker.
		const onlyIn: Record<string, string> = {
			newKey: "key create",
			firstIdentify: "identify secret",
			secondIdentify: "identify secret rotated",
		};
		for (const answer of keyAnswers) {
			for (const [name, value] of Object.entries(keySecrets)) {
				if (onlyIn[name] === answer.label) {
					expect(answer.text, `${answer.label} ${name}`).toContain(value);
					continue;
				}
				expect(answer.text, `${answer.label} ${name}`).not.toContain(value);
			}
			for (const [name, value] of Object.entries(markers)) {
				// The live key's name and a site's name are the body marker, on
				// purpose. They are stored text that these two lists show.
				if (name === "body" && ["key list", "key used"].includes(answer.label))
					continue;
				expect(answer.text, `${answer.label} ${name}`).not.toContain(value);
			}
			expect(answer.text, answer.label).not.toMatch(/[0-9a-f]{64}/);
		}
		// The site key is public, and it still never reaches a log line.
		expect(all).not.toContain(siteKey);
		for (const [name, value] of Object.entries(markers)) {
			expect(all, name).not.toContain(value);
		}
		// The bootstrap token, the email, the passwords and the session's
		// cookie and CSRF token are in no line (#47).
		for (const [name, value] of Object.entries({ ...owner, ...secrets })) {
			expect(value.length, name).toBeGreaterThan(10);
			expect(all, name).not.toContain(value);
		}
		// Nor in any answer of the claim, the sign-in or the sign-out. The
		// session route gives the email to the owner's own session, and to it
		// only.
		for (const answer of answers) {
			for (const [name, value] of Object.entries(owner)) {
				if (name === "email" && answer.label === "session") continue;
				expect(answer.text, `${answer.label} ${name}`).not.toContain(value);
			}
			for (const [name, value] of Object.entries(markers)) {
				expect(answer.text, `${answer.label} ${name}`).not.toContain(value);
			}
		}
		expect(answers.find((a) => a.label === "session")?.text).toContain(
			owner.email,
		);
		// The attempt limits know a client by a keyed hash of its address
		// (#164). Neither the address nor a hash of that shape is in a line or
		// an answer.
		expect(all).not.toMatch(/[0-9a-f]{64}/);
		for (const answer of answers) {
			expect(answer.text, answer.label).not.toMatch(/[0-9a-f]{64}/);
			expect(answer.text, answer.label).not.toContain("127.0.0.1");
		}
		// The peer address of the test client is not logged either.
		expect(all).not.toContain("127.0.0.1");
		expect(all).not.toContain("::1");
		// Nor any piece of the body or the path.
		expect(all).not.toContain(p);
		expect(all).not.toContain(q);
	});

	it("names the matched route pattern, and one fixed name for forwarded pages", async () => {
		const { lines } = await driveEverything();
		const all = lines.map((line) => JSON.parse(line));
		const others = all.filter((entry) => entry.event !== "request");
		expect(others.map((entry) => `${entry.level} ${entry.event}`)).toEqual([
			"info event_excluded",
			"warn event_buffer_dropped",
			"error event_buffer_flush_failed",
			"error event_buffer_drain_failed",
			"error event_buffer_flush_failed",
			"warn partitions_missing",
			"warn partitions_strays",
			"error partitions_check_failed",
			"warn job_failed",
			"error job_dead",
			"error job_claim_lost",
			"info job_done",
			"error job_dead",
			"error jobs_tick_failed",
		]);
		// A job line names the job, which is code's, and the class and code of
		// its error, never its message.
		const jobLines = others.filter((e) => String(e.event).startsWith("job"));
		expect(jobLines.map((e) => e.job)).toEqual([
			"tidy",
			"tidy",
			"fine",
			"fine",
			"tidy",
			undefined,
		]);
		expect(jobLines[0]).toMatchObject({
			error_class: "JobFailed",
			error_code: "57P01",
			count: 5,
		});
		expect(jobLines[4].error_class).toBe("LeaseExpired");
		expect(jobLines[5]).toMatchObject({
			error_class: "JobFailed",
			error_code: "57P01",
		});
		const failed = others.filter(
			(entry) => entry.event === "event_buffer_flush_failed",
		);
		expect(failed[0].error_class).toBe("DriverError");
		expect(failed[0].error_code).toBe("57P01");
		expect(others.find((e) => e.event === "event_excluded").count).toBe(1);
		const full = others.find((e) => e.event === "event_buffer_dropped");
		expect(full.count).toBe(1);
		expect(full.reason).toBe("buffer_full");
		expect(others.find((e) => e.event === "partitions_strays").count).toBe(7);
		const check = others.find((e) => e.event === "partitions_check_failed");
		expect(check.error_class).toBe("CatalogError");
		expect(check.error_code).toBe("42P01");
		const parsed = all.filter((entry) => entry.event === "request");
		const routes = parsed.map(
			(entry) => `${entry.method} ${entry.route} ${entry.status}`,
		);
		expect(routes).toEqual([
			"GET /health 200",
			"POST /__test/echo 400",
			"POST (reserved) 404",
			"POST (dashboard) 200",
			"POST (dashboard) 502",
			"POST /__test/boom/:id 500",
			"POST /api/event 202",
			"POST /api/event 202",
			"POST /api/event 202",
			"POST /api/event 202",
			"POST /api/event 202",
			"POST /api/event 202",
			"POST /api/event 202",
			"OPTIONS /api/event 204",
			"OPTIONS /api/event 204",
			"GET /script.js 200",
			"GET /v1/sites/summary 200",
			"POST /v1/sites 201",
			"POST /v1/sites 409",
			"POST /v1/sites 400",
			"GET /v1/sites 200",
			"GET /v1/sites/:id 400",
			"PATCH /v1/sites/:id 404",
			"POST /v1/sites/:id/query/totals 200",
			"POST /v1/sites/:id/query/timeseries 200",
			"POST /v1/sites/:id/query/breakdown 200",
			"POST /v1/sites/:id/query/breakdown 400",
			"POST /v1/sites/:id/query/totals 404",
			"POST /v1/sites/:id/query/totals 504",
			"GET (host) 403",
			"POST /v1/sites/:id/query/breakdown 500",
			"GET /v1/sites 200",
			"GET (gate) 401",
			"GET /v1/claim 204",
			"POST /v1/claim 401",
			"POST /v1/claim 400",
			"POST /v1/claim 403",
			"POST /v1/claim 303",
			"POST /v1/claim 204",
			"POST /v1/claim 404",
			"POST /v1/auth/sign-in 401",
			"POST /v1/auth/sign-in 200",
			"POST /v1/auth/sign-in 303",
			"GET /v1/auth/session 200",
			"POST (gate) 403",
			"POST /v1/auth/sign-out 204",
			"GET (gate) 401",
			"GET (sign-in) 303",
			"POST /v1/claim 429",
			"POST /v1/auth/sign-in 429",
			"POST /v1/keys 201",
			"POST /v1/keys 403",
			"POST /v1/keys 400",
			"GET /v1/keys 200",
			"GET /v1/sites 200",
			"POST (gate) 403",
			"DELETE /v1/keys/:id 200",
			"GET (gate) 401",
			"GET (gate) 404",
			"GET (gate) 403",
			"DELETE /v1/keys/:id 404",
			"POST /v1/sites/:id/identify-secret 200",
			"POST /v1/sites/:id/identify-secret 200",
			"PUT /v1/sites/:id/stripe/:mode 200",
			"PUT /v1/sites/:id/stripe/:mode 400",
			"GET (refused) 400",
			"undefined (refused) 400",
			"undefined (refused) 400",
			"undefined (malformed) 400",
			"undefined (malformed) 400",
			"undefined (malformed) 400",
		]);
		const unexpected = parsed.find((entry) => entry.status === 500);
		expect(unexpected.error_class).toBe("DriverError");
		expect(unexpected.error_code).toBe("23505");
		expect(unexpected.level).toBe("error");
		for (const entry of parsed) {
			expect(entry.event).toBe("request");
			expect(entry.request_id).toMatch(/^[0-9a-f-]{36}$/);
			// The adapter refuses before the app runs, so it has no method or timer.
			if (entry.method !== undefined) {
				expect(typeof entry.duration_ms).toBe("number");
			}
			expect(new Date(entry.time).toString()).not.toBe("Invalid Date");
		}
	});

	it("writes only the fields this test lists", async () => {
		const { lines } = await driveEverything();
		for (const line of lines) {
			for (const key of Object.keys(JSON.parse(line))) {
				expect(COVERED_FIELDS, key).toContain(key);
			}
		}
	});
});

describe("an event the database refuses", () => {
	it("is logged as a count, a reason and a code and nothing of the event", async () => {
		vi.useFakeTimers();
		try {
			const lines: string[] = [];
			const logger = createLogger((line) => lines.push(line));
			const store = fakeStore();
			const insert = store.insertBatch;
			store.insertBatch = async (batch) => {
				if (batch.some((e) => e.name === markers.body)) {
					throw new DataRefusedError("22P05");
				}
				return insert(batch);
			};
			const buffer = createEventBuffer({ store, logger });
			const event = (name: string): NewEvent => ({
				siteId: markers.key,
				type: "event",
				name,
				receivedAt: new Date(),
				properties: { [markers.query]: markers.cookie },
				hostname: null,
				path: markers.path,
				params: {},
				hasClickId: false,
			});
			buffer.add(event("fine"));
			buffer.add(event(markers.body));
			await vi.advanceTimersByTimeAsync(2_000);
			await buffer.drain();
			const parsed = lines.map((line) => JSON.parse(line));
			expect(parsed).toHaveLength(1);
			expect(parsed[0]).toMatchObject({
				level: "warn",
				event: "event_buffer_dropped",
				count: 1,
				reason: "unstorable",
				error_class: "DataRefusedError",
				error_code: "22P05",
			});
			const all = lines.join("\n");
			for (const [name, value] of Object.entries(markers)) {
				expect(all, name).not.toContain(value);
			}
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("the address and the user agent of an event", () => {
	// The listener of a test always has the loopback peer, so these go to the
	// app in process with a peer address chosen here.
	const planted = {
		address: "198.51.100.211",
		forged: "198.51.100.212",
		userAgent: `Planted/${hex(5)}`,
	};

	async function run(trusted: string[]) {
		const { logger, lines } = captureLogger();
		const sites = fakeSiteStore("extended");
		const site = await sites.create({
			...NEW_SITE,
			slug: "peer",
			name: "Peer",
			hostnames: ["peer.example.test"],
		});
		const store = fakeStore();
		const app = createApp(
			testOptions({
				dashboardOrigin: "http://127.0.0.1:9",
				logger,
				sites,
				store,
				visitors: createVisitorResolver({
					store,
					trusted: createTrustedProxies(trusted),
					watch: createAddressWatch({ logger }),
				}),
			}),
		);
		const statuses = new Set<number>();
		for (let i = 0; i < 60; i++) {
			const body = JSON.stringify({
				site: site.siteKey,
				type: "pageview",
				url: "https://peer.example.test/",
			});
			const res = await requestFromPeer(app, planted.address, "/api/event", {
				method: "POST",
				headers: {
					"content-type": "text/plain",
					"user-agent": planted.userAgent,
					"x-forwarded-for": planted.forged,
					"x-real-ip": planted.forged,
					forwarded: `for=${planted.forged}`,
				},
				body,
			});
			statuses.add(res.status);
		}
		return { lines, store, statuses };
	}

	it.each([
		["no trusted proxy", []],
		["a trusted proxy that is the peer", ["198.51.100.211"]],
	])("is in no log line, with %s", async (_what, trusted) => {
		const { lines, store, statuses } = await run(trusted);
		expect([...statuses]).toEqual([202]);
		// 60 requests, and the one-address warning, which is logged once.
		expect(lines.filter((l) => JSON.parse(l).event === "request")).toHaveLength(
			60,
		);
		expect(
			lines.filter((l) => JSON.parse(l).event === "one_address_raised"),
		).toHaveLength(1);
		const all = lines.join("\n");
		for (const value of Object.values(planted))
			expect(all).not.toContain(value);
		// Nor on the event or the session that goes to the store.
		const held = JSON.stringify(store.events);
		for (const value of Object.values(planted))
			expect(held).not.toContain(value);
	});
});

describe("the test event marks log line (#38)", () => {
	it("holds the class and the code of a failure and never its message or a site", async () => {
		const marker = `mk${randomBytes(8).toString("hex")}`;
		const lines: string[] = [];
		const { createTestEventMarks } = await import("./test-event-marks.js");
		const { createLogger } = await import("./log.js");
		const marks = createTestEventMarks({
			sites: {
				recordTestEvents: async () => {
					throw Object.assign(new Error(`password=${marker}`), {
						code: "57P01",
					});
				},
			},
			logger: createLogger((line) => lines.push(line)),
		});
		const siteId = "00000000-0000-4000-8000-0000000000aa";
		marks.add(siteId, new Date());
		await marks.flush();
		expect(lines).toHaveLength(1);
		const entry = JSON.parse(lines[0] as string);
		expect(entry.event).toBe("test_event_marks_failed");
		expect(entry.error_class).toBe("Error");
		expect(entry.error_code).toBe("57P01");
		expect(entry.count).toBe(1);
		expect(lines[0]).not.toContain(marker);
		expect(lines[0]).not.toContain(siteId);
	});
});

describe("the tracking plans' log line (#192)", () => {
	it("holds the class and the code of a failed reload and never a site, a name or a message", async () => {
		const marker = `mk${randomBytes(8).toString("hex")}`;
		const lines: string[] = [];
		const { createTrackingPlans } = await import("./tracking-plans.js");
		const { createLogger } = await import("./log.js");
		const siteId = "00000000-0000-4000-8000-0000000000ab";
		const plans = createTrackingPlans({
			store: {
				strictRules: async () => {
					throw Object.assign(
						new Error(`event ${marker} of ${siteId} password=${marker}`),
						{ code: "57P01" },
					);
				},
			},
			logger: createLogger((line) => lines.push(line)),
		});
		expect(await plans.reload()).toBe(false);
		expect(await plans.reload(siteId)).toBe(false);
		expect(lines).toHaveLength(2);
		for (const line of lines) {
			const entry = JSON.parse(line);
			expect(Object.keys(entry).sort()).toEqual([
				"error_class",
				"error_code",
				"event",
				"level",
				"time",
			]);
			expect(entry.event).toBe("tracking_plans_reload_failed");
			expect(entry.error_class).toBe("Error");
			expect(entry.error_code).toBe("57P01");
			expect(line).not.toContain(marker);
			expect(line).not.toContain(siteId);
		}
	});
});

describe.each(["name_register_read_failed", "site_lookup_failed"])(
	"an ingest read failure %s (#180, #206)",
	(event) => {
		it("is logged by its class and code under its own name, with no site, name, key or message", async () => {
			const { logger, lines } = captureLogger();
			const sites = fakeSiteStore("extended");
			const site = await sites.create({
				timeZone: "UTC",
				baseCurrency: "USD",
				settings: {},
				slug: "register",
				name: "Register",
				hostnames: ["register.test"],
			});
			const store = fakeStore();
			class DriverError extends Error {
				code = "57P01";
			}
			const fail = async (): Promise<never> => {
				throw new DriverError(`${site.id} ${markers.body} ${markers.key}`);
			};
			if (event === "site_lookup_failed") sites.findBySiteKey = fail;
			else store.readRegister = fail;
			const app = createApp(
				testOptions({
					dashboardOrigin: "http://127.0.0.1:9",
					logger,
					sites,
					store,
				}),
			);
			const text = JSON.stringify({
				site: site.siteKey,
				type: "event",
				name: `n${markers.body}`,
				url: `https://register.test/${markers.path}`,
				properties: { [markers.key]: markers.body },
			});
			await requestFromPeer(app, markers.address, "/api/event", {
				method: "POST",
				headers: {
					"content-type": "text/plain",
					"user-agent": BROWSER_USER_AGENT,
				},
				body: text,
			});
			const parsed = lines.map((line) => JSON.parse(line));
			const failed = parsed.filter((entry) => entry.event !== "request");
			expect(failed).toHaveLength(1);
			expect(Object.keys(failed[0]).sort()).toEqual([
				"error_class",
				"error_code",
				"event",
				"level",
				"request_id",
				"time",
			]);
			expect(failed[0]).toMatchObject({
				level: "error",
				event,
				error_class: "DriverError",
				error_code: "57P01",
			});
			const all = lines.join("\n");
			for (const value of Object.values(markers)) {
				expect(all).not.toContain(value);
			}
			expect(all).not.toContain(site.id);
			expect(all).not.toContain(site.siteKey);
		});
	},
);

describe("a failed-signature write that fails (review of #42)", () => {
	it("is logged by its class and code, with nothing from the request, and the delivery is answered", async () => {
		const { logger, lines } = captureLogger();
		const sites = fakeSiteStore("extended");
		const site = await sites.create({
			slug: "leak-stripe",
			name: "Leak",
			hostnames: ["leak-stripe.example.test"],
			timeZone: "UTC",
			baseCurrency: "EUR",
			settings: {},
		});
		const secrets = fakeStripeSecretStore();
		const encryptionKey = randomBytes(32).toString("hex");
		await secrets.put(
			site.id,
			false,
			sealStripeSecret(
				createSecretBox(encryptionKey),
				site.id,
				false,
				newSigningSecret(),
			),
			new Date(),
		);
		class DriverError extends Error {
			code = "57P01";
		}
		secrets.markFailed = async () => {
			throw new DriverError(`write ${site.id} ${markers.body}`);
		};
		const served = await serveApp(
			createApp(
				testOptions({
					dashboardOrigin: "http://127.0.0.1:9",
					logger,
					sites,
					encryptionKey,
					stripeSecrets: secrets,
				}),
			),
			logger,
		);
		cleanups.push(served.close);
		const t = Math.floor(Date.now() / 1000);
		const res = await get(
			served.port,
			`/v1/integrations/stripe/${site.id}?k=${markers.query}`,
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					"stripe-signature": `t=${t},v1=${"0".repeat(64)}`,
					"user-agent": markers.userAgent,
					"x-forwarded-for": markers.address,
				},
				body: JSON.stringify({ [markers.body]: markers.key }),
			},
		);
		expect(res.status).toBe(400);
		await new Promise((resolve) => setTimeout(resolve, 20));
		const parsed = lines.map((line) => JSON.parse(line));
		expect(
			parsed.map((entry) => `${entry.level} ${entry.event}`).sort(),
		).toEqual(["info request", "warn stripe_failure_write_failed"]);
		expect(
			parsed.find((e) => e.event === "stripe_failure_write_failed"),
		).toMatchObject({ error_class: "DriverError", error_code: "57P01" });
		const all = lines.join("\n");
		for (const value of Object.values(markers)) {
			expect(all).not.toContain(value);
		}
		expect(all).not.toContain(site.id);
	});
});

describe("a last-used write that fails (#165)", () => {
	it("is logged by its class and code, with no key, and the request is served", async () => {
		const { logger, lines } = captureLogger();
		const keys = fakeKeyStore();
		class DriverError extends Error {
			code = "57P01";
		}
		const key = await testKey(keys, { scopes: ["read"] });
		keys.markKeyUsed = async () => {
			throw new DriverError(`write ${key.key} ${markers.body}`);
		};
		const served = await serveApp(
			createApp(
				testOptions({ dashboardOrigin: "http://127.0.0.1:9", logger, keys }),
			),
			logger,
		);
		cleanups.push(served.close);
		const res = await get(served.port, `/v1/sites?k=${markers.query}`, {
			headers: key.headers,
		});
		expect(res.status).toBe(200);
		await new Promise((resolve) => setTimeout(resolve, 20));
		const parsed = lines.map((line) => JSON.parse(line));
		expect(
			parsed.map((entry) => `${entry.level} ${entry.event}`).sort(),
		).toEqual(["info request", "warn key_used_write_failed"]);
		const failed = parsed.find((e) => e.event === "key_used_write_failed");
		expect(failed).toMatchObject({
			error_class: "DriverError",
			error_code: "57P01",
		});
		const all = lines.join("\n");
		for (const value of [key.key, key.id, markers.body, markers.query]) {
			expect(all).not.toContain(value);
		}
	});
});

describe("the drops of ingest and their counts (#66)", () => {
	it("leave no marker, no address and no site in any line, for every kind of drop", async () => {
		const { logger, lines } = captureLogger();
		const sites = fakeSiteStore("extended");
		const site = await sites.create({
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: { address_event_burst: 10 },
			slug: "drops",
			name: "Drops",
			hostnames: ["drops.test"],
		});
		const noted: string[] = [];
		const app = createApp(
			testOptions({
				dashboardOrigin: "http://127.0.0.1:9",
				logger,
				sites,
				drops: { note: (_siteId, reason) => noted.push(reason) },
			}),
		);
		const body = (over: Record<string, unknown>) =>
			JSON.stringify({
				site: site.siteKey,
				type: "event",
				name: `n${markers.body}`,
				url: `https://drops.test/${markers.path}?q=${markers.query}`,
				properties: { [markers.key]: markers.body },
				...over,
			});
		const send = (text: string) =>
			requestFromPeer(app, markers.address, `/api/event?${markers.query}`, {
				method: "POST",
				headers: {
					"content-type": "text/plain",
					"user-agent": markers.userAgent,
					cookie: markers.cookie,
					authorization: markers.authorization,
					"x-forwarded-for": markers.address,
				},
				body: text,
			});
		await send(body({ url: `https://${markers.path}.test/x` }));
		await send(body({ name: `${markers.body}${"x".repeat(200)}` }));
		await send(
			body({ properties: { k: `${markers.body}${"v".repeat(500)}` } }),
		);
		await send(body({ site: `mm_${markers.body}` }));
		await send(`{${markers.body}`);
		for (let i = 0; i < 15; i++) await send(body({}));
		expect(new Set(noted)).toEqual(
			new Set([
				"hostname_not_allowed",
				"name_too_long",
				"property_value_too_long",
				"unknown_site",
				"not_json",
				"address_rate",
			]),
		);
		const all = lines.join("\n");
		for (const value of Object.values(markers)) {
			expect(all).not.toContain(value);
		}
		expect(all).not.toContain(site.id);
		expect(all).not.toContain(site.siteKey);
	});

	it("log a failed write of the counts by its class and code, with no site and no reason", async () => {
		const marker = `mk${hex(8)}`;
		const { createDropCounter } = await import("./drops.js");
		const lines: string[] = [];
		const counter = createDropCounter({
			store: {
				addDrops: async () => {
					throw Object.assign(new Error(`password=${marker}`), {
						code: "57P01",
					});
				},
			},
			logger: createLogger((line) => lines.push(line)),
		});
		const siteId = "00000000-0000-4000-8000-0000000000ab";
		counter.note(siteId, "hostname_not_allowed");
		await counter.flush();
		expect(lines).toHaveLength(1);
		const entry = JSON.parse(lines[0] as string);
		expect(Object.keys(entry).sort()).toEqual([
			"count",
			"error_class",
			"error_code",
			"event",
			"level",
			"time",
		]);
		expect(entry.event).toBe("drop_counts_failed");
		expect(lines[0]).not.toContain(marker);
		expect(lines[0]).not.toContain(siteId);
	});

	it("log what a drain could not write as a count alone (the review of #66)", async () => {
		const marker = `mk${hex(8)}`;
		const { createDropCounter } = await import("./drops.js");
		const lines: string[] = [];
		const counter = createDropCounter({
			store: {
				addDrops: async () => {
					throw Object.assign(new Error(`password=${marker}`), {
						code: "57P01",
					});
				},
			},
			logger: createLogger((line) => lines.push(line)),
		});
		const siteId = "00000000-0000-4000-8000-0000000000ac";
		counter.note(siteId, "hostname_not_allowed");
		await counter.drain();
		const last = JSON.parse(lines.at(-1) as string);
		expect(Object.keys(last).sort()).toEqual([
			"count",
			"event",
			"level",
			"time",
		]);
		expect(last).toMatchObject({ event: "drop_counts_unwritten", count: 1 });
		expect(lines.join("\n")).not.toContain(marker);
		expect(lines.join("\n")).not.toContain(siteId);
	});
});

describe("a key the schema does not take (#305)", () => {
	it("is named by where it is, and the key reaches no answer and no line", async () => {
		const { logger, lines } = captureLogger();
		const owners = fakeOwnerStore();
		const session = await ownerSession(owners);
		const sites = fakeSiteStore("extended");
		const site = await sites.create({
			...NEW_SITE,
			slug: "unknown-keys",
			name: "Unknown keys",
			hostnames: ["unknown.example.test"],
		});
		const app = createApp(
			testOptions({
				// Nothing is forwarded. No dashboard listens here.
				dashboardOrigin: "http://127.0.0.1:9",
				logger,
				owners,
				sites,
				mount: (v) => {
					const search = createRoute({
						method: "get",
						path: "/__test/strict-query",
						request: { query: z.object({ n: z.string() }).strict() },
						responses: {
							200: {
								description: "ok",
								content: {
									"application/json": {
										schema: z.object({ ok: z.boolean() }),
									},
								},
							},
						},
					});
					v.openapi(search, (c) => c.json({ ok: true }, 200));
				},
			}),
		);
		const served = await serveApp(app, logger);
		cleanups.push(served.close);
		// Hostile keys, built at runtime. A long one, one with control
		// characters and a line break, and one shaped like a secret.
		const hostile = [
			`long${hex(4)}${"q".repeat(9_000)}`,
			`ctl${hex(4)}\u0000\u001b[2J\n\r‮`,
			["sk", "live", hex(12)].join("_"),
		];
		const json = { ...session.headers, "content-type": "application/json" };
		const answers: {
			label: string;
			status: number;
			body: string;
			fields: string[];
		}[] = [];
		const named: Record<string, string[]> = {
			"site create, top": ["(unknown)"],
			"site create, in a rule": ["settings.traffic_rules[].(unknown)"],
			"tracking plan, in an event": ["events[].(unknown)"],
			query: ["(unknown)"],
		};
		for (const key of hostile) {
			for (const [label, path, method, body] of [
				[
					"site create, top",
					"/v1/sites",
					"POST",
					{
						name: "A",
						slug: `a-${hex(3)}`,
						hostnames: ["a.example.test"],
						[key]: markers.body,
					},
				],
				[
					"site create, in a rule",
					"/v1/sites",
					"POST",
					{
						name: "A",
						slug: `a-${hex(3)}`,
						hostnames: ["a.example.test"],
						settings: {
							traffic_rules: [
								{
									name: "office",
									action: "internal",
									marker: "m",
									[key]: markers.body,
								},
							],
						},
					},
				],
				[
					"tracking plan, in an event",
					`/v1/sites/${site.id}/tracking-plan`,
					"PUT",
					{ events: { signup: { description: "A.", [key]: markers.body } } },
				],
				[
					"query",
					`/__test/strict-query?n=1&${encodeURIComponent(key)}=${markers.query}`,
					"GET",
					undefined,
				],
			] as const) {
				const res = await get(served.port, path, {
					method,
					headers: json,
					...(body === undefined ? {} : { body: JSON.stringify(body) }),
				});
				answers.push({
					label,
					status: res.status,
					body: `${res.body.toString()}\n${res.rawHeaders.join("\n")}`,
					fields: named[label] ?? [],
				});
			}
		}
		for (const answer of answers) {
			expect(answer.status, answer.label).toBe(400);
			const error = JSON.parse(answer.body.split("\n")[0] as string).error;
			expect(error.code, answer.label).toBe("validation_failed");
			expect(error.fields, answer.label).toEqual(answer.fields);
		}
		const all = `${lines.join("\n")}\n${answers.map((a) => a.body).join("\n")}`;
		for (const key of hostile) expect(all).not.toContain(key);
		for (const part of [
			"qqqqqqqq",
			"ctl",
			"sk_live",
			markers.body,
			markers.query,
		]) {
			expect(all, part).not.toContain(part);
		}
		// One request line for each, and nothing else.
		expect(lines).toHaveLength(answers.length);
		for (const line of lines) {
			expect(JSON.parse(line)).toMatchObject({ event: "request", status: 400 });
		}
	});
});
