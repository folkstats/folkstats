import { randomBytes, randomUUID } from "node:crypto";
import type { AddressWatch } from "./address-watch.js";
import {
	clientAddress,
	createTrustedProxies,
	reportedAddress,
	type TrustedProxies,
} from "./client-address.js";
import { reduceAgent } from "./device.js";
import {
	type EventStore,
	type FoundSession,
	MAX_PAGE_LENGTH,
	type SessionRecord,
	type SessionSource,
} from "./store/event-store.js";
import { visitorHash } from "./visitor-id.js";

/**
 * Who sent an event, and which session it belongs to (#37). Called by ingest
 * after the event is valid and its site is known, and before it goes into the
 * write buffer. See "Identity" and "The client address" in
 * docs/architecture.md.
 *
 * THE ADDRESS AND THE USER AGENT. They are read in `identify` and live only
 * as local values there. They go into the hash and into the one-address
 * count and nowhere else. They are not on the result, not stored, not logged
 * and not part of any error.
 *
 * THE LIMIT OF THE ID. Two people behind one network, on the same browser
 * version, share a visitor id for the day, and a proxy that is not named in
 * METRICS_TRUSTED_PROXIES makes everyone share one. The id is for counting.
 * Nothing may join two people, two journeys or a payment on it alone.
 *
 * ONE PROCESS. Open sessions are kept in memory, keyed by site and visitor
 * id, so most events cost no database read. That is correct for one server
 * process only. Two instances behind a balancer would each keep their own
 * view of a session, and one visitor's events could split into two sessions.
 * Run one instance, or send one visitor always to the same instance. An
 * open session that left memory is looked for in the table. One that had no
 * event since this process started is not continued (#79), so each session
 * open across a restart splits once.
 *
 * A SESSION is the run of one visitor's events on one site with no gap over
 * 30 minutes. A gap of exactly 30 minutes continues the session. A longer
 * one starts a new session.
 *
 * MIDNIGHT. The salt changes at 00:00 UTC. When today's id has no open
 * session, the id is computed again with yesterday's salt. An open session
 * under that id is continued, and the event carries that session's id. So a
 * session that began at 23:50 goes on as one, under the id it began with, for
 * as long as the gap stays within 30 minutes.
 *
 * THE END OF A SESSION (#79). Besides the gap, a session ends when an event
 * carries the reset mark of the tracker's `reset()`, and when an identity link
 * ends it (`endSession`, see `identity-links.ts`). An ended session is never
 * continued, also when memory no longer holds what followed it.
 * - A session found in the table that has a link is never continued. The
 *   event starts a new session with no link.
 * - A session found in the table with no event since this process started
 *   is not continued. Memory knows nothing of how it ended, whether by a
 *   reset whose marked event was never written or by a link. The cost is
 *   that each session open across a restart splits once.
 * - An ended session's id is kept in memory until 30 minutes after its last
 *   event, when the table would no longer offer it. A session found in the
 *   table under a kept id is not continued, so the cache dropping the session
 *   that followed it, before the buffer wrote it, changes nothing.
 * - That memory holds as many ids, over all sites, as the cache holds
 *   sessions. When it must forget one, the site with the most ids forgets its
 *   oldest, and no session of that site is continued from the table until 30
 *   minutes after the forgotten session's last event. Sessions of that site
 *   split then, and nothing is joined. Other sites go on as before.
 * Anyone can send the reset mark. It ends only the session of the sender's
 * own visitor id, so all it can do is split sessions. It never joins any.
 *
 * THE OPEN SESSION OF AN IDENTIFY (#83). `openSession` finds the session the
 * next event of a visitor would continue, from the site, the address and the
 * user agent, under today's id and then yesterday's, inside the lanes of
 * both. It counts no event, changes no session and makes none. The address
 * is read, hashed and dropped there, as for an event, and is not counted by
 * the one-address watch, because an identify is not traffic. A session it
 * finds in the table is put back in memory as the open one, as an event
 * would have done, so the identity link that follows sees it as current.
 *
 * THE LANES. Events of one visitor id are resolved one at a time. An event
 * takes the lane of today's id and, after midnight, of yesterday's too, so an
 * identity link, which takes the lane of its session's id, is ordered against
 * every event that could continue that session.
 *
 * WHAT WAS TAKEN (#343). A session counts only the events the write buffer
 * took. `identify` builds the session as the event would leave it and hands
 * both to `take`, the buffer, then keeps the session in memory and marks the
 * page only when the buffer took it. The buffer's `add` is synchronous, so
 * its check for room and its append are one step and two events never both
 * take one free place, and nothing is awaited from the answer to the change
 * in memory. Every other event of the visitor, and an identity link or an
 * identify of it, waits in the visitor's lane until the change is made, so
 * none of them sees a session that counts a refused event. When the buffer
 * refuses, the session in memory, the marks of #89 and the cache are left as
 * they were. A reset mark (#79) has ended the open session by then, and that
 * stays. The visitor's next event starts a new session, which splits a visit
 * and counts nothing twice. An event the database refuses later, alone
 * (`unstorable`), was taken and counted and is not taken back. In the middle
 * of a visit its session row counts one more event than it has rows. As the
 * first of a visit it also gives the row its entry and landing page, its
 * source and its start, which the store's earliest start keeps. As the last
 * the row is right, since no stored event carries it. Each such event adds
 * one, and each is counted once as `unstorable`.
 */

