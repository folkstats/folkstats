import { z } from "@hono/zod-openapi";
import type { StripeEvent } from "./handlers.js";
import { isSupportedApiVersion } from "./version.js";

/**
 * The envelope of a verified Stripe event (#29), read only after the
 * signature matched. See "The event envelope" and "Snapshot and thin events"
 * in `docs/stripe-notes.md`.
 *
 * - The bytes must be UTF-8 and JSON. A byte that is not UTF-8 is refused,
 *   never replaced.
 * - `object` must be `"event"`, a snapshot event. A thin event, or any
 *   other `object`, is unsupported.
 * - `api_version` must be a version of the pinned major release.
 * - `id`, `type`, `livemode`, `created` and `data.object` must have their
 *   types. Every other field is left unread.
 */

const envelopeSchema = z.object({
	id: z.string().min(1).max(255),
	type: z.string().min(1).max(255),
	livemode: z.boolean(),
	created: z.number().int().min(0),
	api_version: z.string().nullable(),
	data: z.object({ object: z.record(z.string(), z.unknown()) }),
});

export type EventReading =
	| { kind: "event"; event: StripeEvent }
	| { kind: "not_event" }
	| { kind: "unsupported" };

export function readStripeEvent(body: Uint8Array): EventReading {
	let value: unknown;
	try {
		value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
	} catch {
		return { kind: "not_event" };
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return { kind: "not_event" };
	}
	const kind = (value as { object?: unknown }).object;
	if (typeof kind !== "string") return { kind: "not_event" };
	if (kind !== "event") return { kind: "unsupported" };
	const parsed = envelopeSchema.safeParse(value);
	if (!parsed.success) return { kind: "not_event" };
	const envelope = parsed.data;
	if (!isSupportedApiVersion(envelope.api_version)) {
		return { kind: "unsupported" };
	}
	return {
		kind: "event",
		event: {
			id: envelope.id,
			type: envelope.type,
			livemode: envelope.livemode,
			created: envelope.created,
			apiVersion: envelope.api_version as string,
			object: envelope.data.object,
		},
	};
}
