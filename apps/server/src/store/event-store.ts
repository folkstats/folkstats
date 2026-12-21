import type { Funnel, Movement } from "@folkstats/core";
import type { HistoryEvidence, HistoryRequest } from "../query/history.js";
/**
 * Every read and write of event data goes through this interface. It is the
 * seam for a second engine later.
 *
 * The remaining placeholder, `delete`, rejects with NotImplementedError.
 */

import type {
	AttributionState,
	AutomationFlag,
	RevenueType,
} from "@folkstats/core";
import type {
	ActorKind,
	ActorSort,
	AvailableDimension,
	Direction,
	Interval,
	LocalDateRange,
	Metric,
	MetricValues,
	Operator,
	QueryFilter,
	RevenueDimension,
	SortField,
	Touch,
} from "../query/definitions.js";
import type { Channel } from "../sources/channels.js";

export class NotImplementedError extends Error {
	override name = "NotImplementedError";
	constructor(operation: string) {
		super(`EventStore.${operation} is not implemented yet.`);
	}
}

/**
 * The database refused the data of a write, and writing it again will never
 * work. The store throws this from `insertBatch` for a failure the data
 * caused (a data exception, an integrity violation or a row over a limit).
 * Any other failure is thrown as it came, and means the server or the
 * connection is at fault, so a retry may work. `code` is the SQLSTATE, which
 * is a number class and never text a visitor wrote.
 */
export class DataRefusedError extends Error {
	override name = "DataRefusedError";
	readonly code: string;
	constructor(code: string) {
		super("The database refused the data of a write.");
		this.code = code;
	}
}

/**
 * Where an event came from (#73). `browser` is the tracker and
 * `POST /api/event`. `server` is `POST /v1/events`, a site's own backend.
 */
export type EventOrigin = "browser" | "server" | "request";

/** Permanent bit assignments on sessions, migration 0040 (#112). */
export const AUTOMATION_BITS: Record<AutomationFlag, number> = {
	webdriver: 1,
	headless: 2,
};

export interface NewEvent {
	/** Internal write identity for a Cloud retry. Never copied from the wire. */
	usageWriteId?: string;
	/** Fixed rule label for an isolated, sessionless crawler event (#213). */
	declaredBot?: string;
	/** The matching public traffic rule. No marker text is stored. */
	ruleKind?: "bot" | "crawler";
	scoring?: import("@folkstats/core").BotThresholds;
	/** Browser evidence (#112). Merged into the accompanying session only. */
	automation?: AutomationFlag[];
	/** The site the event belongs to. The store never writes across sites. */
	siteId: string;
	/**
	 * `browser` when left out. `insertBatch` writes only `request`, a page
	 * request a site's server reported (#89), and leaves every other event to
	 * the column's default, `browser`. A server event is written by
	 * `insertServerEvents` only.
	 */
	origin?: EventOrigin;
	/**
	 * The site's own id for the account of a server event. Text the site's
	 * backend sent, 1 to 256 characters. Null or left out for a browser event,
	 * and never written by `insertBatch`.
	 */
	userId?: string | null;
	/**
	 * A page view of the script that takes the place of the page request its
	 * session's server reported first, received at `receivedAt` (#89). The
	 * store turns that row into this one, so the page is one row and that row
	 * says the script ran. When the row is not there, because the request was
	 * never stored, it writes this one. Only `insertBatch` reads it.
	 */
	replacesRequest?: true;
	/**
	 * The kind of actor of an event with no session (#249). `person` when left
	 * out. An event of a session always gets the kind its session's stored row
	 * holds, and this is not read for it.
	 */
	kind?: ActorKind;
	/**
	 * A page request the site's server reported after the script's page view
	 * of the same page (#89). It passed every check of `acceptEvent` and was
	 * matched, so no row is written for it, and only the stored latest time
	 * of `request` is raised to its time, in the write of its batch, so the
	 * freshness of the server's reports is not blind in this order. The
	 * buffer counts it as written. Only `insertBatch` reads it.
	 */
	latestOnly?: true;
	/** `pageview` or `event`. */
	type: string;
	/** What a custom event is called. Untrusted text. Null for a page view. */
	name: string | null;
	/** When the server received the event. */
	receivedAt: Date;
	/**
	 * The flat map the event carried, already checked against the caps. Keys
	 * and values are text a visitor wrote. The store writes them as one bound
	 * JSON value and never builds SQL from them. An empty object for none.
	 */
	properties: Record<string, string | number | boolean>;
	/**
	 * The page address as `cleanUrl` in packages/core left it (#32). Null for a
	 * custom event sent with no address. It never holds a query, a fragment, a
	 * port or a path parameter.
	 */
	hostname?: string | null;
	/** Same rules as `hostname`. Null exactly when `hostname` is. */
	path?: string | null;
	/**
	 * The values of the allowed query parameters only, in lower case names.
	 * Text a visitor wrote. Written as one bound JSON value. Empty for none.
	 */
	params?: Record<string, string>;
	/** Whether an ad click id was in the address. The id itself is never stored. */
	hasClickId?: boolean;
	/** The 16 byte visitor id. Null when no visitor was worked out. */
	visitorId?: Buffer | null;
	/** The session the event belongs to. Null when none was worked out. */
	sessionId?: string | null;
	/**
	 * The state of that session after this event, written with the batch the
	 * event is in. The values are absolute, so a retry writes the same row.
	 * Null exactly when `sessionId` is.
	 */
	session?: SessionRecord | null;
}

/**
 * A server event (#73). It has no visitor and no session, and the store
 * writes it with neither, whatever it is given.
 */
export interface NewServerEvent
	extends Omit<
		NewEvent,
		"origin" | "visitorId" | "sessionId" | "session" | "userId"
	> {
	userId: string;
	/** Made by the sender. Unique within the site for 48 hours. */
	idempotencyKey: string;
}

/** What a write of server events did. */
export interface ServerWriteResult {
	usageRefused?: number;
	excludedSites?: string[];
	/** Events written now. */
	inserted: number;
	/** Events whose key the site already held, written before and not again. */
	duplicates: number;
	/**
	 * Events whose key the site did not hold and that the judge refused
	 * (#196). Not written, and their keys are not kept.
	 */
	refused: number;
	/**
	 * The places in the call's list of the events written now, in order. A
	 * duplicate is left out, since what it carries was not stored (#180).
	 */
	written: number[];
}

