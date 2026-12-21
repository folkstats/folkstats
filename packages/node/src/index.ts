import { randomUUID } from "node:crypto";
import {
	type ClientRequest,
	request as httpRequest,
	type IncomingMessage,
} from "node:http";
import { request as httpsRequest } from "node:https";
import {
	isServerEvent,
	isTraits,
	MAX_BODY_BYTES,
	MAX_SITE_KEY,
	wireBytes,
} from "./check.js";
import {
	clientOf,
	type IdentifyOptions,
	type IncomingRequest,
	isUserId,
} from "./identify.js";
import {
	type PageRequestOptions,
	type PageRequestResult,
	pageRequestAnswerOf,
	pageRequestBody,
} from "./page-request.js";
import {
	type RevenueEventInput,
	type RevenueResult,
	revenueAnswerOf,
	toRevenueWire,
} from "./revenue.js";

export {
	CHECKOUT_IDS_HEADER,
	type CheckoutMetadata,
	type CheckoutMetadataOptions,
	checkoutIds,
	checkoutMetadata,
	idsForRevenue,
	type TaggedCheckoutMetadata,
} from "./checkout.js";
export {
	type IdentifyOptions,
	type IncomingRequest,
	identifyProof,
	type ProofOptions,
} from "./identify.js";
export {
	PAGE_REQUEST_OUTCOMES,
	type PageRequestFailure,
	type PageRequestOptions,
	type PageRequestOutcome,
	type PageRequestResult,
} from "./page-request.js";
export {
	REVENUE_OUTCOMES,
	REVENUE_TYPES,
	type RevenueEventInput,
	type RevenueFailure,
	type RevenueOutcome,
	type RevenueResult,
	type RevenueType,
} from "./revenue.js";

/**
 * The Node SDK of Folkstats (#73). It sends server events, what a
 * site's own backend knows happened with no browser behind it, to
 * `POST /v1/events`.
 *
 * - `track` checks an event against the rules of the server's schema (see
 *   `check.ts`), puts it in a queue and returns at once. It never throws and
 *   never waits for the network. An event the server would refuse is dropped
 *   alone and reported, because the server refuses a whole batch for one.
 * - The queue is sent in batches of at most `batchSize` events and at most the
 *   server's body cap in bytes: when a batch is full, on an interval, on
 *   `flush`, and when the process runs out of work (`beforeExit`).
 * - Every request has a time limit. A batch that fails for the network or the
 *   server is tried again a few times with the same idempotency keys, so the
 *   server writes each event once, and is then dropped.
 * - A request sent in the background does not keep the process alive. When
 *   the process runs out of work, and on `shutdown`, what is left is sent
 *   under one deadline, `closeTimeoutMs`. Once a batch gets no answer then,
 *   the rest is dropped and reported rather than tried in turn.
 * - Nothing here throws into the host application, prints anything or logs
 *   anything. A problem is passed to `onError` when one is given, with a
 *   reason and a count and never the key, the address or an event.
 * - A site's tracking plan in strict mode, and its caps on names and keys,
 *   apply to server events too (#196). The server stores the rest of the
 *   batch, and what it refused or stored without a property is reported as
 *   `refused` or `properties_removed`, with the server's reason as `cause`.
 *
 * Since #83 it also proves identifies. `identifyProof` makes the proof a
 * signed-in page passes to the tracker's `identify`, and `client.identify`
 * links the session of an incoming request to a user from the backend, with
 * the address and the user agent of that request, through
 * `POST /v1/identify`. Neither throws, prints or logs.
 *
 * Since #89 `client.pageRequest` reports a page request the site's own server
 * served, with the browser's address and user agent, through
 * `POST /v1/page-requests`, so visits are counted with no script. It does
 * not throw, print or log either.
 *
 * It uses Node's own `http`, `https` and `crypto` and has no runtime
 * dependency.
 */

/** Why events were dropped. */
export type ProblemReason =
	/** The options were not usable, so the client sends nothing. */
	| "invalid_options"
	/** An event did not have the shape the server takes. It was not sent. */
	| "invalid_event"
	/** The queue held `maxQueue` events already. */
	| "queue_full"
	/** `track` was called after `shutdown`. */
	| "closed"
	/** Every try ran past its time limit, or the close deadline ran out. */
	| "timeout"
	/** No answer: the connection was refused or reset, or the answer was not HTTP. */
	| "network"
	/** The server answered 5xx, 408 or 429 on every try. */
	| "server_error"
	/**
	 * The server refused events. With `status`, it refused the whole batch,
	 * such as with 400, 401, 403 or a redirect, and it is not retried. With
	 * `cause`, it took the batch and refused some of its events because of the
	 * site's tracking plan or its caps on names (#196). Those were not stored,
	 * and a retry is judged again.
	 */
	| "refused"
	/**
	 * The server took the batch and dropped some of its events: a site key that
	 * names no site, an archived site, or a path the site excludes.
	 */
	| "dropped"
	/**
	 * The server stored some events without some of their properties, because
	 * of the site's tracking plan or its cap on keys (#196), or because a
	 * property was named `__proto__` (#176). `dropped` is 0, `events` counts
	 * them and `cause` says why.
	 */
	| "properties_removed";