export const SESSION_GAP_MS = 30 * 60_000;
/** The most open sessions kept in memory. About 300 bytes each. */
export const MAX_OPEN_SESSIONS = 50_000;
const DAY_MS = 24 * 60 * 60_000;
/**
 * How far apart a page view from the script and a page request from the
 * site's server may arrive and still be one page view (#89).
 */
export const PAGE_MATCH_WINDOW_MS = 60_000;
/** The most unmatched page views kept for one open session (#89). */
export const MAX_PAGE_MARKS = 8;

/**
 * Where a page view came from (#89). `browser` is the script on
 * `POST /api/event`, and `request` a page request the site's own server
 * reported on `POST /v1/page-requests`.
 */
export type PageOrigin = "browser" | "request";

export interface IdentifyInput {
	persistentId?: Buffer;
	siteId: string;
	/** The socket's peer, from the connection and never from a header. */
	socketAddress: string | undefined;
	/** Only `x-forwarded-for` and `user-agent` are read from it. */
	headers: Headers;
	/**
	 * The address and the user agent as a site's backend passed them on
	 * (#89). When given, the socket and the headers above are not read.
	 */
	client?: { address: string; userAgent: string };
	/** Where the event came from (#89). `browser` when not given. */
	origin?: PageOrigin;
	type: "pageview" | "event";
	/** The event's address with no query and no fragment, or null. */
	url: string | null;
	/** The time the server received the event. */
	at: Date;
	/**
	 * Where this event says the visit came from (#43). It is called only when
	 * the event starts a session, so a session that goes on is never
	 * relabelled and an event that continues one costs no classification.
	 */
	source?: () => SessionSource | null;
	/**
	 * True when the event carries the tracker's reset mark (#79). The visitor's
	 * open session ends and the event starts a new one.
	 */
	reset?: boolean;
	stopBots?: boolean;
	/**
	 * Hands the event to the write buffer with its visitor id and the session
	 * as the event leaves it, and says whether the buffer took it (#343).
	 * Called synchronously, in the step that keeps the session, and never for
	 * a page view that is a duplicate. When it returns false nothing about
	 * the session changes and no page is marked. Without one every event
	 * counts as taken.
	 */
	take?: (identity: { visitorId: Buffer; session: SessionRecord }) => boolean;
}

/**
 * Who an identify is about (#83). Either the request of the browser itself,
 * read as an event's is, or the address and the user agent of the browser's
 * request as a site's backend received them and passed them on.
 */
export type IdentifyClient =
	| {
			/** The socket's peer, from the connection and never from a header. */
			socketAddress: string | undefined;
			/** Only `x-forwarded-for` and `user-agent` are read from it. */
			headers: Headers;
	  }
	| {
			/** An IPv4 or IPv6 address. Anything else finds no session. */
			address: string;
			userAgent: string;
	  };

export interface OpenSessionInput {
	persistentId?: Buffer;
	siteId: string;
	client: IdentifyClient;
	at: Date;
}

export interface Identity {
	/** The id of the session's visitor. Yesterday's id for a session that crossed midnight. */
	visitorId: Buffer;
	/** The state of the session after this event. A new object each time. */
	session: SessionRecord;
	/**
	 * True when this page view is one the session already counted from the
	 * other origin (#89). The session is then returned as it was.
	 */
	duplicate: boolean;
	/**
	 * For a page view from the script that matched a page request the site's
	 * server reported first (#89): the time that request was received. The
	 * script's page view is then stored in the request's place, at that time,
	 * so the page counts once and the evidence that the script ran is kept.
	 * Null otherwise. A request that matches a page view of the script is
	 * only a duplicate, because the script's row is the one kept.
	 */
	replacesRequestAt: Date | null;
	/**
	 * True when `take` refused the event (#343). The session in memory is as
	 * it was before the event, and `session` is the state that was offered
	 * and not kept.
	 */
	refused: boolean;
	stopped?: boolean;
}

/**
 * What ending a session and asking whether it is open read of it. The
 * session, its site and visitor id, and its last activity (#18 links a
 * stored session that a revenue event names, with no record in memory).
 */
