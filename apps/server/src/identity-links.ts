import { isUserId } from "@folkstats/core";
import { FLUSH_INTERVAL_MS } from "./event-buffer.js";
import type {
	Credential,
	EventStore,
	LinkProof,
	SessionRecord,
} from "./store/event-store.js";
import type { SessionRef, VisitorResolver } from "./visitors.js";

/**
 * Identity links (#79). The one internal way to tie a session to a user. The
 * two public ways to call it, an identify from the site's backend and one
 * from the browser with a proof, are #83's. Nothing public calls it yet.
 *
 * THE RULES, in the default mode. See "The account is the root" in
 * docs/architecture.md.
 *
 * 1. A link names one session, one user, the time and the proof. A session
 *    has one user at most (the table's key).
 * 2. A link covers the events of its session, those before the identify and
 *    those after, and nothing outside it. A later session of the same visitor
 *    id is anonymous until a new proven identify links it. The actor
 *    expression in `store/pg-identity.ts` reads a link by its session only.
 *    Inside the session it covers every event from anyone with the same
 *    hash, and a session has no maximum length, only the 30 minute gap.
 *    A verified cookie (#99) keeps different browsers separate and lets a
 *    proven browser identity link its earlier unclaimed sessions too.
 * 3. An identify for a user other than the one a session is linked to never
 *    changes that link. It ends the session. The visitor id then has links to
 *    two users, so rule 5 applies at once, and the next event starts a
 *    session with no link. In the default mode the session rule 3 would start
 *    for the new user is always ended by rule 5 before it holds an event,
 *    because it has the same visitor id.
 * 4. A reset mark on an event ends the visitor's open session (in
 *    `visitors.ts`), and the event starts a session with no link.
 * 5. A visitor id with links to two users is marked as shared when the second
 *    user's identify comes, and its open session is ended. After the mark an
 *    identify on that visitor id links nothing and is refused and counted.
 * 6. The actor of an event is its own user (a server event), else the user its
 *    session is linked to, else its visitor. Only the store's identity module
 *    reads the link tables, and a test holds that.
 *
 * ONLY THE OPEN SESSION. An identify for a session that is not its visitor's
 * open session in memory (it was ended, a later session took its place, it
 * has been idle for more than 30 minutes, or memory no longer holds it) is
 * refused with `session_ended`.
 *
 * THE WRITE ORDER. Sessions and events are written by the buffer, and the
 * browser's path is not changed. A link is written at once, in its own
 * transaction. When its session is not stored yet, the buffer writes every
 * event it held, and the link is tried once more, so the table's foreign key
 * holds. While the buffer waits after a failed write it is not pushed, and
 * the identify is refused with `session_not_stored`. A link therefore
 * survives a restart exactly when its session does, and nothing about links
 * waits in memory for the shutdown drain.
 *
 * ONE VISITOR AT A TIME. The work runs in the lane of the session's visitor
 * id, which every event that could continue the session also takes, across
 * midnight too. An event of the same visitor waits for the identify and
 * lands after it.
 *
 * Nothing here logs. The user id is text the site sent. It is never put in a
 * log line, an error or a URL.
 */

/** Why an identify linked nothing. */
export type LinkRefusal =
	| "shared_visitor"
	| "session_ended"
	| "session_not_stored"
	| "invalid_user_id";

export interface LinkInput {
	credential?: Credential;
	/** Set only by a backend identify with an ingest key (#250). */
	kind?: "agent";
	/**
	 * The session the visitor resolver found for the request. The link's site
	 * and visitor id are the session's own.
	 */
	session: SessionRecord;
	/** The site's own id for the account. 1 to 256 characters with no control character. */
	userId: string;
	proof: LinkProof;
	/** When the identify came. */
	at: Date;
	/**
	 * What to do when the session is not stored yet. `force`, the default,
	 * makes the buffer write what it holds and tries once more, as #79 built
	 * it, for the backend path behind an API key. `wait` forces nothing. It
	 * waits for the buffer's next regular flush, at most
	 * `LINK_WAIT_FOR_WRITE_MS`, outside the visitor's lane, and then tries
	 * once more. The browser path takes it, because anyone can send a browser
	 * identify (the review of #83).
	 */
	write?: "force" | "wait";
}