/** Why the server refused an event of a batch it took (#196). */
export type RefusalCause = "undeclared_event" | "event_name_cap" | "internal";
/** Why the server removed a property of an event it stored (#196, #176). */
export type RemovalCause =
	| "undeclared_property"
	| "property_type"
	| "property_key_cap"
	| "property_key_reserved";

const REFUSAL_CAUSES: readonly RefusalCause[] = [
	"undeclared_event",
	"event_name_cap",
	"internal",
];
const REMOVAL_CAUSES: readonly RemovalCause[] = [
	"undeclared_property",
	"property_type",
	"property_key_cap",
	"property_key_reserved",
];

export interface Problem {
	reason: ProblemReason;
	/** How many events were dropped. 0 for `properties_removed`, whose events were stored. */
	dropped: number;
	/** The status of the last answer, for `server_error` and `refused` of a whole batch. */
	status?: number;
	/**
	 * The server's reason, for `refused` of some events of a batch it took and
	 * for `properties_removed` (#196). A fixed word, never text from an event.
	 */
	cause?: RefusalCause | RemovalCause;
	/** For `properties_removed`, how many stored events lost a property for `cause`. */
	events?: number;
}

export interface ClientOptions {
	/** The address of the Folkstats server, such as `https://metrics.example.com`. */
	url: string;
	/** An API key with the `ingest` scope. Read it from the environment, never from source. */
	apiKey: string;
	/** The public key of the site the events belong to, unless an event names another. */
	site: string;
	/** Events in one request, 1 to 100. Default 20. */
	batchSize?: number;
	/** How long an event may wait in the queue before it is sent. Default 5000 ms. */
	flushIntervalMs?: number;
	/** The time limit of one request. Default 5000 ms. */
	timeoutMs?: number;
	/** How many more times a failed batch is sent. Default 2. */
	retries?: number;
	/** The wait before the first retry, doubled for each one after. Default 500 ms. */
	retryDelayMs?: number;
	/** The most events held in memory. A new event past it is dropped. Default 1000. */
	maxQueue?: number;
	/** Send what is queued when the process runs out of work. Default true. */
	flushOnExit?: boolean;
	/**
	 * How long the flush when the process runs out of work, and `shutdown`,
	 * may take in all, 1 to 600000 ms. What is not sent by then is dropped
	 * and reported. Default 2000 ms.
	 */
	closeTimeoutMs?: number;
	/**
	 * Told about dropped events, and about properties the server removed. An
	 * error it throws, or a promise it rejects, is ignored.
	 */
	onError?: (problem: Problem) => unknown;
}

export interface TrackEvent {
	/** Set only for an action by an agent. The default for each event is person. */
	kind?: "agent";
	/** Backend-only label. Never copy a value from the incoming request. */
	marker?: string;
	/** What happened, such as `signup`. 1 to 120 characters, no control character. */
	name: string;
	/** Your own id for the account the event is about. 1 to 256 characters, no control character. */
	userId: string;
	/**
	 * A flat map of strings, numbers and booleans. At most 30 entries, keys
	 * up to 64 characters and strings up to 500.
	 */
	properties?: Record<string, string | number | boolean>;
	/** The absolute `http` or `https` address of the page the event belongs to, if any. */
	url?: string;
	/**
	 * When it happened, a `Date` or an ISO time with `Z` or an offset. The
	 * server keeps a time up to 24 hours old and replaces any other with the
	 * time it received the event. Default now.
	 */
	time?: Date | string;
	/** Made for you unless given. Give your own to make a retry of your own safe. */
	idempotencyKey?: string;
	/** Another site's public key, in place of the client's `site`. */
	site?: string;
}

/** What the server answered for an identify (#83). */
export const IDENTIFY_OUTCOMES = [
	"linked",
	"already_linked",
	"shared",
	"no_session",
	"session_ended",
	"session_not_stored",
	"shared_visitor",
	"invalid_user_id",
] as const;
export type IdentifyOutcome = (typeof IDENTIFY_OUTCOMES)[number];