export type SessionRef = Pick<
	SessionRecord,
	"id" | "siteId" | "visitorId" | "lastActivityAt"
>;

export interface VisitorResolver {
	/** Read the same process-local watch that observes this resolver's traffic. */
	addressState?: AddressWatch["state"];
	identify(input: IdentifyInput): Promise<Identity>;
	/**
	 * The visitor's open session at `at`, the one its next event would
	 * continue, or null (#83). Counts no event and makes no session.
	 */
	openSession(input: OpenSessionInput): Promise<SessionRecord | null>;
	/** How many open sessions are in memory. */
	openSessions(): number;
	/** How many unmatched page views are kept in memory (#89). */
	pageMarks(): number;
	/**
	 * The pairing of a page view with the site's own traffic (#114). A page
	 * that the script sends and the site's server reports must end stored
	 * once or counted under a traffic rule once, never both and never
	 * neither, so a page view a rule matched takes part in the rule of #89
	 * without making a visitor or a session.
	 *
	 * With `internal` true, the page view is one a rule matched. It is
	 * `stored` when the visitor's open session in memory holds an unmatched
	 * page view of the same page from the other origin (the page is stored,
	 * so this one is its duplicate, #289), and `second` when an unmatched page
	 * view of the site's own traffic from the other origin is held (the page
	 * is counted under a rule already). Otherwise it is kept as such a page
	 * view and is `first`. With `internal` false, it is `second` only when an unmatched
	 * page view of the site's own traffic from the other origin is held. Each
	 * match takes the mark it matched. Nothing is kept for a site that has
	 * reported no page request in this process, as for #89, and a custom
	 * event or an event with no address is always `first`.
	 */
	pairInternal(input: PairInput): Promise<"first" | "second" | "stored">;
	/** How many unmatched page views of the site's own traffic are kept (#114). */
	internalMarks(): number;
	/** How many entries the sweep of those marks holds, for a test (#114). */
	queuedMarks(): number;
	/**
	 * Forgets every open session and every ended session id in memory, as a
	 * cache that is full does. Open sessions are found again in the table. It
	 * keeps the time the process started, so it is not a restart. A restart is
	 * a new resolver.
	 */
	clearSessionCache(): void;
	/**
	 * Runs `work` in the lane of one visitor id, so no event that could
	 * continue a session of that id is resolved while it runs, across
	 * midnight too (#79). Used by identity links.
	 */
	withVisitor<T>(
		siteId: string,
		visitorId: Buffer,
		work: () => Promise<T>,
	): Promise<T>;
	/**
	 * Ends a session (#79). It leaves memory if it is there, and it is never
	 * continued from the table. The visitor's next event starts a new session.
	 */
	endSession(session: SessionRef, at: Date): void;
	/**
	 * Ends the open session of one visitor id in memory, whatever its id, and
	 * does nothing when there is none (#18). Rule 5 of #79 needs it when a
	 * link made for another, older session of the visitor id marks the id as
	 * shared. Called in the visitor's lane.
	 */
	endVisitorSession(siteId: string, visitorId: Buffer, at: Date): void;
	/**
	 * Whether `session` is its visitor's open session at `at` (#79). False when
	 * it was ended, when a later session took its place, when it has been idle
	 * for more than 30 minutes, and when memory no longer holds it. Called in
	 * the visitor's lane, so no event changes the answer before the caller
	 * acts on it.
	 */
	isCurrent(session: SessionRef, at: Date): boolean;
}

/** What `pairInternal` reads (#114). The address and the user agent are hashed and dropped. */
export interface PairInput {
	siteId: string;
	socketAddress: string | undefined;
	headers: Headers;
	client?: { address: string; userAgent: string };
	origin: PageOrigin;
	type: "pageview" | "event";
	url: string | null;
	at: Date;
	/** True when a traffic rule matched the page view. */
	internal: boolean;
}

/** The most visitors whose unmatched page views of the site's own traffic are kept (#114). */
export const MAX_INTERNAL_VISITORS = 10_000;

/**
 * The most marks of the site's own traffic kept at once, over every visitor
 * (#114). Internal traffic spends only the tokens of its addresses, and the
 * marker and a user agent are public, so a stranger with many addresses could
 * otherwise grow the marks of one window without a bound. Past it the oldest
 * mark is dropped with its entry, and its page no longer pairs.
 */
export const MAX_INTERNAL_MARKS = 8 * MAX_INTERNAL_VISITORS;