/**
 * Decides what is written of one server event whose key its site does not
 * hold (#196). It returns the event to write, which may carry fewer
 * properties than it was given, or null to write nothing and keep no key.
 * The store calls it once for each such event, in the order of the call's
 * list, inside the transaction and with nothing awaited between the calls.
 * A duplicate is never judged. It must not throw.
 */
export type ServerEventJudge = (event: NewServerEvent) => NewServerEvent | null;

/** How long an idempotency key stops a retry: 48 hours. */
export const IDEMPOTENCY_KEY_TTL_MS = 48 * 60 * 60 * 1000;

/** The latest event of each kind of source (#38, #73, #89), or null for none. */
export interface LatestByKind {
	/** No live Stripe secret omits this key. Null means no handled live delivery yet. */
	stripe?: Date | null;
	browser: Date | null;
	server: Date | null;
	request: Date | null;
}

/**
 * The latest browser event of each host name of one site (#97). The host names
 * are the ones the caller names, which are the site's own, and the store reads
 * only the rows of that site.
 */
export interface HostnameActivityQuery {
	siteId: string;
	/** Lower case, as the site holds them. Never a name taken from an event. */
	hostnames: string[];
}

export interface HostnameActivity {
	hostname: string;
	/** The latest browser event with this host name, or null when there is none. */
	lastBrowserEventAt: Date | null;
}

/**
 * The rows of one site that break the four things the count of visitors from
 * session rows rests on (#158, #185). Only events that name a session are
 * read, so a server event, which names none, is never counted. A session
 * matches an event only on the same site.
 */
export interface SessionInvariantsQuery {
	siteId: string;
}

export interface SessionInvariants {
	/** The site's session rows, all of them, read in the same statement. */
	sessions: number;
	/** Events that name a session of the site whose visitor id is another. */
	eventVisitorMismatch: number;
	/** Events before their session's start or after its last activity. */
	eventOutsideSession: number;
	/** Events that name a session the site holds no row for. */
	eventWithoutSession: number;
	/** Session rows of the site that no event of the site names. */
	sessionWithoutEvents: number;
}

/** The longest path kept as an entry or exit page, in characters. */
export const MAX_PAGE_LENGTH = 512;

/**
 * Where a session came from (#43), worked out from its first event and set
 * once, when the session row is created. It is never changed by a later
 * event, and a change to the rules never rewrites it. Every text field is
 * what a visitor's link or browser sent, bounded and stored as text. The
 * referrer is a host only, never a path or a query.
 */
export interface SessionSource {
	channel: Channel;
	/** A name from the rules, or the referrer's host or `utm_source` as text. */
	source: string | null;
	/** At most 253 characters. */
	referrerHost: string | null;
	/** Each of the five at most 100 characters. */
	utmSource: string | null;
	utmMedium: string | null;
	utmCampaign: string | null;
	utmTerm: string | null;
	utmContent: string | null;
	/** The path of the first event, if it had an address. At most 512 characters. */
	landingPage: string | null;
	/** The version of the rules that labelled the session. */
	rulesVersion: number;
}

/**
 * A session as the server keeps it. The duration and the bounce are worked
 * out from these fields when the row is written.
 */
export interface SessionRecord {
	/** Synthetic labels supplied by the demo generator alone. */
	demoAutomation?: boolean;
	/** Opening country. Null when no database was in use. */
	country?: string | null;
	agent?: import("../device.js").ReducedAgent;
	id: string;
	siteId: string;
	/** The id the session started under. Kept when it crosses midnight. */
	visitorId: Buffer;
	startedAt: Date;
	lastActivityAt: Date;
	/** A path of at most `MAX_PAGE_LENGTH` characters. Text a visitor chose. */
	entryPage: string | null;
	exitPage: string | null;
	pageviews: number;
	/** Events of every type, page views included. */
	events: number;
	/**
	 * Where the session came from. Null for a session written before
	 * migration `0007`, and for one made with no source given. Set when the
	 * session is created and carried unchanged by every later event.
	 */
	source?: SessionSource | null;
	/**
	 * The kind of the session (#249), written when its row is made, `person`
	 * when left out. The store never changes the kind of a row that exists,
	 * so this is read only for a new session. The row is the one place a
	 * session's kind is decided, and every event of it gets that kind.
	 */
	kind?: ActorKind;
}

/**
 * A session as `findOpenSession` found it in the table (#79). `linked` is true
 * when the session has a link to a user. The resolver never continues such a
 * session from the table, so a session that an identify for another user, a
 * reset or a shared mark ended is never taken up again after a restart.
 */
export interface FoundSession extends SessionRecord {
	linked: boolean;
}

/**
 * How an identify was proven (#79). `backend` is the site's backend with a
 * secret key, `browser_proof` a proof the site's backend made and the browser
 * sent. #83 builds both.
 */
export type LinkProof = "backend" | "browser_proof";

/** One link to write. The site and the visitor are the session's own. */
export interface SessionLinkInput {
	credential?: Credential;
	/** Set only by a backend identify with an ingest key (#250). */
	kind?: "agent";
	siteId: string;
	sessionId: string;
	/** The visitor id the session started under. */
	visitorId: Buffer;
	/** The site's own id for the account, already checked. */
	userId: string;
	proof: LinkProof;
	/** When the identify came. */
	at: Date;
}

/**
 * What the store did with one identify (#79). `shared` means the visitor id
 * already had a link to another user, so it is marked as shared now.
 * `linked` says whether this identify's session was linked as well, which it
 * is only when it had no link before.
 */
export type StoreLinkOutcome =
	| { outcome: "linked"; earlier?: string[] }
	| { outcome: "already_linked"; earlier?: string[] }
	| { outcome: "shared"; linked: boolean }
	| { outcome: "refused"; reason: "shared_visitor" | "session_not_stored" };

/**
 * Who did something (#79). The site's own user when one is known, otherwise
 * the visitor id, which is for counting and joins no one.
 */
export type Actor =
	| { type: "user"; userId: string }
	| { type: "visitor"; visitorId: Buffer };

/** The events of one site over a time range, with the actor of each. */
export interface ActorQuery {
	siteId: string;
	/** Inclusive. */
	from: Date;
	/** Exclusive. */
	to: Date;
}

/** The most rows `eventActors` returns. */
export const MAX_ACTOR_ROWS = 10_000;

export interface EventActor {
	/** The event's own id. */
	id: string;
	receivedAt: Date;
	origin: EventOrigin;
	sessionId: string | null;
	/** Null only for a browser event stored before visitor ids (migration 0005). */
	actor: Actor | null;
}