/** Why an identify got no answer from the server. Nothing was linked. */
export type IdentifyFailure =
	/** The client's options are not usable. Nothing was sent. */
	| "invalid_options"
	/** The request held no address to send. Nothing was sent. */
	| "no_address"
	/** The request ran past `timeoutMs`. */
	| "timeout"
	/** No answer: the connection was refused or reset, or the answer was not HTTP. */
	| "network"
	/** The server answered 5xx, 408 or 429. Not retried. */
	| "server_error"
	/** The server refused the request, such as with 400, 401, 403 or 404, or a redirect. */
	| "refused"
	/** A 2xx answer without an outcome the SDK knows. */
	| "bad_answer";

export interface IdentifyResult {
	outcome: IdentifyOutcome | IdentifyFailure;
	/** The status of the answer, for `server_error` and `refused`. */
	status?: number;
	/**
	 * What the server did with the traits (#178), when it was sent some. How
	 * many it stored, how many it dropped because the site does not name
	 * their key, and how many because they held an email address.
	 */
	traits?: { stored: number; notAllowed: number; email: number };
	/** True when the traits given would be refused, so they were not sent. */
	traitsLeftOut?: true;
}

export interface MetricsClient {
	/** Queues one event. Never throws and never waits. */
	track(event: TrackEvent): void;
	/** Sends everything queued so far. Resolves when it is sent or dropped. Never rejects. */
	flush(): Promise<void>;
	/**
	 * Sends what is queued within `closeTimeoutMs`, stops the timer and takes
	 * no more events. Never rejects.
	 */
	shutdown(): Promise<void>;
	/**
	 * Links the visitor's open session to your user id (#83), from the
	 * address and the user agent of an incoming request of a person your
	 * backend has signed in. One request to `POST /v1/identify`, with the
	 * time limit `timeoutMs` and no retry. Resolves with the server's outcome
	 * or why there was none. Never rejects and never throws.
	 */
	identify(
		request: IncomingRequest,
		userId: string,
		options?: IdentifyOptions,
	): Promise<IdentifyResult>;
	/**
	 * Reports one movement of money (#14) to `POST /v1/revenue`. The client's
	 * key needs the `revenue` scope. One request with the time limit
	 * `timeoutMs` and no retry. A retry of your own is safe, because the
	 * server writes one row for a money object. Resolves with the server's
	 * outcome or why there was none. Never rejects and never throws.
	 */
	revenue(event: RevenueEventInput): Promise<RevenueResult>;
	/**
	 * Reports a page request your server served (#89) to
	 * `POST /v1/page-requests`, from the incoming request: the page, its
	 * referrer, the browser's address and user agent, and its Global Privacy
	 * Control signal. A method other than GET, or a prefetch, is
	 * `skipped` and nothing is sent. One request with the time limit
	 * `timeoutMs` and no retry. Resolves with the server's outcome or why
	 * there was none. Never rejects and never throws. Call it after your
	 * answer is sent, so the page never waits for it.
	 */
	pageRequest(
		request: IncomingRequest,
		options?: PageRequestOptions,
	): Promise<PageRequestResult>;
}

/** What one event looks like on the wire. */
interface WireEvent {
	kind?: unknown;
	marker?: unknown;
	site: unknown;
	type: "event";
	name: unknown;
	user_id: unknown;
	idempotency_key: unknown;
	url?: unknown;
	properties?: Record<string, unknown>;
	time?: unknown;
}

interface Queued {
	wire: WireEvent;
	bytes: number;
}

interface Settings {
	batchSize: number;
	flushIntervalMs: number;
	timeoutMs: number;
	retries: number;
	retryDelayMs: number;
	maxQueue: number;
	closeTimeoutMs: number;
}

const MAX_BATCH = 100;
/** The most bytes of an answer that are read, enough for every count of it. */
const MAX_ANSWER_BYTES = 4096;
/** `{"events":[` and `]}`. */
const BODY_WRAPPER_BYTES = 13;

function whole(
	value: unknown,
	fallback: number,
	low: number,
	high: number,
): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isInteger(value)) {
		throw new Error("not a whole number");
	}
	if (value < low || value > high) throw new Error("out of range");
	return value;
}

/** A copy that holds every own key as a property, `__proto__` included. */
function copyOf(properties: object): Record<string, unknown> {
	const copy: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(properties)) {
		Object.defineProperty(copy, key, {
			value,
			enumerable: true,
			writable: true,
			configurable: true,
		});
	}
	return copy;
}

