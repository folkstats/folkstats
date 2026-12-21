import { hrefWith, shellParams } from "@/lib/query-state";
import { type Mode, parseMode } from "@/lib/revenue-view";
import { siteHref } from "@/lib/site-href";
import { parseAfter } from "@/lib/visitors-view";

/**
 * What the timeline page (#80) keeps in its address. The actor is a `type`
 * and an `actor`, both values of the query and never part of the path,
 * because a user id is text a stranger can write and may hold a slash. The
 * page of the journey is the API's opaque cursor in `after`, carried as text
 * and handed back as it came, as on the Visitors page (#78). The range and the
 * filters of the shell may ride along, so the site's navigation goes back to
 * the Visitors page with them, but the journey has no range and reads neither.
 * `mode=test` asks for the actor's test money (#210), as on the Revenue page,
 * and no mode is live money.
 */

export type ActorType = "user" | "visitor";

export interface TimelineActor {
	type: ActorType;
	/** A user id, text a stranger may have written, or a visitor id in hex. */
	actor: string;
}

/** The things on one page of the timeline, the journey route's default. */
export const TIMELINE_PAGE_SIZE = 50;

/** The longest user id the server stores, in UTF-16 code units. */
export const MAX_USER_ID_LENGTH = 256;

const VISITOR_ID = /^[0-9a-f]{32}$/;
const CONTROL = /\p{Cc}/u;
const LONE_SURROGATE =
	/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * True for a user id the journey route takes: 1 to 256 characters with no
 * control character, and no unpaired surrogate, which an address cannot carry.
 */
export function isUserId(value: string): boolean {
	return (
		value.length >= 1 &&
		value.length <= MAX_USER_ID_LENGTH &&
		!CONTROL.test(value) &&
		!LONE_SURROGATE.test(value)
	);
}

/** The actor in the address, or null when it names no user and no visitor. */
export function parseActor(params: URLSearchParams): TimelineActor | null {
	const type = params.get("type");
	const actor = params.get("actor");
	if (actor === null) return null;
	if (type === "visitor")
		return VISITOR_ID.test(actor) ? { type, actor } : null;
	if (type === "user") return isUserId(actor) ? { type, actor } : null;
	return null;
}

export interface TimelineView {
	actor: TimelineActor | null;
	after: string | null;
	mode: Mode;
}

export function parseTimelineView(params: URLSearchParams): TimelineView {
	return {
		actor: parseActor(params),
		after: parseAfter(params),
		mode: parseMode(params.get("mode")),
	};
}

/**
 * The address of one actor's timeline, with the range and the filters of the
 * page it is opened from. The actor goes into the query as a value, encoded by
 * `URLSearchParams`, and the path is `siteHref`'s, so no text of a visitor can
 * become the path, a scheme or a host.
 */
export function timelineHref(
	slug: string,
	actor: TimelineActor,
	from: URLSearchParams,
): string {
	const query = new URLSearchParams();
	query.set("type", actor.type);
	query.set("actor", actor.actor);
	for (const [name, value] of shellParams(from)) query.append(name, value);
	// Test money opened from the Revenue page stays test money (#210).
	if (parseMode(from.get("mode")) === "test") query.set("mode", "test");
	return hrefWith(siteHref(slug, "timeline"), query);
}