/**
 * Where a row of the actors list is in its order (#68). The cursor holds it.
 * `lastSeen` is the last seen time in whole microseconds since 1970, as
 * decimal digits, so it compares exactly as the database holds it.
 */
export interface ActorKey {
	sessions: number;
	lastSeen: string;
	type: "user" | "visitor";
	/** The user id, or the visitor id as 32 lower case hex characters. */
	actor: string;
}

export interface FunnelQuery {
	countingUnit: "actor" | "session";
	siteId: string;
	range: LocalDateRange;
	timeZone: string;
	funnel: Funnel;
	dimension: AvailableDimension | null;
	filters: QueryFilter[];
	kinds: readonly ActorKind[];
	limit: number;
	offset: number;
}
export interface FunnelCounts {
	actors: number[];
	/** Elapsed times between reached steps. No entry for the first step. */
	medians: (number | null)[];
}
export interface FunnelResult extends FunnelCounts {
	from: Date;
	to: Date;
	rows: (FunnelCounts & { value: string | null })[];
	hasMore: boolean;
	lastEventAtByKind: LatestByKind;
}

/** #67 and #566 select first payments by local day before looking back. */
export interface FirstPaymentQuery {
	siteId: string;
	range: LocalDateRange;
	timeZone: string;
	asOf: Date;
}
export interface PurchaseTimeResult {
	from: Date;
	to: Date;
	buyers: number;
	eligible: number;
	without_session: number;
	unlinked_payments: number;
	median_seconds: number | null;
	buckets: {
		under_hour: number;
		hour_to_day: number;
		day_to_week: number;
		week_or_more: number;
	};
}
export interface BuyerPathsQuery extends FirstPaymentQuery {
	limit: number;
}
export interface BuyerPathsResult {
	from: Date;
	to: Date;
	buyers: number;
	withoutPages: number;
	rows: { pages: string[]; buyers: number; truncated: number }[];
	hasMore: boolean;
}

/**
 * The actors of one site over a range of local days (#68). An actor is a
 * user, or a visitor id whose sessions have no link. A row counts what was
 * received before `asOf` and nothing after, so every page of one list sees
 * the same rows.
 */
export interface ActorListQuery {
	siteId: string;
	timeZone: string;
	range: LocalDateRange;
	/** Sessions that started, events received and links made before this only. */
	asOf: Date;
	/**
	 * Filters on session dimensions only, from `ACTOR_FILTER_DIMENSIONS`. An
	 * actor is kept when one of its sessions in the range matches all of them.
	 */
	filters: QueryFilter[];
	/**
	 * The kinds of actor counted (#249). Left out, `person` only. A row is made
	 * of the actor's sessions and server events of these kinds alone.
	 */
	kinds?: readonly ActorKind[];
	/** Keeps the actors with an event of this name in the range. Bound, never SQL. */
	hasEvent: string | null;
	/** True keeps users, false keeps visitors, null keeps both. */
	identified: boolean | null;
	/**
	 * True keeps the actors who paid, false those who did not, null both
	 * (#18). An actor paid when a live payment or renewal stored before
	 * `asOf` resolves to it, at any time and in any amount.
	 */
	paid?: boolean | null;
	sort: ActorSort;
	direction: Direction;
	/** The store holds this to the page size limit whatever it is given. */
	limit: number;
	/** The key of the last row of the page before, or null for the first page. */
	after: ActorKey | null;
}

export interface ActorRow {
	botReasons?: string[];
	type: "user" | "visitor";
	/** A user id is text the site chose. A visitor id is hex. */
	actor: string;
	/**
	 * The kind of the actor (#249): the first of `person`, `agent`, `bot` and
	 * `crawler` among the rows counted for it, so evidence of a person wins.
	 */
	kind: ActorKind;
	/** The start of the first session, or the first server event, in the range. */
	firstSeen: Date;
	/** The latest activity of a session that started in the range, or the latest server event in it. */
	lastSeen: Date;
	/** Sessions that started in the range. Zero for a user with server events only. */
	sessions: number;
	/** The channel and the source of the earliest session in the range, or null with none. */
	firstSource: { channel: Channel; source: string | null } | null;
	/** True for a visitor id that was linked to two users before `asOf`. */
	shared: boolean;
	key: ActorKey;
}

export interface ActorListResult {
	from: Date;
	to: Date;
	rows: ActorRow[];
	hasMore: boolean;
	lastEventAt: Date | null;
	lastEventAtByKind: LatestByKind;
}

/**
 * Where a page of a journey ended (#74). The cursor holds it. A time is in
 * whole microseconds since 1970, as decimal digits, so it compares exactly as
 * the database holds it.
 *
 * `kind` and `id` name the last item at the top of the stream: a session by
 * its id, a server event by its id as decimal digits, or money (#210) by the
 * revenue row's id, with `at` its start, its time or when the money moved.
 * `step` is null when the page ended on a session's header, and otherwise
 * names the session's last step on the page by its time and its event id.
 */
export interface JourneyPosition {
	at: string;
	kind: "session" | "server" | "revenue";
	id: string;
	step: { at: string; id: string } | null;
}

/**
 * One actor's journey on one site (#74), one page at a time. A user's journey
 * is the sessions linked to the user before `asOf` and the user's server
 * events. A visitor's is the visitor id's sessions that no link made before
 * `asOf` names. Both hold the actor's money of one mode (#210). Nothing
 * received after `asOf` is read.
 */
export interface JourneyQuery {
	siteId: string;
	actor: Actor;
	asOf: Date;
	/** Live money when true, test money when false (#210). */
	livemode: boolean;
	/** Steps, session headers and server events on a page. Held to the limit. */
	limit: number;
	/** Where the page before ended, or null for the first page. */
	after: JourneyPosition | null;
}

/** A page view or a custom event of a session. Every text field is a visitor's. */
export interface JourneyStep {
	/** The event's id, as decimal digits. */
	id: string;
	at: Date;
	type: "pageview" | "event";
	/** The name of a custom event, null for a page view. */
	name: string | null;
	path: string | null;
	hostname: string | null;
	properties: Record<string, unknown>;
}