/** The event as the server takes it, or null when the server would refuse it. Never throws. */
function toWire(event: TrackEvent, site: string): Queued | null {
	try {
		if (typeof event !== "object" || event === null) return null;
		const { name, userId, properties, url, time, idempotencyKey } = event;
		const wire: WireEvent = {
			site: event.site ?? site,
			type: "event",
			name,
			user_id: userId,
			idempotency_key:
				idempotencyKey === undefined ? randomUUID() : idempotencyKey,
		};
		if (event.marker !== undefined) wire.marker = event.marker;
		if (event.kind !== undefined) wire.kind = event.kind;
		if (url !== undefined) wire.url = url;
		if (properties !== undefined) {
			if (typeof properties !== "object" || properties === null) return null;
			wire.properties = copyOf(properties);
		}
		if (time !== undefined) {
			// A Date is written as UTC. A string is sent as it is, and must carry
			// `Z` or an offset, because one without would be read in the local
			// zone of whichever machine read it.
			if (time instanceof Date) {
				if (Number.isNaN(time.getTime())) return null;
				wire.time = time.toISOString();
			} else {
				wire.time = time;
			}
		}
		if (!isServerEvent(wire)) return null;
		return { wire, bytes: wireBytes(wire) };
	} catch {
		// A getter that throws, a proxy, anything odd: the event is dropped.
		return null;
	}
}

function reporter(onError: unknown): (problem: Problem) => void {
	return (problem) => {
		if (typeof onError !== "function") return;
		try {
			const result: unknown = onError(problem);
			// A handler that returns a promise may reject it. That is not ours
			// to throw either, and unhandled it would end the host's process.
			if (
				result !== null &&
				(typeof result === "object" || typeof result === "function") &&
				typeof (result as { then?: unknown }).then === "function"
			) {
				(result as PromiseLike<unknown>).then(undefined, () => {});
			}
		} catch {
			// The host's own handler failed. It is not ours to throw.
		}
	};
}

/**
 * The clients with events to send when the process runs out of work. One
 * listener serves them all. A client is in the set only while it holds
 * events, so an idle client is never kept alive by it.
 */
const waiting = new Set<() => void>();
let listening = false;

function holdForExit(onExit: () => void) {
	waiting.add(onExit);
	if (!listening) {
		listening = true;
		process.on("beforeExit", () => {
			for (const onExitOfClient of [...waiting]) onExitOfClient();
		});
	}
}

/** A client that takes nothing and sends nothing, for options that are not usable. */
function inert(report: (problem: Problem) => void): MetricsClient {
	return {
		track() {
			report({ reason: "invalid_options", dropped: 1 });
		},
		flush: async () => {},
		shutdown: async () => {},
		identify: async () => ({ outcome: "invalid_options" }),
		revenue: async () => ({ outcome: "invalid_options" }),
		pageRequest: async () => ({ outcome: "invalid_options" }),
	};
}

