import { serverApi } from "@/lib/api/owner";
import type { ApiClient } from "@/lib/api/server";
import { formatInZone } from "@/lib/format";
import { FAILURE_WORDS, type Failure } from "@/lib/overview";
import type { Mode } from "@/lib/revenue-view";
import { TIMELINE_PAGE_SIZE, type TimelineActor } from "@/lib/timeline-view";

/**
 * What the timeline page (#80) reads, one request to the journey route (#74)
 * through the generated client and nothing else. Its answer carries the
 * freshness of the site, so the page needs no second question. An answer
 * that cannot be had is a named failure and never an exception.
 *
 * A cursor is bound to the actor it was made for and to the time of its
 * first page. One that the server refuses is the failure `cursor`, and the
 * page offers the start of the journey. The dashboard never reads why.
 */

export type TimelineFailure = Failure | "cursor";

function ask(
	api: ApiClient,
	siteId: string,
	actor: TimelineActor,
	after: string | null,
	mode: Mode,
) {
	return api.POST("/v1/sites/{id}/query/journey", {
		params: { path: { id: siteId } },
		body: journeyBody(actor, after, mode),
	});
}

/** The answer as the generated client reads it. */
export type JourneyAnswer = NonNullable<
	Awaited<ReturnType<typeof ask>>["data"]
>;
export type JourneyItem = JourneyAnswer["items"][number];
export type JourneySession = Extract<JourneyItem, { kind: "session" }>;
export type JourneyServerEvent = Extract<JourneyItem, { kind: "server_event" }>;
export type JourneyRevenue = Extract<JourneyItem, { kind: "revenue" }>;
export type JourneyStep = JourneySession["steps"][number];
export type JourneyProperty = JourneyStep["properties"][number];
export type JourneyLink = NonNullable<JourneySession["link"]>;
export type JourneyTrait = JourneyAnswer["traits"][number];

export type LoadedJourney =
	| { ok: true; data: JourneyAnswer }
	| { ok: false; failure: TimelineFailure };

export const TIMELINE_FAILURE_WORDS: Record<TimelineFailure, string> = {
	...FAILURE_WORDS,
	cursor:
		"This page of the timeline could not be read. It may belong to an older view of it.",
};

/**
 * The body of the request. The cursor goes back exactly as it came. The money
 * is live unless the address says test (#210), as on the Revenue page.
 */
export function journeyBody(
	actor: TimelineActor,
	after: string | null,
	mode: Mode = "live",
) {
	return {
		type: actor.type,
		actor: actor.actor,
		limit: TIMELINE_PAGE_SIZE,
		mode,
		...(after === null ? {} : { cursor: after }),
	};
}

export async function loadJourney(
	siteId: string,
	actor: TimelineActor,
	after: string | null,
	mode: Mode = "live",
): Promise<LoadedJourney> {
	try {
		const api = await serverApi();
		if (api === null) return { ok: false, failure: "failed" };
		const { data, response } = await ask(api, siteId, actor, after, mode);
		if (data !== undefined) return { ok: true, data };
		if (response.status === 400 && after !== null)
			return { ok: false, failure: "cursor" };
		if (response.status === 503) return { ok: false, failure: "busy" };
		if (response.status === 504) return { ok: false, failure: "timeout" };
		return { ok: false, failure: "failed" };
	} catch {
		return { ok: false, failure: "failed" };
	}
}

/** How a link was proven, in words. Each is one of the API's two proofs. */
export const PROOF_WORDS: Record<JourneyLink["proof"], string> = {
	backend: "Proven by the site's backend.",
	browser_proof:
		"Proven in the browser with a token the site's backend signed.",
};

/** A movement of money in words (#210). Each is one of the API's five types. */
export const REVENUE_WORDS: Record<JourneyRevenue["type"], string> = {
	payment: "Payment",
	renewal: "Renewal",
	refund: "Refund",
	refund_reversed: "Refund reversed",
	dispute: "Dispute",
	dispute_reversed: "Dispute reversed",
};

/**
 * The amount of a movement of money with its direction. The API answers it
 * never negative, and a refund and a dispute take money back, so they read
 * as a negative amount. A reversal gives a dispute's money back.
 */
export function signedMinor(item: JourneyRevenue): number {
	return item.type === "refund" || item.type === "dispute"
		? -item.amount_minor
		: item.amount_minor;
}

/** The local day of a time in the site's zone, `YYYY-MM-DD`, or null. */
export function dayIn(iso: string, timeZone: string): string | null {
	return formatInZone(iso, timeZone)?.slice(0, 10) ?? null;
}

/** The time an item is placed by, its start for a session. */
export function placedAt(item: JourneyItem): string {
	return item.kind === "session" ? item.started_at : item.at;
}

/**
 * The one day in the site's zone that everything this page shows of a
 * visitor id falls on, or null. It is a day only when the whole journey is on
 * this page (the first page and no next one), the actor is a visitor id, and
 * every session, from its start to its end, and every server event falls on
 * one day in the site's zone. A visitor's journey leaves out the sessions a
 * link names, which are on the user's timeline, so the day says nothing of
 * those, and nothing of how long the id lasted. The id is made new at
 * midnight UTC in the default mode, which is not the site's midnight, and the
 * note says that in its own words. A user's journey never gets a day.
 */
export function oneDay(
	answer: JourneyAnswer,
	after: string | null,
	timeZone: string,
): string | null {
	if (answer.type !== "visitor" || after !== null) return null;
	if (answer.next_cursor !== null || answer.items.length === 0) return null;
	const days = new Set<string | null>();
	for (const item of answer.items) {
		days.add(dayIn(placedAt(item), timeZone));
		if (item.kind === "session") days.add(dayIn(item.ended_at, timeZone));
	}
	if (days.size !== 1) return null;
	const [day] = days;
	return day ?? null;
}