/** A session of a journey, with the steps of it that are on the page. */
export interface JourneySession {
	agent: import("../device.js").ReducedAgent;
	actorKind: ActorKind;
	botReasons: string[];
	botVersion: number | null;
	/** Current evidence, including signs seen since the journey began. */
	automation: AutomationFlag[];
	kind: "session";
	id: string;
	/** True when the session's header was on the page before too. */
	continued: boolean;
	startedAt: Date;
	/** The time of its last event received before `asOf`. */
	endedAt: Date;
	/** Its page views and its events received before `asOf`. */
	pageviews: number;
	events: number;
	/** Where it came from, or null for a session written before 0007. */
	source: Omit<SessionSource, "rulesVersion"> | null;
	/** Its link to a user, made before `asOf`, or null. */
	link: { userId: string; linkedAt: Date; proof: LinkProof } | null;
	steps: JourneyStep[];
}

/** A server event of the user (#73), which belongs to no session. */
export interface JourneyServerEvent {
	actorKind: ActorKind;
	kind: "server";
	id: string;
	at: Date;
	name: string | null;
	path: string | null;
	hostname: string | null;
	properties: Record<string, unknown>;
}

/**
 * A movement of money of the actor (#210), placed by when it moved. Nothing in
 * it is text a sender or a visitor wrote, and it names no session of its
 * touches, which can be another actor's when the row copied its customer's or
 * its payment's snapshot (review of #210).
 */
export interface JourneyRevenue {
	kind: "revenue";
	/** The revenue row's id. */
	id: string;
	type: RevenueType;
	/** When the money moved, `occurred_at`. */
	at: Date;
	/** Never negative. The type gives the direction. */
	amountMinor: number;
	currency: string;
	/** Null for a row stored before 0023 that no pass has given a state yet. */
	attributionState: AttributionState | null;
}

export type JourneyItem = JourneySession | JourneyServerEvent | JourneyRevenue;

/** Where a trait came from (#178). */
export type TraitSource = "backend" | "browser";

/**
 * One write of the traits of one identify (#178), each value already text.
 * The latest value of a key is kept for the user on the site. A trait from
 * the browser never replaces one from the backend, because the browser's
 * proof covers the user id and not the traits.
 */
export interface TraitWrite {
	siteId: string;
	/** The site's own id for the account. 1 to 256 characters with no control character. */
	userId: string;
	/** Keys on the site's allowlist, each once. Values are text a site or a visitor wrote. */
	traits: { key: string; value: string }[];
	source: TraitSource;
	/** When the identify came. */
	at: Date;
}

/** A stored trait of a user (#178). The value is text a site or a visitor wrote. */
export interface StoredTrait {
	key: string;
	value: string;
	source: TraitSource;
	updatedAt: Date;
}

export interface JourneyResult {
	/** True for a visitor id marked as shared before `asOf`. False for a user. */
	shared: boolean;
	/**
	 * The user's stored traits (#178), by key in byte order, as they are when
	 * the page is read and not as of `asOf`. Empty for a visitor, who has none.
	 */
	traits: StoredTrait[];
	items: JourneyItem[];
	/** Where this page ended when there is more, or null at the end. */
	next: JourneyPosition | null;
	lastEventAt: Date | null;
	lastEventAtByKind: LatestByKind;
}

/** Whole seconds from the first event to the latest. */
export function sessionDurationSeconds(session: SessionRecord): number {
	return Math.max(
		0,
		Math.floor(
			(session.lastActivityAt.getTime() - session.startedAt.getTime()) / 1000,
		),
	);
}

/** A bounce is one page view and no custom event. */
export function isBounce(session: SessionRecord): boolean {
	return session.pageviews === 1 && session.events === 1;
}

/** A half-open span of time, from inclusive and to exclusive. */
export interface TimeRange {
	from: Date;
	to: Date;
}

/**
 * One site's numbers over a range, cut into buckets (#13). Totals are the
 * same call with one bucket. The store trusts only the types: a metric, a
 * dimension, an operator and a sort are values of the fixed lists in
 * `query/definitions.ts`, each looked up in a map of SQL written in the
 * implementation. A filter value, a property key, a date and a time zone are
 * bound parameters. The site is always one site.
 */
export interface SeriesQuery {
	conversions?: boolean;
	history?: HistoryRequest;
	siteId: string;
	/** The site's IANA zone. Bound as a parameter, never part of a statement. */
	timeZone: string;
	range: LocalDateRange;
	/** `all` is one bucket over the whole range. */
	interval: "all" | Interval;
	metrics: Metric[];
	filters: QueryFilter[];
	/**
	 * The kinds of actor counted (#249). Left out, `person` only. An empty
	 * list counts nothing.
	 */
	kinds?: readonly ActorKind[];
}

export interface SeriesPoint {
	conversions?: { visitors: number; rate: number | null };
	/** The start of the bucket, inclusive. */
	start: Date;
	/** The end of the bucket, exclusive. */
	end: Date;
	/** The local date, or the local date and hour, in the site's zone. */
	label: string;
	values: MetricValues;
}

export interface SeriesResult {
	history?: HistoryEvidence;
	/** The instants the local range was cut at. */
	from: Date;
	to: Date;
	/** Every bucket of the range, in time order, empty ones as zeros. */
	points: SeriesPoint[];
	/** The time of the site's latest event, or null when it has none. */
	lastEventAt: Date | null;
	/** The same for each kind of source. */
	lastEventAtByKind: LatestByKind;
}

export interface BreakdownQuery {
	/** Extended native custom events only. */
	eventDetails?: boolean;
	/** Marked events (#51). Omit to skip, null for counts without money. */
	conversionBase?: string | null;
	history?: HistoryRequest;
	siteId: string;
	timeZone: string;
	range: LocalDateRange;
	dimension: AvailableDimension | "kind";
	/** The key of the property for `event_property`, else null. */
	propertyKey: string | null;
	/** All of one grain. The route refuses a mix. */
	metrics: Metric[];
	filters: QueryFilter[];
	/**
	 * The kinds of actor counted (#249). Left out, `person` only. An empty
	 * list counts nothing.
	 */
	kinds?: readonly ActorKind[];
	sortBy: SortField;
	direction: Direction;
	/** The store holds this to the page size limit whatever it is given. */
	limit: number;
	/** The store holds `offset + limit` to the row limit as well. */
	offset: number;
}

export interface ConversionMoney {
	currency: string;
	netMinor: number | null;
}

export interface BreakdownRow {
	revenue?: ConversionMoney[];
	details?: {
		actors: number;
		properties: {
			key: string;
			count: number;
			values: { value: string; count: number }[];
		}[];
	};
	conversions?: { visitors: number; revenue: ConversionMoney[] | null };
	/** Text a stranger wrote, exactly as stored. Null when the row has none. */
	value: string | null;
	values: MetricValues;
}