/** Makes a client. Never throws: options that are not usable make a client that drops every event. */
export function createClient(options: ClientOptions): MetricsClient {
	let report: (problem: Problem) => void = () => {};
	try {
		report = reporter(options?.onError);
		const base = `${String(options.url).replace(/\/+$/, "")}/`;
		const endpoint = new URL("v1/events", base);
		if (endpoint.protocol !== "http:" && endpoint.protocol !== "https:") {
			throw new Error("not http");
		}
		if (typeof options.apiKey !== "string" || options.apiKey === "") {
			throw new Error("no key");
		}
		// A key with a line break could never reach a header.
		if (/[\r\n]/.test(options.apiKey)) throw new Error("bad key");
		if (
			typeof options.site !== "string" ||
			options.site === "" ||
			options.site.length > MAX_SITE_KEY
		) {
			throw new Error("no site");
		}
		const settings: Settings = {
			batchSize: whole(options.batchSize, 20, 1, MAX_BATCH),
			flushIntervalMs: whole(options.flushIntervalMs, 5_000, 1, 3_600_000),
			timeoutMs: whole(options.timeoutMs, 5_000, 1, 600_000),
			retries: whole(options.retries, 2, 0, 10),
			retryDelayMs: whole(options.retryDelayMs, 500, 0, 60_000),
			maxQueue: whole(options.maxQueue, 1_000, 1, 1_000_000),
			closeTimeoutMs: whole(options.closeTimeoutMs, 2_000, 1, 600_000),
		};
		const client = running(
			endpoint,
			options.apiKey,
			options.site,
			settings,
			options.flushOnExit !== false,
			report,
		);
		const identifyEndpoint = new URL("v1/identify", base);
		const { apiKey, site } = options;
		client.identify = async (request, userId, identifyOptions) => {
			try {
				if (!isUserId(userId)) return { outcome: "invalid_user_id" };
				const kind = identifyOptions?.kind;
				if (kind !== undefined && kind !== "agent")
					return { outcome: "invalid_options" };
				const from = clientOf(request, identifyOptions);
				if (from === null) return { outcome: "no_address" };
				const given = identifyOptions?.traits;
				const leftOut = given !== undefined && !isTraits(given);
				const result = await postIdentify(
					identifyEndpoint,
					apiKey,
					JSON.stringify({
						site,
						user_id: userId,
						kind,
						address: from.address,
						user_agent: from.userAgent,
						traits: given === undefined || leftOut ? undefined : given,
					}),
					settings.timeoutMs,
				);
				if (leftOut) result.traitsLeftOut = true;
				return result;
			} catch {
				return { outcome: "network" };
			}
		};
		const pageRequestEndpoint = new URL("v1/page-requests", base);
		client.pageRequest = async (request, pageOptions) => {
			try {
				const body = pageRequestBody(request, site, pageOptions);
				if (typeof body === "string") return { outcome: body };
				return await postPageRequest(
					pageRequestEndpoint,
					apiKey,
					JSON.stringify(body),
					settings.timeoutMs,
				);
			} catch {
				return { outcome: "network" };
			}
		};
		const revenueEndpoint = new URL("v1/revenue", base);
		client.revenue = async (event) => {
			try {
				const wire = toRevenueWire(event, site);
				if (wire === null) return { outcome: "invalid_event" };
				let body: string;
				try {
					body = JSON.stringify(wire);
				} catch {
					// A value that cannot be written, such as a BigInt in a ref.
					return { outcome: "invalid_event" };
				}
				return await postRevenue(
					revenueEndpoint,
					apiKey,
					body,
					settings.timeoutMs,
				);
			} catch {
				return { outcome: "network" };
			}
		};
		return client;
	} catch {
		return inert(report);
	}
}

type Outcome =
	| { kind: "taken"; problems: Problem[] }
	| { kind: "failed"; problem: Problem; again: boolean; unreachable: boolean };