export interface VisitorResolverOptions {
	country?: (address: string) => string;
	store: EventStore;
	/** Proxies whose `X-Forwarded-For` counts. None by default. */
	trusted?: TrustedProxies;
	watch?: AddressWatch;
	maxOpenSessions?: number;
	/**
	 * The most marks of the site's own traffic kept at once (#114). The
	 * default is `MAX_INTERNAL_MARKS`. A test gives a small one, so it can
	 * cross the bound with little work (#293).
	 */
	maxInternalMarks?: number;
	/**
	 * The most visitors whose marks of the site's own traffic are kept (#114).
	 * The default is `MAX_INTERNAL_VISITORS`.
	 */
	maxInternalVisitors?: number;
	/**
	 * When this process started (#79). A session found in the table with no
	 * event since then is not continued. The default is the time of the first
	 * event the resolver handles.
	 */
	startedAt?: Date;
}

/** The bounds on the marks of the site's own traffic in force for these options (#293). */
export function internalLimitsOf(
	options: Pick<
		VisitorResolverOptions,
		"maxInternalMarks" | "maxInternalVisitors"
	>,
): { marks: number; visitors: number } {
	return {
		marks: options.maxInternalMarks ?? MAX_INTERNAL_MARKS,
		visitors: options.maxInternalVisitors ?? MAX_INTERNAL_VISITORS,
	};
}

const dayOf = (at: Date): string => at.toISOString().slice(0, 10);

/** A page view of an open session that is not matched yet (#89). */
interface PageMark {
	hash: number;
	origin: PageOrigin;
	at: number;
}

/**
 * FNV-1a over the page's address, 32 bits. Two addresses of one session that
 * share a hash inside one minute would be taken for one page, which is a
 * chance of about one in a billion for each pair.
 */