export interface BreakdownResult {
	history?: HistoryEvidence;
	from: Date;
	to: Date;
	rows: BreakdownRow[];
	hasMore: boolean;
	lastEventAt: Date | null;
	lastEventAtByKind: LatestByKind;
}

/**
 * One filter of the revenue reports (#65), on a label of the touch the query
 * reads. The operators are those of the query API, with the same meaning.
 */
export interface RevenueFilter {
	dimension: RevenueDimension;
	operator: Operator;
	/** One value for `eq`, `neq` and `contains`. One or more for `in`. */
	values: string[];
}

/**
 * A report over one site's money (#65). The money is read from the stored
 * revenue rows, and the visitors through the query of #13 in the same read
 * transaction, so they are the Overview's for the same range, filters and
 * zone. The site is always one site.
 */
export interface RevenueQuery {
	siteId: string;
	timeZone: string;
	range: LocalDateRange;
	/** True for live money, false for test money. */
	livemode: boolean;
	touch: Touch;
	filters: RevenueFilter[];
	/** The site's base currency. Bound, never SQL. */
	baseCurrency: string;
}

/**
 * The money of one currency. Every figure is a sum over the stored rows of
 * its types, in the currency's minor unit. `net` is the signed sum of the
 * four, never a remainder.
 */
export interface CurrencyMoney {
	currency: string;
	/** Payments and renewals. */
	gross: number;
	/** Refunds. */
	refunds: number;
	/** Returned refunds before any netting. */
	refundsReversed: number;
	/** Disputes, the money a dispute took back. */
	disputes: number;
	/** Funds returned by full or partial dispute reversals. */
	disputesWon: number;
	/** gross - refunds + refundsReversed - disputes + disputesWon, summed row by row. */
	net: number;
}

/** What a total or a row of the revenue reports holds. */
export interface RevenueFigures {
	/** Payments and renewals with an amount above zero. */
	purchases: number;
	/** Those purchases that are a customer's first purchase stored. */
	newCustomers: number;
	/** The base currency first, always, then the others in code order. */
	money: CurrencyMoney[];
}

/** Read-time checks of a refund, dispute or reversal against its payment. */
export const PAYMENT_ISSUES = [
	"payment_missing",
	"currency_mismatch",
	"attribution_mismatch",
	"refunds_exceed_payment",
	"disputes_exceed_payment",
	"reversal_without_original",
	"reversal_exceeds_original",
] as const;
export type PaymentIssue = (typeof PAYMENT_ISSUES)[number];
export interface PaymentWarning {
	issue: PaymentIssue;
	rows: number;
}

export interface RevenueTotalsResult {
	paymentWarnings: PaymentWarning[];
	from: Date;
	to: Date;
	/** The `visitors` metric of the query API for the same range and filters. */
	visitors: number;
	figures: RevenueFigures;
	lastEventAt: Date | null;
	lastEventAtByKind: LatestByKind;
}

/** The revenue reports cut in buckets of the site's zone (#285). */
export interface RevenueSeriesQuery extends RevenueQuery {
	interval: Interval;
}

export interface RevenueSeriesPoint {
	/** The start of the bucket, inclusive. */
	start: Date;
	/** The end of the bucket, exclusive. */
	end: Date;
	/** The local date, or the local date and hour, in the site's zone. */
	label: string;
	/** The `visitors` of the query API's series in this bucket. */
	visitors: number;
	/**
	 * The money of the bucket. Every currency that has money anywhere in the
	 * range is in every bucket, the base currency first, with zeros.
	 */
	figures: RevenueFigures;
}

export interface RevenueSeriesResult {
	paymentWarnings: PaymentWarning[];
	from: Date;
	to: Date;
	/** Every bucket of the range in time order, the Overview's buckets. */
	points: RevenueSeriesPoint[];
	lastEventAt: Date | null;
	lastEventAtByKind: LatestByKind;
}

export interface RevenueBreakdownQuery extends RevenueQuery {
	dimension: RevenueDimension;
	/** The store holds this to the page size limit whatever it is given. */
	limit: number;
	/** The store holds `offset + limit` to the row limit as well. */
	offset: number;
}

/** The three kinds of unexplained money (#24), in their order. */
export type UnexplainedState =
	| "before_install"
	| "no_web_session"
	| "unattributed";

export interface RevenueBreakdownResult {
	paymentWarnings: PaymentWarning[];
	from: Date;
	to: Date;
	/** A page of the attributed money, by the value of the touch. */
	rows: { value: string | null; visitors: number; figures: RevenueFigures }[];
	/** Always the three kinds, in their order, each a sum over its own rows. */
	unexplained: { state: UnexplainedState; figures: RevenueFigures }[];
	hasMore: boolean;
	lastEventAt: Date | null;
	lastEventAtByKind: LatestByKind;
}

/**
 * The place of a revenue row in the list of #310, newest first: its
 * `occurred_at` as whole microseconds since 1970 in text, which is the exact
 * value Postgres holds, and its id. Neither changes once the row is stored, and
 * the pair is unique.
 */
export interface RevenueRowKey {
	at: string;
	id: string;
}

/**
 * One page of a site's revenue rows (#310), newest first. The range, the mode,
 * the touch and the filters are the reports'. The actor of each row is
 * resolved with the links and shared marks made before `asOf`.
 */
export interface RevenueRowsQuery extends RevenueQuery {
	asOf: Date;
	/** The store holds this to the page size limit whatever it is given. */
	limit: number;
	/** The place of the last row of the page before, or null for the first page. */
	after: RevenueRowKey | null;
}

export type RevenueRowType =
	| "payment"
	| "renewal"
	| "refund"
	| "refund_reversed"
	| "dispute"
	| "dispute_reversed";

export interface RevenueRow {
	paymentIssues: PaymentIssue[];
	id: string;
	occurredAt: Date;
	type: RevenueRowType;
	/** As stored, never negative. The type gives the direction. */
	amountMinor: number;
	currency: string;
	/** A row with no state yet (stored before 0023) is `unattributed`. */
	state: "attributed" | UnexplainedState;
	basis: "user" | "session" | "customer" | "payment" | null;
	/** The channel and source of the touch asked for, or null when not attributed. */
	creditedTo: { channel: Channel; source: string | null } | null;
	/**
	 * Who the money belongs to (#210's rule). The user id of the row, else the
	 * linked user of its checkout session, else the session's visitor id unless
	 * that visitor id is marked as shared. Null otherwise.
	 */
	actor: { type: "user" | "visitor"; id: string } | null;
	/**
	 * True when the row carries a settled amount in the site's base currency,
	 * which the reports count in place of the amount as charged. The amount
	 * and its currency are not answered, only that the reports differ.
	 */
	settledInBase: boolean;
	/** The amount with tax as stored (#265), or null when none was given. */
	amountWithTaxMinor: number | null;
	/**
	 * True for a refund whose `amountMinor` was scaled by its payment's
	 * figures and is an estimate (#265, D2 option B).
	 */
	amountEstimated: boolean;
	key: RevenueRowKey;
}