function running(
	endpoint: URL,
	apiKey: string,
	site: string,
	settings: Settings,
	flushOnExit: boolean,
	report: (problem: Problem) => void,
): MetricsClient {
	const queue: Queued[] = [];
	let timer: ReturnType<typeof setTimeout> | null = null;
	let draining: Promise<void> | null = null;
	let closed = false;
	/** When the close deadline ends, while a close is under way. */
	let deadline: number | null = null;
	/** Aborts what is in flight when the close deadline ends. */
	let stop = new AbortController();
	let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
	/** The request in flight, so a close can make it keep the process alive. */
	let inflight: ClientRequest | null = null;
	/** Ends a wait between two tries early, when a close begins. */
	let wake: (() => void) | null = null;

	const left = () =>
		deadline === null ? Number.POSITIVE_INFINITY : deadline - Date.now();

	/** One request. Resolves with what came of it, and never rejects. */
	function post(body: string, count: number): Promise<Outcome> {
		return new Promise<Outcome>((done) => {
			const limit = Math.max(1, Math.min(settings.timeoutMs, left()));
			const timeout = AbortSignal.timeout(limit);
			const signal = AbortSignal.any([timeout, stop.signal]);
			const failed = (error: unknown) => {
				const timedOut =
					timeout.aborted ||
					stop.signal.aborted ||
					(error as { name?: unknown } | null)?.name === "TimeoutError";
				done({
					kind: "failed",
					problem: { reason: timedOut ? "timeout" : "network", dropped: count },
					again: true,
					unreachable: true,
				});
			};
			let request: ClientRequest;
			try {
				const send =
					endpoint.protocol === "https:" ? httpsRequest : httpRequest;
				request = send(endpoint, {
					method: "POST",
					// A new connection for each request, so its socket is this
					// request's own to keep the process alive or not.
					agent: false,
					headers: {
						authorization: `Bearer ${apiKey}`,
						"content-type": "application/json",
						"content-length": Buffer.byteLength(body),
					},
					signal,
				});
			} catch (error) {
				failed(error);
				return;
			}
			inflight = request;
			request.on("socket", (socket) => {
				// In the background a request never keeps the process alive. In a
				// close it does, until the deadline.
				if (deadline === null) socket.unref();
				else socket.ref();
			});
			request.on("error", failed);
			request.on("close", () => {
				if (inflight === request) inflight = null;
			});
			request.on("response", (answer: IncomingMessage) => {
				const status = answer.statusCode ?? 0;
				if (status >= 200 && status < 300) {
					// The events are stored. The counts say whether the server
					// dropped some, and an answer that cannot be read changes nothing.
					const parts: Buffer[] = [];
					let size = 0;
					const finish = () => {
						done({ kind: "taken", problems: problemsIn(parts) });
					};
					answer.on("data", (part: Buffer) => {
						size += part.length;
						if (size > MAX_ANSWER_BYTES) {
							answer.destroy();
							return;
						}
						parts.push(part);
					});
					answer.on("end", finish);
					answer.on("error", finish);
					answer.on("close", finish);
					return;
				}
				// No redirect is followed, so the key never goes to another address.
				answer.resume();
				answer.on("error", () => {});
				const again = status === 408 || status === 429 || status >= 500;
				done({
					kind: "failed",
					problem: {
						reason: again ? "server_error" : "refused",
						dropped: count,
						status,
					},
					again,
					unreachable: false,
				});
			});
			request.end(body);
		});
	}

	/** Waits between two tries. A close ends the wait, and so does its deadline. */
	function pause(ms: number): Promise<void> {
		return new Promise<void>((done) => {
			const end = () => {
				clearTimeout(waitTimer);
				wake = null;
				done();
			};
			const waitTimer = setTimeout(end, ms);
			// In the background the wait never keeps the process alive.
			if (deadline === null) waitTimer.unref();
			wake = end;
		});
	}

	/** Sends one batch, with its retries. Reports it if it is dropped. */
	async function send(batch: Queued[]): Promise<Outcome> {
		const body = `{"events":[${batch.map((q) => JSON.stringify(q.wire)).join(",")}]}`;
		let outcome: Outcome = {
			kind: "failed",
			problem: { reason: "timeout", dropped: batch.length },
			again: false,
			unreachable: true,
		};
		for (let attempt = 0; attempt <= settings.retries; attempt++) {
			if (attempt > 0) {
				const wait = settings.retryDelayMs * 2 ** (attempt - 1);
				if (wait >= left()) break;
				await pause(Math.min(wait, left()));
			}
			if (left() <= 0) break;
			outcome = await post(body, batch.length);
			if (outcome.kind === "taken" || !outcome.again) break;
		}
		if (outcome.kind === "taken") {
			for (const problem of outcome.problems) report(problem);
		} else {
			report(outcome.problem);
		}
		return outcome;
	}

	/** The next batch, by count and by bytes. */
	function take(): Queued[] {
		let bytes = BODY_WRAPPER_BYTES;
		let n = 0;
		while (n < queue.length && n < settings.batchSize) {
			const next = (queue[n] as Queued).bytes + (n > 0 ? 1 : 0);
			if (n > 0 && bytes + next > MAX_BODY_BYTES) break;
			bytes += next;
			n++;
		}
		return queue.splice(0, n);
	}

	function dropRest(reason: "timeout" | "network") {
		const rest = queue.splice(0);
		if (rest.length > 0) report({ reason, dropped: rest.length });
	}

	async function drain(): Promise<void> {
		while (queue.length > 0) {
			if (deadline !== null && left() <= 0) {
				dropRest("timeout");
				break;
			}
			const outcome = await send(take());
			// In a close, a batch that got no answer means the rest would get
			// none either, and the deadline is better spent on nothing.
			if (
				deadline !== null &&
				outcome.kind === "failed" &&
				outcome.unreachable
			) {
				dropRest(outcome.problem.reason === "network" ? "network" : "timeout");
			}
		}
	}

	function clearTimer() {
		if (timer !== null) clearTimeout(timer);
		timer = null;
	}

	async function flush(): Promise<void> {
		clearTimer();
		try {
			// Waits for a drain already running, then sends what is left.
			while (draining !== null) await draining;
			if (queue.length > 0) {
				draining = drain().finally(() => {
					draining = null;
				});
				await draining;
			}
		} catch {
			// Nothing above throws. This is the last guard of "never".
		} finally {
			if (queue.length === 0 && draining === null) waiting.delete(onExit);
		}
	}

	/** Sends what is left under the close deadline. Never rejects. */
	async function close(): Promise<void> {
		if (deadline !== null) {
			// A close is under way already. Wait for it.
			await flush();
			return;
		}
		deadline = Date.now() + settings.closeTimeoutMs;
		deadlineTimer = setTimeout(() => stop.abort(), settings.closeTimeoutMs);
		// What is in flight or waiting to be tried again now keeps the process
		// alive, until the deadline.
		inflight?.socket?.ref();
		wake?.();
		try {
			await flush();
		} finally {
			if (deadlineTimer !== null) clearTimeout(deadlineTimer);
			deadlineTimer = null;
			deadline = null;
			if (stop.signal.aborted) stop = new AbortController();
		}
	}

	function onExit() {
		void close();
	}

	function schedule() {
		if (queue.length >= settings.batchSize) {
			void flush();
			return;
		}
		if (timer !== null) return;
		timer = setTimeout(() => {
			timer = null;
			void flush();
		}, settings.flushIntervalMs);
		// The interval never keeps the process alive. `beforeExit` sends the rest.
		timer.unref();
	}

	return {
		// Set by `createClient`, which knows the address of the routes.
		identify: async () => ({ outcome: "invalid_options" }),
		revenue: async () => ({ outcome: "invalid_options" }),
		pageRequest: async () => ({ outcome: "invalid_options" }),
		track(event) {
			try {
				if (closed) {
					report({ reason: "closed", dropped: 1 });
					return;
				}
				const queued = toWire(event, site);
				if (queued === null) {
					report({ reason: "invalid_event", dropped: 1 });
					return;
				}
				if (queue.length >= settings.maxQueue) {
					report({ reason: "queue_full", dropped: 1 });
					return;
				}
				queue.push(queued);
				if (flushOnExit) holdForExit(onExit);
				schedule();
			} catch {
				// Never into the host.
			}
		},
		flush,
		async shutdown() {
			try {
				closed = true;
				clearTimer();
				await close();
				waiting.delete(onExit);
			} catch {
				// Never into the host.
			}
		},
	};
}