/** The most a browser identify waits for the buffer: one flush interval and a margin. */
export const LINK_WAIT_FOR_WRITE_MS = FLUSH_INTERVAL_MS + 500;

/**
 * What one identify did, and the session the request's events go to. Null
 * when the visitor's open session was ended and its next event starts a new
 * one.
 */
export type LinkResult =
	| { outcome: "linked"; session: SessionRecord; earlier?: string[] }
	| { outcome: "already_linked"; session: SessionRecord; earlier?: string[] }
	| { outcome: "shared"; linked: boolean; session: null }
	| { outcome: "refused"; reason: LinkRefusal; session: SessionRecord };

/** Counts since the server started, for #83 to report. */
export interface LinkCounters {
	linked: number;
	alreadyLinked: number;
	/** Visitor ids marked as shared. */
	shared: number;
	/** Identifies refused because the visitor id was marked as shared. */
	refusedShared: number;
	/** Identifies for a session that was no longer the visitor's open one. */
	refusedEnded: number;
	refusedNotStored: number;
	refusedInvalid: number;
}

export interface IdentityLinker {
	/**
	 * Applies one proven identify. Rejects when the buffer cannot write the
	 * events it holds or the database fails, and then no link is written.
	 */
	linkSession(input: LinkInput): Promise<LinkResult>;
	/**
	 * Links a stored session that a revenue event named with the checkout's
	 * ids to the event's user (#18). Unlike `linkSession`, the session need
	 * not be its visitor's open one, because money is often reported after
	 * the checkout's session ended. It runs in the visitor's lane, and the
	 * same store function decides, with the same counters. When the link
	 * marks the visitor id as shared, the visitor's open session in memory is
	 * ended whatever its id, the named one or a later one, so no event that
	 * follows lands in a session of either user (rule 5). A session that is
	 * not open is only written in the table. The caller decides which
	 * sessions may be linked at all (live money, inside the lookback window).
	 */
	linkStoredSession(input: StoredLinkInput): Promise<StoredLinkOutcome>;
	counters(): LinkCounters;
}

export interface StoredLinkInput {
	session: SessionRef;
	userId: string;
	proof: LinkProof;
	at: Date;
}

export type StoredLinkOutcome =
	| "linked"
	| "already_linked"
	| "shared"
	| Exclude<LinkRefusal, "session_ended">;

export interface IdentityLinkerOptions {
	store: Pick<EventStore, "linkSession">;
	visitors: Pick<
		VisitorResolver,
		"withVisitor" | "endSession" | "endVisitorSession" | "isCurrent"
	>;
	/**
	 * The write buffer. It is asked to write only when the session is not
	 * stored yet, and only for `write: "force"`. Without `waitForWrite` an
	 * identify with `write: "wait"` does not wait.
	 */
	buffer: {
		settle(): Promise<void>;
		backingOff(): boolean;
		waitForWrite?(limitMs: number): Promise<boolean>;
	};
	/**
	 * Called after a link was written, outside the visitor's lane, so money
	 * that arrived before this link is resolved again (#24). It must not
	 * throw, and the identify waits for it. Called only for a new link,
	 * never for one that was already there or for a shared mark.
	 */
	onLinked?: (link: {
		siteId: string;
		userId: string;
		sessionId: string;
		at: Date;
	}) => Promise<void>;
}