export interface RevenueRowsResult {
	from: Date;
	to: Date;
	rows: RevenueRow[];
	hasMore: boolean;
	lastEventAt: Date | null;
	lastEventAtByKind: LatestByKind;
}

/**
 * What the Sites page needs of many sites at once (#118). The sites are the
 * ones the caller names, and the store reads no other. `now` is the caller's
 * clock, so a test fixes it.
 */
export interface SiteActivityQuery {
	/** Subset in Extended mode. Omit for no money. */
	revenueSiteIds?: readonly string[];
	/** The only sites read. An empty list reads nothing. */
	siteIds: string[];
	now: Date;
	/**
	 * The kinds of actor counted (#249). Left out, `person` only. An empty
	 * list counts nothing.
	 */
	kinds?: readonly ActorKind[];
}

export interface ActivityCounts {
	/** Distinct visitor ids. One person on another day is another id. */
	visitors: number;
	pageviews: number;
}

export interface HourlyPoint extends ActivityCounts {
	/** The start of a whole hour of the clock in UTC. */
	start: Date;
}

export interface SiteNet {
	currency: string;
	/** Null for a sum too large for JSON to carry exactly. */
	netMinor: number | null;
}

export interface SiteActivity {
	/** Live revenue, or null without evidence of a live connection. */
	revenue: { current: SiteNet[]; previous: SiteNet[] } | null;
	siteId: string;
	/** `[since, until)` of the result. */
	current: ActivityCounts;
	/** The 24 hours before, `[previousSince, since)`. */
	previous: ActivityCounts;
	/** Always 24 points, oldest first, the last one the hour in progress. */
	hourly: HourlyPoint[];
	/** The latest event of the site over all time, or null. */
	lastEventAt: Date | null;
	/** The same for each kind of source. */
	lastEventAtByKind: LatestByKind;
}

export interface SiteActivityResult {
	/** The window: `since` is 24 hours before `until`, which is `now`. */
	since: Date;
	until: Date;
	previousSince: Date;
	/** One entry for each site given, in the order given. */
	activities: SiteActivity[];
}

/** Who is on one site right now (#33). */
export interface LiveQuery {
	siteId: string;
	/** Include country counts for the same visitors when requested (#531). */
	countries?: boolean;
	/** The start of the window. An event at this instant counts. */
	since: Date;
	/** The end of the window, the clock. An event at this instant counts. */
	until: Date;
	/**
	 * The kinds of actor counted (#249). Left out, `person` only. An empty
	 * list counts nothing.
	 */
	kinds?: readonly ActorKind[];
}

export interface LiveResult {
	/** Distinct visitor ids with an event in the window. Events with none are not counted. */
	visitors: number;
	countries?: LiveCountry[];
	/** The time of the site's latest event, or null when it has none. */
	lastEventAt: Date | null;
	lastEventAtByKind: LatestByKind;
}

export interface LiveCountry {
	country: string | null;
	visitors: number;
	/** Of these visitors, how many were active in the last 15 seconds. */
	recent: number;
}

/**
 * A sum of money in a report is past 2^53 - 1, the largest whole number JSON
 * carries exactly (#65). The write schema allows each row up to that bound, so
 * two rows can make a sum no answer can hold. The route answers a fixed 409.
 */
export class SumTooLargeError extends Error {
	override name = "SumTooLargeError";
	constructor() {
		super("A sum of money is past what JSON carries exactly.");
	}
}

/** A query ran past its time limit and the database stopped it. */
export class QueryTimeoutError extends Error {
	override name = "QueryTimeoutError";
	/** The driver code of a cancelled statement, for the log. */
	readonly code = "57014";
	constructor() {
		super("A query ran past its time limit.");
	}
}

/**
 * The server is full, so the query was not answered. Either every connection
 * the query routes may use was in use for the whole wait (no `code`), or the
 * database said it is out of a resource (SQLSTATE class 53, #157), and `code`
 * is that SQLSTATE. The route answers 503 `busy` for both. Ingest, the site
 * routes and `/health` have their own connections and are not affected.
 */
export class QueryBusyError extends Error {
	override name = "QueryBusyError";
	/** The SQLSTATE of the database's refusal, for the log. Never the statement. */
	readonly code?: string;
	constructor(code?: string) {
		super("No query connection was free in time.");
		if (code !== undefined) this.code = code;
	}
}

/** What the partition check found. */
export interface PartitionCheck {
	/**
	 * The months, as `YYYY-MM` in UTC, that have no partition. The month of
	 * `now` and the `monthsAhead` months after it are looked at.
	 */
	missingMonths: string[];
	/** Rows that sit in the default partition. Each one is a stray. */
	defaultPartitionRows: number;
}

/**
 * The register of one site (#180, migration 0019): every event name and
 * every property key its stored events carry. Names and keys only, never a
 * value.
 */
export interface StoredRegister {
	names: string[];
	keys: string[];
}

/** Where the register in memory (`name-register.ts`) reads a site's stored register. */
export interface RegisterStore {
	/** The stored register of one site, and of no other. */
	readRegister(siteId: string): Promise<StoredRegister>;
}

export type OverrideActor = { type: "user" | "visitor"; actor: string };
export type ActorOverride = {
	kind: "bot" | "person";
	at: Date;
	keyId: string | null;
};
export type TrafficQuery = Pick<
	ActorListQuery,
	"siteId" | "timeZone" | "range"