/** A whole count above 0, else 0. */
function countOf(value: unknown): number {
	return typeof value === "number" && Number.isInteger(value) && value > 0
		? value
		: 0;
}

/** The count of a fixed word in an object of the answer, never from its prototype. */
function countIn(group: unknown, word: string): number {
	if (typeof group !== "object" || group === null || Array.isArray(group)) {
		return 0;
	}
	return Object.hasOwn(group, word)
		? countOf((group as Record<string, unknown>)[word])
		: 0;
}

/**
 * What a 2xx answer says was not stored, or stored without some properties:
 * `dropped`, then each reason of `refused` and of `properties_removed`
 * (#196). Only the fixed words are read, and only a whole count above 0 is
 * reported. An answer that cannot be read reports nothing, because the
 * events were stored.
 */
function problemsIn(parts: Buffer[]): Problem[] {
	let answer: unknown;
	try {
		answer = JSON.parse(Buffer.concat(parts).toString("utf8"));
	} catch {
		return [];
	}
	if (typeof answer !== "object" || answer === null) return [];
	const { dropped, refused, properties_removed } = answer as {
		dropped?: unknown;
		refused?: unknown;
		properties_removed?: unknown;
	};
	const problems: Problem[] = [];
	const lost = countOf(dropped);
	if (lost > 0) problems.push({ reason: "dropped", dropped: lost });
	for (const cause of REFUSAL_CAUSES) {
		const count = countIn(refused, cause);
		if (count > 0) problems.push({ reason: "refused", dropped: count, cause });
	}
	for (const cause of REMOVAL_CAUSES) {
		const count = countIn(properties_removed, cause);
		if (count > 0) {
			problems.push({
				reason: "properties_removed",
				dropped: 0,
				events: count,
				cause,
			});
		}
	}
	return problems;
}

/** What came of one request: an answer and its body, or none. */
type Answered =
	| { kind: "answer"; status: number; body: unknown }
	| { kind: "timeout" }
	| { kind: "network" };

/**
 * One request with a time limit and no retry, for identify (#83) and
 * revenue (#14). Resolves with the status and the JSON of a 2xx answer, or
 * why there was none. Never rejects. A redirect is not followed, so the key
 * never goes to another address. Any other status resolves at once with a
 * null body, which is never read. A 2xx answer over `MAX_ANSWER_BYTES` or one
 * that is not JSON reads as a null body.
 */
