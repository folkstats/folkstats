/**
 * How fresh a site's data is (#38). One pure function turns the time of the
 * latest event of each kind of source, the site's threshold and the time now
 * into a state for each kind and one for the site. It reads no clock of its
 * own. The caller passes `now`, so a test drives the stale state without
 * waiting and the answer says which time it was worked out at. The
 * store excludes retained declared crawler events from those times.
 *
 * Three states, fixed words.
 *   fresh  the latest event is no older than the threshold
 *   stale  the latest event is older than the threshold
 *   never  no event of this kind has ever been received
 * `never` is not `stale`. A site that has not sent its first event is being
 * set up, and a site that stopped sending is broken, and a client must be
 * able to tell the two apart.
 */

export const FRESHNESS_STATES = ["fresh", "stale", "never"] as const;
export type FreshnessState = (typeof FRESHNESS_STATES)[number];

/**
 * The kinds of source that exist. `browser` is the tracker and
 * `POST /api/event`. `server` is a site's own backend through
 * `POST /v1/events` (#73). `request` is the page requests a site's own server
 * reports through `POST /v1/page-requests` (#89). These kinds are always
 * present. Stripe (#212) appears only with a live endpoint. Its time is
 * null until the first verified and handled live delivery.
 */
export const SOURCE_KINDS = ["browser", "server", "request", "stripe"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];
type Kinds<T> = Record<Exclude<SourceKind, "stripe">, T> & { stripe?: T };

/** The threshold's default and bounds live in `packages/core` since #82. */
export {
	DEFAULT_STALE_AFTER_MINUTES,
	MAX_STALE_AFTER_MINUTES,
	MIN_STALE_AFTER_MINUTES,
} from "@folkstats/core";

export interface KindFreshness {
	state: FreshnessState;
	lastEventAt: Date | null;
}

export interface Freshness {
	/** The state of the site as a whole. */
	state: FreshnessState;
	/** The time the states were worked out at. The caller's clock. */
	asOf: Date;
	staleAfterMinutes: number;
	/** The latest event of any kind, or null. A test event is never counted. */
	lastEventAt: Date | null;
	/** The latest synthetic test event, or null. Never fresh data. */
	lastTestEventAt: Date | null;
	kinds: Kinds<KindFreshness>;
}

export interface FreshnessInput {
	now: Date;
	staleAfterMinutes: number;
	/** The latest event received of each kind, or null for none. */
	kinds: Kinds<Date | null>;
	lastTestEventAt: Date | null;
}

export function stateOf(
	lastEventAt: Date | null,
	now: Date,
	staleAfterMinutes: number,
): FreshnessState {
	if (lastEventAt === null) return "never";
	// An event time ahead of the clock gives a negative age, which is fresh.
	const ageMs = now.getTime() - lastEventAt.getTime();
	return ageMs > staleAfterMinutes * 60_000 ? "stale" : "fresh";
}

/** The summary sort and the state must use the same latest time. */
export function latestTime(kinds: Kinds<Date | null>): Date | null {
	let latest: Date | null = null;
	for (const kind of SOURCE_KINDS) {
		const at = kinds[kind];
		if (at != null && (latest === null || at > latest)) latest = at;
	}
	return latest;
}

export function computeFreshness(input: FreshnessInput): Freshness {
	const kinds = {} as Kinds<KindFreshness>;
	for (const kind of SOURCE_KINDS) {
		const lastEventAt = input.kinds[kind];
		if (lastEventAt === undefined) continue;
		kinds[kind] = {
			state: stateOf(lastEventAt, input.now, input.staleAfterMinutes),
			lastEventAt,
		};
	}
	const latest = latestTime(input.kinds);
	const state = stateOf(latest, input.now, input.staleAfterMinutes);
	return {
		state,
		asOf: input.now,
		staleAfterMinutes: input.staleAfterMinutes,
		lastEventAt: latest,
		lastTestEventAt: input.lastTestEventAt,
		kinds,
	};
}