function pageHash(page: string): number {
	let hash = 0x811c9dc5;
	for (let i = 0; i < page.length; i++) {
		hash ^= page.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return hash >>> 0;
}

/** The path of an address, capped. Null when there is no address or it cannot be read. */
function pathOf(url: string | null): string | null {
	if (url === null) return null;
	try {
		return new URL(url).pathname.slice(0, MAX_PAGE_LENGTH);
	} catch {
		return null;
	}
}

export function createVisitorResolver(
	options: VisitorResolverOptions,
): VisitorResolver {
	const { store, watch } = options;
	const trusted = options.trusted ?? createTrustedProxies([]);
	const maxOpen = options.maxOpenSessions ?? MAX_OPEN_SESSIONS;
	const limits = internalLimitsOf(options);

	// The salts of today and yesterday, by day. Yesterday's may be null.
	const salts = new Map<string, Promise<Buffer | null>>();
	let currentDay = "";
	let cleanedFor = "";

	/** Today's salt, made on first use. Two instances end up with the same one. */
	function todaySalt(day: string): Promise<Buffer> {
		let known = salts.get(day);
		if (known === undefined) {
			known = store.getOrCreateSalt(day, randomBytes(32));
			salts.set(day, known);
			known.catch(() => {
				if (salts.get(day) === known) salts.delete(day);
			});
		}
		return known as Promise<Buffer>;
	}

	/** Yesterday's salt if it exists. Never made. */
	function yesterdaySalt(day: string): Promise<Buffer | null> {
		let known = salts.get(day);
		if (known === undefined) {
			known = store.findSalt(day);
			salts.set(day, known);
			known.catch(() => {
				if (salts.get(day) === known) salts.delete(day);
			});
		}
		return known;
	}

	/**
	 * Keeps only today's and yesterday's salts in memory, and deletes older
	 * ones from the table once a day. The `old_salts` job (#63) deletes them
	 * too, for an install that gets no event. This delete stays as the
	 * backstop in every process, whatever METRICS_JOBS says, so deleting a
	 * salt never depends on a runner being alive.
	 */
	async function newDay(day: string, previous: string): Promise<void> {
		if (currentDay !== day) {
			currentDay = day;
			for (const key of salts.keys()) {
				if (key !== day && key !== previous) salts.delete(key);
			}
		}
		if (cleanedFor !== day) {
			try {
				await store.deleteSaltsBefore(previous, "resolver");
				cleanedFor = day;
			} catch {
				// Tried again with the next event. Never stops an event.
			}
		}
	}

	// Insertion order is the order of the latest touch, oldest first.
	const open = new Map<string, SessionRecord>();
	const keyOf = (siteId: string, visitorId: Buffer) =>
		`${siteId}:${visitorId.toString("hex")}`;

	// The page views of each open session that no page view from the other
	// origin has matched yet, by session id, oldest first (#89). A mark holds
	// a hash of the page's address, never the address, so the memory is the
	// same whatever a page's path holds. It leaves with its session.
	const marks = new Map<string, PageMark[]>();

	// The sites that have reported a page request in this process (#89). Only
	// their sessions keep marks, so a site that runs only the script hashes
	// nothing and keeps nothing for a rule it does not use. It is kept by site
	// and not by session, because the script's page view usually arrives
	// before the server's report of the same page in a session that has seen
	// no report yet. The first such page after a restart can count twice.
	const reporting = new Set<string>();

	// The unmatched page views of the site's own traffic, which make no
	// session, by site and visitor id (#114). Each holds a hash of the page's
	// address, as a mark of #89 does. The key holds the visitor id, a keyed
	// hash of the address and the user agent, so no mark outlives the window:
	// every call sweeps first (recheck of #114). A mark leaves when it
	// matches, at the first call after it is older than the window, whatever
	// visitor that call is about, or when the map is full, oldest visitor
	// first.
	const internal = new Map<string, PageMark[]>();
	// Every mark kept, by its visitor and its time, in the order kept, which is
	// the order of time because a call's time is the server's clock when the
	// event arrived. The sweep reads it from the front and stops at the first
	// mark inside the window. A mark that matched or was pushed out is no
	// longer in its visitor's list, so its entry here finds nothing to take.
	// Refreshing a visitor adds an entry for the new mark and leaves the old
	// mark's entry where it was, so each entry stays in time order.
	let queue: { key: string; at: number }[] = [];
	let head = 0;

	/**
	 * Takes every mark more than the window away from `at` from the marks of
	 * the site's own traffic. Away either way, so a clock that steps back by
	 * more than the window does not pin the marks until it catches up.
	 */
	function sweep(at: number) {
		const far = (time: number) => Math.abs(at - time) > PAGE_MATCH_WINDOW_MS;
		while (head < queue.length) {
			const entry = queue[head] as { key: string; at: number };
			if (!far(entry.at)) break;
			head++;
			const list = internal.get(entry.key);
			if (list === undefined) continue;
			const kept = list.filter((mark) => !far(mark.at));
			if (kept.length === 0) internal.delete(entry.key);
			else internal.set(entry.key, kept);
		}
		// The front that was read is dropped now and then, so the queue holds
		// about the marks of one window.
		if (head > 1_024 && head * 2 > queue.length) {
			queue = queue.slice(head);
			head = 0;
		}
	}

	/**
	 * Takes the oldest unmatched mark of the same page from the other origin
	 * within the window from `list`, and gives what is left and the mark it
	 * took, or null.
	 */
	function takeMark(
		list: readonly PageMark[] | undefined,
		hash: number,
		origin: PageOrigin,
		at: number,
	): { kept: PageMark[]; found: PageMark | null } {
		const kept = (list ?? []).filter(
			(mark) => at - mark.at <= PAGE_MATCH_WINDOW_MS,
		);
		const index = kept.findIndex(
			(mark) => mark.origin !== origin && mark.hash === hash,
		);
		const found = index === -1 ? null : (kept.splice(index, 1)[0] ?? null);
		return { kept, found };
	}

	function forget(key: string) {
		const old = open.get(key);
		if (old !== undefined) marks.delete(old.id);
		open.delete(key);
	}

	function remember(session: SessionRecord, at: number) {
		const key = keyOf(session.siteId, session.visitorId);
		// Another session of the visitor takes the place of the one held. Its
		// marks go with it.
		const held = open.get(key);
		if (held !== undefined && held.id !== session.id) marks.delete(held.id);
		open.delete(key);
		open.set(key, session);
		for (const [oldKey, old] of open) {
			if (at - old.lastActivityAt.getTime() <= SESSION_GAP_MS) break;
			forget(oldKey);
		}
		while (open.size > maxOpen) {
			const oldest = open.keys().next();
			if (oldest.done) break;
			forget(oldest.value);
		}
	}

	/**
	 * The rule against counting a page twice (#89). A page view and a page
	 * view from the other origin are one when they are in the same session,
	 * on the same address with no query, and arrive within
	 * `PAGE_MATCH_WINDOW_MS` of each other. The second to arrive matches the
	 * oldest unmatched one, and both leave the marks. Gives the mark the page
	 * matched, which leaves, or null. A page that matched nothing is kept as
	 * unmatched with `markPage`, once the buffer has taken it (#343).
	 */
	function matchPage(
		sessionId: string,
		hash: number,
		origin: PageOrigin,
		at: number,
	): PageMark | null {
		const { kept, found } = takeMark(marks.get(sessionId), hash, origin, at);
		if (kept.length === 0) marks.delete(sessionId);
		else marks.set(sessionId, kept);
		return found;
	}

	/** Keeps a page view of the session as unmatched (#89). */
	function markPage(
		sessionId: string,
		hash: number,
		origin: PageOrigin,
		at: number,
	) {
		const kept = (marks.get(sessionId) ?? []).filter(
			(mark) => at - mark.at <= PAGE_MATCH_WINDOW_MS,
		);
		kept.push({ hash, origin, at });
		if (kept.length > MAX_PAGE_MARKS) kept.shift();
		marks.set(sessionId, kept);
	}

	const isOpen = (session: SessionRecord, at: number) =>
		at - session.lastActivityAt.getTime() <= SESSION_GAP_MS;

	// The ids of ended sessions by site, each with the time after which the
	// table no longer offers it. Insertion order is about the order of those
	// times. All sites together hold at most as many ids as the cache holds
	// sessions.
	const ended = new Map<string, Map<string, number>>();
	let endedCount = 0;
	// By site, the time until which no session of that site is continued from
	// the table, because an ended id of the site had to be forgotten before it
	// ran out.
	const blindUntil = new Map<string, number>();
	// The time of the first event this resolver handled. A session found in
	// the table with no event since then was open in another process, or in
	// this one before a restart, so memory knows nothing of how it ended.
	let bootedAt: number | undefined = options.startedAt?.getTime();

	function end(session: SessionRef, at: number) {
		const key = keyOf(session.siteId, session.visitorId);
		// Memory may know a later event of the session than the caller does.
		const live = open.get(key);
		const latest = live?.id === session.id ? live : session;
		if (live?.id === session.id) forget(key);
		marks.delete(session.id);
		const until = latest.lastActivityAt.getTime() + SESSION_GAP_MS;
		let ids = ended.get(session.siteId);
		if (ids === undefined) {
			ids = new Map();
			ended.set(session.siteId, ids);
		}
		if (ids.delete(session.id)) endedCount--;
		ids.set(session.id, until);
		endedCount++;
		for (const [id, expires] of ids) {
			if (expires >= at) break;
			ids.delete(id);
			endedCount--;
		}
		while (endedCount > maxOpen) {
			// The site with the most ids forgets its oldest, so a flood on one
			// site splits the sessions of that site only.
			let fullest: [string, Map<string, number>] | undefined;
			for (const entry of ended) {
				if (fullest === undefined || entry[1].size > fullest[1].size)
					fullest = entry;
			}
			if (fullest === undefined) break;
			const [siteId, siteIds] = fullest;
			const oldest = siteIds.entries().next();
			if (oldest.done) break;
			const [id, expires] = oldest.value;
			siteIds.delete(id);
			endedCount--;
			if (siteIds.size === 0) ended.delete(siteId);
			if (expires >= at) {
				blindUntil.set(
					siteId,
					Math.max(blindUntil.get(siteId) ?? Number.NEGATIVE_INFINITY, expires),
				);
			}
		}
		if (ids.size === 0) ended.delete(session.siteId);
	}

	/** Whether a session found in the table may be continued by an event at `at`. */
	const continuable = (found: FoundSession, at: number) =>
		!found.linked &&
		found.lastActivityAt.getTime() >= (bootedAt ?? at) &&
		ended.get(found.siteId)?.has(found.id) !== true &&
		at > (blindUntil.get(found.siteId) ?? Number.NEGATIVE_INFINITY);

	// One event of one visitor at a time, so two events that arrive together
	// do not each start a session.
	const tails = new Map<string, Promise<unknown>>();
	function serialised<T>(key: string, work: () => Promise<T>): Promise<T> {
		const run = (tails.get(key) ?? Promise.resolve()).then(work, work);
		const tail = run.catch(() => {});
		tails.set(key, tail);
		void tail.then(() => {
			if (tails.get(key) === tail) tails.delete(key);
		});
		return run;
	}

	/** Today's and yesterday's salt for `at`, made or read once a day. */
	async function saltsFor(at: Date) {
		const day = dayOf(at);
		const previousDay = dayOf(new Date(at.getTime() - DAY_MS));
		await newDay(day, previousDay);
		return {
			salt: await todaySalt(day),
			previousSalt: await yesterdaySalt(previousDay),
		};
	}

	/** Runs `work` in the lane of today's id and, when there is one, yesterday's. */
	function lanesOf<T>(
		siteId: string,
		todayId: Buffer,
		yesterdayId: Buffer | null,
		work: () => Promise<T>,
	): Promise<T> {
		// Today's is always taken first, so two callers never wait on each other.
		return serialised(keyOf(siteId, todayId), () =>
			yesterdayId === null
				? work()
				: serialised(keyOf(siteId, yesterdayId), work),
		);
	}

	/**
	 * The open session of today's id or yesterday's at `at`, from memory or
	 * from the table, or undefined. Called in the lanes of both ids.
	 */
	async function currentOf(
		siteId: string,
		todayId: Buffer,
		yesterdayId: Buffer | null,
		at: number,
	): Promise<SessionRecord | undefined> {
		for (const id of [todayId, yesterdayId]) {
			if (id === null) continue;
			const cached = open.get(keyOf(siteId, id));
			if (cached !== undefined && isOpen(cached, at)) return cached;
		}
		const found = await store.findOpenSession(
			siteId,
			yesterdayId === null ? [todayId] : [todayId, yesterdayId],
			new Date(at - SESSION_GAP_MS),
		);
		if (found !== null && continuable(found, at)) {
			const { linked: _linked, ...session } = found;
			return session;
		}
		return undefined;
	}

	return {
		...(watch && { addressState: () => watch.state() }),
		async openSession(input) {
			const at = input.at.getTime();
			const { salt, previousSalt } = await saltsFor(input.at);
			// The address and the user agent are used on the next lines and are
			// not kept. Nothing below this block holds them.
			const { client } = input;
			const address =
				"headers" in client
					? clientAddress(
							client.socketAddress,
							client.headers.get("x-forwarded-for"),
							trusted,
						)
					: reportedAddress(client.address, trusted);
			if (address === null) return null;
			const agent =
				"headers" in client
					? (client.headers.get("user-agent") ?? "")
					: client.userAgent;
			const todayId =
				input.persistentId ?? visitorHash(salt, input.siteId, address, agent);
			const yesterdayId =
				previousSalt === null || input.persistentId
					? null
					: visitorHash(previousSalt, input.siteId, address, agent);
			return lanesOf(input.siteId, todayId, yesterdayId, async () => {
				const current = await currentOf(input.siteId, todayId, yesterdayId, at);
				if (current === undefined) return null;
				// Kept as the open session, as the event that would continue it
				// keeps it, without its time or counts changing.
				if (open.get(keyOf(current.siteId, current.visitorId)) !== current) {
					remember(current, at);
				}
				return { ...current };
			});
		},
		openSessions: () => open.size,
		queuedMarks: () => queue.length - head,
		internalMarks: () => {
			let count = 0;
			for (const list of internal.values()) count += list.length;
			return count;
		},
		async pairInternal(input) {
			// First, whatever this call is about, so no mark outlives the window.
			sweep(input.at.getTime());
			if (input.origin === "request") reporting.add(input.siteId);
			if (
				input.type !== "pageview" ||
				input.url === null ||
				!reporting.has(input.siteId)
			) {
				return "first";
			}
			const at = input.at.getTime();
			const { salt, previousSalt } = await saltsFor(input.at);
			// The address and the user agent are used on the next lines and
			// are not kept, as in `identify`.
			const reported = input.client;
			const address =
				reported === undefined
					? clientAddress(
							input.socketAddress,
							input.headers.get("x-forwarded-for"),
							trusted,
						)
					: (reportedAddress(reported.address, trusted) ?? reported.address);
			const agent =
				reported === undefined
					? (input.headers.get("user-agent") ?? "")
					: reported.userAgent;
			const todayId = visitorHash(salt, input.siteId, address, agent);
			const yesterdayId =
				previousSalt === null
					? null
					: visitorHash(previousSalt, input.siteId, address, agent);
			const hash = pageHash(input.url);
			return lanesOf(input.siteId, todayId, yesterdayId, async () => {
				// A stored page of the visitor's open session in memory, which
				// this page view of the site's own traffic duplicates.
				if (input.internal) {
					for (const id of [todayId, yesterdayId]) {
						if (id === null) continue;
						const held = open.get(keyOf(input.siteId, id));
						if (held === undefined || !isOpen(held, at)) continue;
						const { kept, found } = takeMark(
							marks.get(held.id),
							hash,
							input.origin,
							at,
						);
						if (kept.length === 0) marks.delete(held.id);
						else marks.set(held.id, kept);
						if (found !== null) return "stored" as const;
					}
				}
				// A page of the site's own traffic counted under a rule already.
				const key = keyOf(input.siteId, todayId);
				for (const id of [todayId, yesterdayId]) {
					if (id === null) continue;
					const at2 = keyOf(input.siteId, id);
					const { kept, found } = takeMark(
						internal.get(at2),
						hash,
						input.origin,
						at,
					);
					if (kept.length === 0) internal.delete(at2);
					else internal.set(at2, kept);
					if (found !== null) return "second" as const;
				}
				if (!input.internal) return "first" as const;
				const kept = internal.get(key) ?? [];
				kept.push({ hash, origin: input.origin, at });
				if (kept.length > MAX_PAGE_MARKS) kept.shift();
				internal.delete(key);
				internal.set(key, kept);
				queue.push({ key, at });
				// Past the bound, the oldest entry goes with its mark, which is the
				// oldest of its visitor's list when it is still there. One that
				// matched, was pushed out by the limit of 8 or left with its
				// visitor is gone already, and its entry finds nothing to take.
				while (queue.length - head > limits.marks) {
					const oldest = queue[head] as { key: string; at: number };
					head++;
					const list = internal.get(oldest.key);
					if (list === undefined) continue;
					if ((list[0] as PageMark).at <= oldest.at) list.shift();
					if (list.length === 0) internal.delete(oldest.key);
				}
				while (internal.size > limits.visitors) {
					const oldest = internal.keys().next();
					if (oldest.done) break;
					internal.delete(oldest.value);
				}
				return "first" as const;
			});
		},
		pageMarks: () => {
			let count = 0;
			for (const list of marks.values()) count += list.length;
			return count;
		},
		clearSessionCache: () => {
			open.clear();
			marks.clear();
			internal.clear();
			queue = [];
			head = 0;
			ended.clear();
			endedCount = 0;
			blindUntil.clear();
		},
		withVisitor: (siteId, visitorId, work) =>
			serialised(keyOf(siteId, visitorId), work),
		endSession: (session, at) => end(session, at.getTime()),
		endVisitorSession(siteId, visitorId, at) {
			const held = open.get(keyOf(siteId, visitorId));
			if (held !== undefined) end(held, at.getTime());
		},
		isCurrent(session, at) {
			const held = open.get(keyOf(session.siteId, session.visitorId));
			return held?.id === session.id && isOpen(held, at.getTime());
		},
		async identify(input) {
			const at = input.at.getTime();
			bootedAt ??= at;
			const { salt, previousSalt } = await saltsFor(input.at);

			// The address and the user agent are used on the next lines and are
			// not kept. A new session also takes the reduced device labels and
			// the optional country code here. A site's backend
			// passes on a checked address, and its own socket and headers are
			// not read (#89).
			const reported = input.client;
			const address =
				reported === undefined
					? clientAddress(
							input.socketAddress,
							input.headers.get("x-forwarded-for"),
							trusted,
						)
					: (reportedAddress(reported.address, trusted) ?? reported.address);
			const agent =
				reported === undefined
					? (input.headers.get("user-agent") ?? "")
					: reported.userAgent;
			const todayId =
				input.persistentId ?? visitorHash(salt, input.siteId, address, agent);
			const yesterdayId =
				previousSalt === null || input.persistentId
					? null
					: visitorHash(previousSalt, input.siteId, address, agent);
			watch?.observe(address);

			// The lane of today's id, and of yesterday's too, because a session
			// that crossed midnight has yesterday's id and an identity link takes
			// the lane of the session's id (#79).
			return lanesOf(input.siteId, todayId, yesterdayId, async () => {
				let current = await currentOf(input.siteId, todayId, yesterdayId, at);
				// Only stop sites pay for a read. Check before reset or dedup, so a
				// public reset cannot evade a stop, and do not advance the session.
				if (
					current &&
					input.stopBots &&
					(await store.isScoredBot(input.siteId, current.id))
				) {
					return {
						visitorId: current.visitorId,
						session: current,
						duplicate: false,
						replacesRequestAt: null,
						refused: false,
						stopped: true,
					};
				}
				if (current !== undefined && input.reset === true) {
					// Rule 4 of #79. The mark ends the open session, and this event
					// starts the next one.
					end(current, at);
					current = undefined;
				}

				const page = pathOf(input.url);
				const views = input.type === "pageview" ? 1 : 0;
				const origin = input.origin ?? "browser";
				if (origin === "request") reporting.add(input.siteId);
				const hash =
					views === 1 && input.url !== null && reporting.has(input.siteId)
						? pageHash(input.url)
						: null;
				// The same page view from the other origin, already counted in this
				// session (#89). Nothing about the session changes.
				const matched =
					current !== undefined && hash !== null
						? matchPage(current.id, hash, origin, at)
						: null;
				if (current !== undefined && matched !== null) {
					return {
						visitorId: current.visitorId,
						session: { ...current },
						duplicate: true,
						replacesRequestAt:
							matched.origin === "request" ? new Date(matched.at) : null,
						refused: false,
					};
				}
				const session: SessionRecord =
					current === undefined
						? {
								id: randomUUID(),
								siteId: input.siteId,
								visitorId: todayId,
								startedAt: input.at,
								lastActivityAt: input.at,
								entryPage: page,
								exitPage: page,
								pageviews: views,
								events: 1,
								source: input.source?.() ?? null,
								agent: reduceAgent(agent),
								country: options.country?.(address) ?? null,
							}
						: {
								...current,
								lastActivityAt:
									at > current.lastActivityAt.getTime()
										? input.at
										: current.lastActivityAt,
								entryPage: current.entryPage ?? page,
								exitPage: page ?? current.exitPage,
								pageviews: current.pageviews + views,
								events: current.events + 1,
							};
				// The buffer's answer and the change in memory are one step (#343).
				// Nothing is awaited from here to the return.
				const taken =
					input.take?.({ visitorId: session.visitorId, session }) ?? true;
				if (taken) {
					remember(session, at);
					if (hash !== null) markPage(session.id, hash, origin, at);
				}
				return {
					visitorId: session.visitorId,
					session,
					duplicate: false,
					replacesRequestAt: null,
					refused: !taken,
				};
			});
		},
	};
}
