import { z } from "zod";
import { customEventSchema, userIdSchema } from "./event.js";
import { isTrafficMarker, TRAFFIC_RULE_MARKER_RULE } from "./site.js";

/**
 * A server event (#73): what a site's own backend reports to
 * `POST /v1/events` with an API key that holds the `ingest` scope. One
 * definition, read by the server, the OpenAPI document, the CLI and the Node
 * SDK.
 *
 * It is the custom event of `POST /api/event` (#15), with its site, name,
 * address and properties under the same caps, and four more fields. The
 * referrer, the click id flag and the test flag of the browser's event mean
 * nothing without a browser, so they are not fields here, and like any other
 * unknown key they are dropped. A page view from a server is #89.
 *
 * Everything in it is written by the site's backend, which may pass on text a
 * stranger wrote, such as a user id. It is untrusted text like the rest.
 */

/** The most events one request may carry. */
export const MAX_SERVER_EVENTS = 100;
export { MAX_USER_ID_LENGTH } from "./event.js";
export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
/**
 * The most bytes of one server event, the same as the payload cap of
 * `/api/event`. It is measured as the UTF-8 bytes of the event's JSON as the
 * server read it (`JSON.stringify` of the parsed event, unknown keys gone), so
 * a value JSON writes as an escape counts as the escape. Without it, an event
 * with every field at its cap could be about 90 kB, and 100 of them would not
 * fit in the body.
 */
export const MAX_SERVER_EVENT_BYTES = 8192;
/**
 * The most bytes of a request body the route reads. It holds 100 events at
 * the cap of one event, 819,200 bytes and the brackets and commas, with room
 * to spare under one MiB. A body over it is refused with 400 and nothing is
 * stored.
 */
export const MAX_SERVER_EVENTS_BODY_BYTES = 1024 * 1024;

const utf8 = new TextEncoder();

/** The bytes of a value's JSON in UTF-8, as the caps above count them. */
export function jsonBytes(value: unknown): number {
	return utf8.encode(JSON.stringify(value)).length;
}
/**
 * How far in the past a client's `time` may be and still be kept: 24 hours.
 * Long enough for an event that waited in a queue through a short outage, or
 * a retry later the same day. An older time, or one ahead of the server's
 * clock, is replaced by the time the server received the event.
 */
export const SERVER_EVENT_TIME_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Letters, digits and `-_.:`, so a UUID, a ULID or `order:123:paid` all fit. */
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

const userId = userIdSchema;

/**
 * True for a user id the server stores: 1 to 256 characters, no control
 * character, no NUL and no unpaired surrogate. The same rule for the user of a
 * server event (#73) and of an identity link (#79).
 */
export function isUserId(value: unknown): value is string {
	return userId.safeParse(value).success;
}

const idempotencyKey = z
	.string()
	.regex(IDEMPOTENCY_KEY_PATTERN)
	.describe(
		"Made by the sender, new for each event and the same on every retry of it, such as a UUID. 1 to 128 letters, digits and `-_.:`. A second event with a key the site already holds writes nothing and is counted as a duplicate. A key is kept for 48 hours, and a retry after that may write the event again.",
	);

const time = z.iso
	.datetime({ offset: true })
	.describe(
		"When the event happened, as an ISO 8601 time with `Z` or an offset. Optional. A time from 24 hours before the server's clock up to the server's clock, both included, is kept. Any other time, older or ahead of the clock, is replaced by the time the server received the event, as is a missing one.",
	);

export const serverEventSchema = customEventSchema
	.pick({ site: true, name: true, url: true, properties: true })
	.extend({
		type: z
			.literal("event")
			.describe("Always `event`. A page view from a server is not taken here."),
		user_id: userId,
		marker: z
			.string()
			.refine(isTrafficMarker, TRAFFIC_RULE_MARKER_RULE)
			.optional()
			.describe(
				"Only with an ingest key. Matches server_marker in the site rules. Not stored. Never forward a browser value.",
			),
		kind: z
			.literal("agent")
			.optional()
			.describe(
				"Only with an ingest key. Marks this event of the account as agent. Omit for person. The mark does not change any other event or session.",
			),
		idempotency_key: idempotencyKey,
		time: time.optional(),
	})
	.refine((value) => jsonBytes(value) <= MAX_SERVER_EVENT_BYTES)
	.meta({
		id: "ServerEvent",
		description:
			"A custom event from a site's own backend. Its JSON, as the server reads it, is at most 8192 bytes in UTF-8, counting each escape as written.",
	});

export type ServerEvent = z.infer<typeof serverEventSchema>;

export const serverEventsBodySchema = z
	.object({
		events: z
			.array(serverEventSchema)
			.min(1)
			.max(MAX_SERVER_EVENTS)
			.describe(
				"1 to 100 events. One event that does not match the schema refuses the whole request, and nothing is stored.",
			),
	})
	.meta({ id: "ServerEvents" });

export type ServerEventsBody = z.infer<typeof serverEventsBodySchema>;

/**
 * Every field of a server event that `EVENT_FIELD_STORAGE` does not already
 * cover, and what becomes of its text. A test holds this list against the
 * schema. `user_id` is there since the identify of #83 has one too.
 */
export const SERVER_EVENT_FIELD_STORAGE = {
	kind: { status: "exempt", why: "Only the literal agent is accepted." },
	idempotency_key: {
		status: "exempt",
		why: "Only ASCII letters, digits and four marks can pass the pattern, so neither character can reach the database.",
	},
	time: {
		status: "exempt",
		why: "Read as a time and stored as a timestamp, never as text. The pattern of an ISO time holds no NUL or surrogate.",
	},
} as const satisfies Record<
	string,
	{ status: "checked" | "exempt"; why: string }
>;

/**
 * The time a server event is stored at. A client time from `now` minus the
 * window up to `now`, both included, is kept. Any other time, and a missing
 * one, gives `now`.
 */
export function serverEventTime(
	clientTime: string | undefined,
	now: Date,
): Date {
	if (clientTime === undefined) return now;
	const at = Date.parse(clientTime);
	if (!Number.isFinite(at)) return now;
	const age = now.getTime() - at;
	if (age < 0 || age > SERVER_EVENT_TIME_WINDOW_MS) return now;
	return new Date(at);
}