> & { kinds: ActorKind[]; includeSessions?: boolean };
export interface TrafficResult {
	days: { day: string; kind: ActorKind; events: number }[];
	reasons: { reason: string; sessions: number }[];
	sessions: {
		id: string;
		type: "user" | "visitor";
		actor: string;
		started_at: string;
		pageviews: number;
		reasons: string[];
		override: {
			kind: "person" | "bot";
			by: "key" | "owner";
			key_id: string | null;
			at: string;
		} | null;
	}[];
}
export interface Credential {
	generation: string;
	hash: Buffer;
}
export type ActorAction = OverrideActor & {
	siteId: string;
	action: "exclude" | "delete";
	keyId: string | null;
};
export interface PersistentStore {
	isBlocked?(site: string, credential: Credential, at: Date): Promise<boolean>;
	read(
		siteId: string,
		credential: Credential,
		at: Date,
	): Promise<Buffer | null>;
	issue(
		siteId: string,
		credential: Credential,
		visitor: Buffer,
		expires: Date,
	): Promise<boolean>;
	revoke(siteId: string, hash: Buffer): Promise<void>;
}
/** Site-wide event evidence for a silence check (#35), excluding synthetic
 * tests and provider webhooks. Both prior weekly windows are half-open. */
export interface SilenceQuery {
	siteId: string;
	zone: string;
	now: Date;
	minutes: number;
	threshold: number;
}
export interface SilenceEvidence {
	lastEventAt: Date | null;
	history: boolean;
	expected: boolean;
}
export interface SaleContext {
	firstReferrer: string | null;
	lastReferrer: string | null;
	actor: { type: "visitor" | "user"; id: string } | null;
	startedAt: Date | null;
	sessions: number;
}
export interface EventStore extends RegisterStore {
	saleContext?(site: string, paymentId: string): Promise<SaleContext | null>;
	configureObjections?(hash: import("./pg-objections.js").ActorHasher): void;
	userExcluded?(site: string, user: string): Promise<boolean>;
	sessionExcluded?(siteId: string, sessionId: string): Promise<boolean>;
	actOnActor?(
		input: ActorAction,
	): Promise<import("../visitors.js").SessionRef[] | null>;
	/** Optional for app fixtures. Missing evidence is reported as unknown. */
	searchEvidence?(
		query: import("./pg-search-evidence.js").SearchEvidenceQuery,
	): Promise<import("./pg-search-evidence.js").SearchEvidence | null>;
	privacyEvidence?(
		siteId: string,
		now: Date,
	): Promise<import("./privacy-evidence.js").PrivacyEvidence | null>;
	readonly persistence?: PersistentStore;
	deleteExpiredVisitors?(at: Date): Promise<void>;
	traffic(query: TrafficQuery): Promise<TrafficResult>;
	readOverride(
		siteId: string,
		actor: OverrideActor,
	): Promise<ActorOverride | null>;
	writeOverride(
		siteId: string,
		actor: OverrideActor,
		kind: ActorOverride["kind"] | null,
		keyId: string | null,
	): Promise<ActorOverride | null>;
	/**
	 * Writes the events and, in the same transaction, the sessions they
	 * carry, and every event name and property key of the batch into the
	 * register of its site (#180), where a name or key already there is left
	 * with the time it was first seen. A session that several events carry is written once, with the
	 * state the last of them holds. The transaction is all or nothing. It
	 * throws `DataRefusedError` when the data of the batch is what the
	 * database refused, and any other error when the database or the
	 * connection failed.
	 *
	 * A session row always covers the events written for it (#158): its start
	 * is no later than the earliest of them and its last activity no earlier
	 * than the latest, whatever state the events carry. A state that knows
	 * fewer events than the row never overwrites the row's counts and pages,
	 * and it still widens the row's span to its own events.
	 */
	insertBatch(events: NewEvent[]): Promise<{
		inserted: number;
		excludedSites?: string[];
		usageRefused?: number;
	}>;
	/** Read the committed label before accepting more events on a stop site. */
	isScoredBot(siteId: string, sessionId: string): Promise<boolean>;
	/**
	 * Writes server events (#73) and their idempotency keys in one
	 * transaction, so a key is never stored without its event. The names and
	 * keys of the events it writes go into the register in the same
	 * transaction (#180). The store applies no plan and no cap itself. An
	 * event whose key its site already holds, stored less than 48 hours
	 * before `now`, is not written and is counted as a duplicate. An older key
	 * counts as new and is stored again with `now`. Every other event is
	 * given to `judge` when there is one (#196), and is written as it returns
	 * it, or not at all, and then its key is not kept, so a retry is judged
	 * again. Two events of one call with the same site and key are the
	 * caller's to remove first. An event whose time falls in a month the
	 * events table has no partition for is written at `now`. Throws as
	 * `insertBatch` does, and then nothing is written.
	 */
	insertServerEvents(
		events: NewServerEvent[],
		now: Date,
		judge?: ServerEventJudge,
	): Promise<ServerWriteResult>;
	/** Deletes the idempotency keys stored before `before`. Returns how many. */
	deleteServerEventKeysBefore(before: Date): Promise<number>;
	/**
	 * Today's salt for `day` (`YYYY-MM-DD`, UTC). When there is none, `fresh`
	 * is stored as the day's salt. Two callers at once get the same salt,
	 * whichever of their candidates won.
	 */
	getOrCreateSalt(day: string, fresh: Buffer): Promise<Buffer>;
	/** The salt of `day`, or null. Never creates one. */
	findSalt(day: string): Promise<Buffer | null>;
	/** Delete salts before `day`. For resolver cleanup, also protect
	 * the two active UTC dates according to the database clock (#236). */
	deleteSaltsBefore(day: string, source?: "resolver"): Promise<number>;
	/**
	 * The most recently active session of `siteId` that one of the visitor ids
	 * started under and whose last activity is at or after `notBefore`.
	 */
	findOpenSession(
		siteId: string,
		visitorIds: Buffer[],
		notBefore: Date,
	): Promise<FoundSession | null>;
	/**
	 * Links a stored session to a user (#79), in one transaction that holds a
	 * lock on the site and the visitor id, so two identifies of one visitor
	 * are decided one after the other. A visitor id marked as shared is
	 * refused. A session that has a link keeps it. A session that is not
	 * stored is refused, so a link always names a stored session. When the
	 * visitor id has a link to a user other than this one, it is marked as
	 * shared. Throws when the database fails, and then nothing is written.
	 */
	linkSession(input: SessionLinkInput): Promise<StoreLinkOutcome>;
	/**
	 * Writes the traits of one identify (#178), the latest value for each key
	 * of the user on the site, in one transaction. Reports additional drops
	 * if the site's allowlist tightened while the identify was in flight. A trait from the browser
	 * never replaces one from the backend. A backend trait replaces either.
	 * Throws when the database fails, and then nothing is written.
	 */
	writeTraits(
		input: TraitWrite,
	): Promise<{ notAllowed: number; email: number }>;
	/** Delete only traits the current policy hides. Return rows removed (#221). */
	pruneTraits(siteId: string): Promise<number>;
	/**
	 * The events of one site from `from` to `to`, oldest first, at most
	 * `MAX_ACTOR_ROWS`, each with its actor (#79): the event's own user for a
	 * server event, else the user its session is linked to, else its visitor
	 * id. The actor comes from the one expression in `pg-identity.ts`, which
	 * every statement that needs an actor uses. Reads only, under the query
	 * time limit.
	 */
	eventActors(query: ActorQuery): Promise<EventActor[]>;
	/**
	 * One page of the actors of one site (#68), in the order the query names,
	 * after the key it gives. Each session's actor is its link's user, made
	 * before `asOf`, else its visitor id, and a server event's actor is its
	 * own user, as in `actorUserSql`. Nothing is joined on a visitor id
	 * alone. Reads only, under the query time limit.
	 */
	listActors(query: ActorListQuery): Promise<ActorListResult>;
	/**
	 * How many of the site's events received in `[from, to)` a traffic rule
	 * could have judged (#114), what a rule's share is measured against: every
	 * origin but `server`, the events a site's backend sends, which no rule
	 * judges. Beside it, `browser` is how many of them came from a browser
	 * (#273), the one origin a rule on the address of a proxy that is not
	 * trusted can take whole. A row that flipped from a reported request to a
	 * browser row is a browser row. Declared counts retained bot rows (#213)
	 * included in judged, so doctor need not add them twice.
	 */
	countJudgedEvents(query: {
		siteId: string;
		from: Date;
		to: Date;
	}): Promise<{ judged: number; browser: number; declared: number }>;
	/**
	 * One site's metrics over a range of local days, in buckets, with empty
	 * buckets as zeros. Totals are one bucket. Reads only. Runs under a time
	 * limit and throws `QueryTimeoutError` when it is hit.
	 */
	timeSeries(query: SeriesQuery): Promise<SeriesResult>;
	/**
	 * Several series one after another, on one connection and in one read
	 * only transaction, so one request holds one connection and one time
	 * limit however many periods it compares. Answers in the order asked.
	 */
	timeSeriesMany(queries: SeriesQuery[]): Promise<SeriesResult[]>;
	/**
	 * Rows of one dimension of one site with their metrics, sorted, with ties
	 * broken by the value, limited and paged by an offset. Same limits.
	 */
	breakdown(query: BreakdownQuery): Promise<BreakdownResult>;
	/**
	 * One site's money over a range of local days (#65), with the visitors of
	 * the same range and filters beside it, in one read only transaction under
	 * the query time limit. Reads only.
	 */
	revenueTotals(query: RevenueQuery): Promise<RevenueTotalsResult>;
	/**
	 * One site's attributed money by a label of a touch, a page of rows, and
	 * the three kinds of unexplained money always. Same transaction and limit.
	 */
	revenueBreakdown(
		query: RevenueBreakdownQuery,
	): Promise<RevenueBreakdownResult>;
	/**
	 * The totals of `revenueTotals` in the buckets of the query API's series
	 * for the same range, zone, interval and filters (#285), read in the same
	 * transaction, so the buckets and their visitors are the Overview's.
	 */
	revenueSeries(query: RevenueSeriesQuery): Promise<RevenueSeriesResult>;
	/**
	 * One page of a site's revenue rows, newest first by `occurred_at` and
	 * then by id, after the key given (#310). Same transaction and limit.
	 */
	listRevenueRows(query: RevenueRowsQuery): Promise<RevenueRowsResult>;
	/** Bounded read of one provider’s statement fields only (#81). */
	reconciliationRows(
		siteId: string,
		livemode: boolean,
		since: Date,
		until: Date,
		provider?: "stripe" | "polar",
	): Promise<Movement[]>;
	/**
	 * The last 24 hours, the 24 hours before and 24 hourly points for each of
	 * the sites named, with each site's latest event. A fixed number of
	 * statements however many sites are named, in one read only transaction
	 * under the query time limit. Reads only the sites it is given.
	 */
	siteActivity(query: SiteActivityQuery): Promise<SiteActivityResult>;
	/**
	 * The distinct visitor ids of one site with an event from `since` to
	 * `until`, both included, and the time of the site's latest event. Reads
	 * only, through the query pool, under the same time limit.
	 */
	liveVisitors(query: LiveQuery): Promise<LiveResult>;
	/**
	 * The time of the latest browser event of each host name given, in the
	 * order given, with null for a host name that never had one (#97). It
	 * reads only the rows of the one site, newest first, so a host name that
	 * went quiet is found by walking the site's own events back in time, which
	 * the time limit holds. A test event is never in the table, so it is never
	 * counted. Through the query pool, under the same time limit.
	 */
	hostnameActivity(query: HostnameActivityQuery): Promise<HostnameActivity[]>;
	/**
	 * How many rows of one site break each of the four session invariants
	 * (#185), and how many session rows the site has, from one statement and
	 * so from one snapshot. Every part of it reads one site's rows through an
	 * index that starts with the site. It reads every event of the site that
	 * names a session, so it runs through the query pool under the same time
	 * limit and throws `QueryTimeoutError` when it is hit.
	 */
	sessionInvariants(query: SessionInvariantsQuery): Promise<SessionInvariants>;
	markerComparison(
		query: import("../query/marker-comparison.js").ComparisonQuery,
	): Promise<import("../query/marker-comparison.js").ComparisonResult>;
	/** Ordered progress for a saved definition, through the query pool (#87). */
	funnel(query: FunnelQuery): Promise<FunnelResult>;
	/**
	 * One page of one actor's journey (#74), in the order of "The journey" in
	 * `docs/architecture.md`. A user's sessions are found through the links
	 * by the site and the user, and never by a visitor id. Reads only, under
	 * the query time limit.
	 */
	journey(query: JourneyQuery): Promise<JourneyResult>;
	buyerPaths(query: BuyerPathsQuery): Promise<BuyerPathsResult>;
	purchaseTime(query: FirstPaymentQuery): Promise<PurchaseTimeResult>;
	delete(query: TimeRange): Promise<unknown>;
	/**
	 * Which of the coming months have no partition and how many rows sit in
	 * the default partition. Read only. Never throws for a missing month.
	 */
	checkPartitions(now: Date, monthsAhead: number): Promise<PartitionCheck>;
}