export function createIdentityLinker(
	options: IdentityLinkerOptions,
): IdentityLinker {
	const { store, visitors, buffer } = options;
	const linked = async (
		session: { siteId: string; id: string },
		userId: string,
		at: Date,
	) => {
		await options.onLinked?.({
			siteId: session.siteId,
			userId,
			sessionId: session.id,
			at,
		});
	};
	const counts: LinkCounters = {
		linked: 0,
		alreadyLinked: 0,
		shared: 0,
		refusedShared: 0,
		refusedEnded: 0,
		refusedNotStored: 0,
		refusedInvalid: 0,
	};
	return {
		counters: () => ({ ...counts }),
		async linkStoredSession(input) {
			const { session } = input;
			if (!isUserId(input.userId)) {
				counts.refusedInvalid++;
				return "invalid_user_id";
			}
			const outcome = await visitors.withVisitor(
				session.siteId,
				session.visitorId,
				async (): Promise<StoredLinkOutcome> => {
					const link = () =>
						store.linkSession({
							siteId: session.siteId,
							sessionId: session.id,
							visitorId: session.visitorId,
							userId: input.userId,
							proof: input.proof,
							at: input.at,
						});
					let done = await link();
					if (
						done.outcome === "refused" &&
						done.reason === "session_not_stored" &&
						!buffer.backingOff()
					) {
						await buffer.settle();
						done = await link();
					}
					switch (done.outcome) {
						case "linked":
							counts.linked++;
							return "linked";
						case "already_linked":
							counts.alreadyLinked++;
							return "already_linked";
						case "shared":
							// Rule 5. The visitor's open session takes no more events,
							// whichever session the payment named.
							counts.shared++;
							visitors.endVisitorSession(
								session.siteId,
								session.visitorId,
								input.at,
							);
							return "shared";
						case "refused":
							if (done.reason === "shared_visitor") counts.refusedShared++;
							else counts.refusedNotStored++;
							return done.reason;
					}
				},
			);
			if (outcome === "linked") await linked(session, input.userId, input.at);
			return outcome;
		},
		async linkSession(input) {
			const { session } = input;
			if (!isUserId(input.userId)) {
				counts.refusedInvalid++;
				return {
					outcome: "refused",
					reason: "invalid_user_id",
					session,
				};
			}
			let result: LinkResult;
			if (input.write !== "wait") result = await attempt(input, "force");
			else {
				const first = await attempt(input, "defer");
				if (first !== null) result = first;
				else {
					// Not stored yet. The buffer's next regular flush writes it, and
					// the lane is not held meanwhile, so the visitor's events go on.
					await buffer.waitForWrite?.(LINK_WAIT_FOR_WRITE_MS);
					result = await attempt(input, "once");
				}
			}
			if (result.outcome === "linked") {
				await linked(session, input.userId, input.at);
			}
			if (result.outcome === "linked" || result.outcome === "already_linked") {
				for (const id of result.earlier ?? [])
					await linked({ siteId: session.siteId, id }, input.userId, input.at);
			}
			return result;
		},
	};

	/**
	 * One try in the visitor's lane. When the session is not stored yet,
	 * `force` makes the buffer write and tries again, `once` gives up, and
	 * `defer` answers null and counts nothing, so the caller can wait.
	 */
	function attempt(
		input: LinkInput,
		mode: "force" | "once",
	): Promise<LinkResult>;
	function attempt(input: LinkInput, mode: "defer"): Promise<LinkResult | null>;
	function attempt(
		input: LinkInput,
		mode: "force" | "once" | "defer",
	): Promise<LinkResult | null> {
		const { session } = input;
		return visitors.withVisitor(
			session.siteId,
			session.visitorId,
			async (): Promise<LinkResult | null> => {
				// A session that was ended, or that a later one took the place of,
				// is never linked. Its next events go elsewhere.
				if (!visitors.isCurrent(session, input.at)) {
					counts.refusedEnded++;
					return { outcome: "refused", reason: "session_ended", session };
				}
				const link = () =>
					store.linkSession({
						...(input.kind === "agent" ? { kind: input.kind } : {}),
						...(input.credential && { credential: input.credential }),
						siteId: session.siteId,
						sessionId: session.id,
						visitorId: session.visitorId,
						userId: input.userId,
						proof: input.proof,
						at: input.at,
					});
				let done = await link();
				// The session is in the buffer still. Its events are written first,
				// so the link names a stored session, unless the buffer is waiting
				// after a failure, when nothing is forced.
				if (
					done.outcome === "refused" &&
					done.reason === "session_not_stored"
				) {
					if (mode === "defer") return null;
					if (mode === "force" && !buffer.backingOff()) {
						await buffer.settle();
						done = await link();
					}
				}
				switch (done.outcome) {
					case "linked":
						counts.linked++;
						return { ...done, session };
					case "already_linked":
						counts.alreadyLinked++;
						return { ...done, session };
					case "shared":
						// Rules 3 and 5. No event that follows lands in this session.
						counts.shared++;
						visitors.endSession(session, input.at);
						return { outcome: "shared", linked: done.linked, session: null };
					case "refused":
						if (done.reason === "shared_visitor") counts.refusedShared++;
						else counts.refusedNotStored++;
						return { outcome: "refused", reason: done.reason, session };
				}
			},
		);
	}
}
