import type { JourneyPosition } from "../store/event-store.js";
import { deriveCursorKey, openCursor, sealCursor } from "./cursor.js";

/**
 * The cursor of a journey (#74). It is signed as the actors cursor (#68) is,
 * with the helpers of `cursor.ts`, under a key of its own: HKDF from the
 * server's encryption key with the label below. So a cursor of the actors
 * list never opens as a journey's, and the other way round.
 *
 * It holds the site, a fingerprint of the actor, the time the first page was
 * taken at (`asOf`) and where the page before ended. The route refuses a
 * cursor of another site or another actor with the same fixed answer as a
 * forged one. A cursor is not secret, and it holds no user id, only its
 * fingerprint, and the ids of a session, an event or a revenue row (#210) the
 * client was just sent. The fingerprint covers the mode of the money, so a
 * cursor of test money never continues a journey of live money.
 */

const VERSION = 1;
const INFO = "molted-metrics journey cursor v1";
const DIGITS = /^-?\d{1,20}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EVENT_ID = /^\d{1,20}$/;

export interface JourneyCursorState {
	site: string;
	/** From `fingerprint` of the actor's type and id. */
	actor: string;
	asOf: Date;
	position: JourneyPosition;
}

/** The key the journey cursors of this install are signed with. */
export function journeyCursorKey(encryptionKeyHex: string): Buffer {
	return deriveCursorKey(encryptionKeyHex, INFO);
}

export function encodeJourneyCursor(
	key: Buffer,
	state: JourneyCursorState,
): string {
	const { position } = state;
	return sealCursor(key, [
		VERSION,
		state.site,
		state.actor,
		state.asOf.getTime(),
		position.at,
		position.kind,
		position.id,
		position.step?.at ?? null,
		position.step?.id ?? null,
	]);
}

/** The state of a journey cursor this install made, or null for anything else. */
export function decodeJourneyCursor(
	key: Buffer,
	text: string,
): JourneyCursorState | null {
	const value = openCursor(key, text);
	if (value === null || value.length !== 9) return null;
	const [version, site, actor, asOf, at, kind, id, stepAt, stepId] = value;
	if (
		version !== VERSION ||
		typeof site !== "string" ||
		typeof actor !== "string" ||
		typeof asOf !== "number" ||
		!Number.isFinite(asOf) ||
		typeof at !== "string" ||
		!DIGITS.test(at) ||
		(kind !== "session" && kind !== "server" && kind !== "revenue") ||
		typeof id !== "string" ||
		!(kind === "server" ? EVENT_ID.test(id) : UUID.test(id))
	) {
		return null;
	}
	let step: JourneyPosition["step"] = null;
	if (stepAt !== null || stepId !== null) {
		// Only a session has steps.
		if (
			kind !== "session" ||
			typeof stepAt !== "string" ||
			!DIGITS.test(stepAt) ||
			typeof stepId !== "string" ||
			!EVENT_ID.test(stepId)
		) {
			return null;
		}
		step = { at: stepAt, id: stepId };
	}
	return {
		site,
		actor,
		asOf: new Date(asOf),
		position: { at, kind, id, step },
	};
}