function postOnce(
	endpoint: URL,
	apiKey: string,
	body: string,
	timeoutMs: number,
): Promise<Answered> {
	return new Promise<Answered>((done) => {
		let settled = false;
		const finish = (result: Answered) => {
			if (settled) return;
			settled = true;
			done(result);
		};
		const timeout = AbortSignal.timeout(timeoutMs);
		let request: ClientRequest;
		try {
			const send = endpoint.protocol === "https:" ? httpsRequest : httpRequest;
			request = send(endpoint, {
				method: "POST",
				agent: false,
				headers: {
					authorization: `Bearer ${apiKey}`,
					"content-type": "application/json",
					"content-length": Buffer.byteLength(body),
				},
				signal: timeout,
			});
		} catch {
			finish({ kind: "network" });
			return;
		}
		request.on("error", (error: unknown) => {
			const timedOut =
				timeout.aborted ||
				(error as { name?: unknown } | null)?.name === "TimeoutError";
			finish({ kind: timedOut ? "timeout" : "network" });
		});
		request.on("response", (answer: IncomingMessage) => {
			const status = answer.statusCode ?? 0;
			answer.on("error", () => {});
			if (status < 200 || status >= 300) {
				// Decided by the status alone, at once, as identify was before this
				// code was shared. A body that never ends cannot turn it into a
				// timeout.
				answer.resume();
				finish({ kind: "answer", status, body: null });
				return;
			}
			const parts: Buffer[] = [];
			let size = 0;
			let tooBig = false;
			answer.on("data", (part: Buffer) => {
				size += part.length;
				if (size > MAX_ANSWER_BYTES) {
					tooBig = true;
					answer.destroy();
					return;
				}
				parts.push(part);
			});
			const read = () =>
				finish({
					kind: "answer",
					status,
					body: tooBig ? null : jsonOf(parts),
				});
			answer.on("end", read);
			answer.on("close", read);
		});
		request.end(body);
	});
}

function jsonOf(parts: Buffer[]): unknown {
	try {
		return JSON.parse(Buffer.concat(parts).toString("utf8"));
	} catch {
		return null;
	}
}

/** Whether a status that is not 2xx is worth a retry by the caller. */
const isServerError = (status: number) =>
	status === 408 || status === 429 || status >= 500;

/** One identify request (#83), as the outcome the server answered or why there was none. */
async function postIdentify(
	endpoint: URL,
	apiKey: string,
	body: string,
	timeoutMs: number,
): Promise<IdentifyResult> {
	const answered = await postOnce(endpoint, apiKey, body, timeoutMs);
	if (answered.kind !== "answer") return { outcome: answered.kind };
	const { status } = answered;
	if (status < 200 || status >= 300) {
		return {
			outcome: isServerError(status) ? "server_error" : "refused",
			status,
		};
	}
	const result: IdentifyResult = { outcome: outcomeIn(answered.body) };
	const traits = traitCountsIn(answered.body);
	if (traits !== undefined) result.traits = traits;
	return result;
}

/** The trait counts of an identify answer (#178), or undefined. */
function traitCountsIn(answer: unknown): IdentifyResult["traits"] {
	const traits = (answer as { traits?: unknown } | null)?.traits as
		| {
				stored?: unknown;
				dropped?: { trait_not_allowed?: unknown; trait_email?: unknown };
		  }
		| undefined;
	const count = (value: unknown) =>
		Number.isSafeInteger(value) && (value as number) >= 0;
	const stored = traits?.stored;
	const notAllowed = traits?.dropped?.trait_not_allowed;
	const email = traits?.dropped?.trait_email;
	if (!count(stored) || !count(notAllowed) || !count(email)) return undefined;
	return {
		stored: stored as number,
		notAllowed: notAllowed as number,
		email: email as number,
	};
}

/** One revenue request (#14), as the outcome the server answered or why there was none. */
async function postRevenue(
	endpoint: URL,
	apiKey: string,
	body: string,
	timeoutMs: number,
): Promise<RevenueResult> {
	const answered = await postOnce(endpoint, apiKey, body, timeoutMs);
	if (answered.kind !== "answer") return { outcome: answered.kind };
	const { status } = answered;
	if (status === 409) return { outcome: "conflict", status };
	if (status < 200 || status >= 300) {
		return {
			outcome: isServerError(status) ? "server_error" : "refused",
			status,
		};
	}
	return revenueAnswerOf(answered.body);
}

/** One page request (#89), as the outcome the server answered or why there was none. */
async function postPageRequest(
	endpoint: URL,
	apiKey: string,
	body: string,
	timeoutMs: number,
): Promise<PageRequestResult> {
	const answered = await postOnce(endpoint, apiKey, body, timeoutMs);
	if (answered.kind !== "answer") return { outcome: answered.kind };
	const { status } = answered;
	if (status < 200 || status >= 300) {
		return {
			outcome: isServerError(status) ? "server_error" : "refused",
			status,
		};
	}
	return pageRequestAnswerOf(answered.body);
}

/** The outcome of an identify answer, or `bad_answer`. */
function outcomeIn(answer: unknown): IdentifyOutcome | "bad_answer" {
	const outcome = (answer as { outcome?: unknown } | null)?.outcome;
	return (IDENTIFY_OUTCOMES as readonly unknown[]).includes(outcome)
		? (outcome as IdentifyOutcome)
		: "bad_answer";
}
