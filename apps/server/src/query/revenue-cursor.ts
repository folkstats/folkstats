import type { RevenueRowKey } from "../store/event-store.js";
import { deriveCursorKey, openCursor, sealCursor } from "./cursor.js";

/**
 * The cursor of the list of a site's revenue rows (#310). It is signed as the
 * actors cursor (#68) and the journey's (#74) are, with the helpers of
 * `cursor.ts`, under a key of its own: HKDF from the server's encryption key
 * with the label below. So a cursor of another list never opens as this one.
 *
 * It holds the site, a fingerprint of the time zone, the range, the mode, the
 * touch and the filters, the time the first page was taken at (`asOf`) and
 * the place of the last row, its `occurred_at` in whole microseconds and its
 * id. The route refuses a cursor of another site or another question, so a
 * cursor cannot read another site's money or skip the mode or a filter. A
 * cursor is not secret. Its place is the time and id of a row the client was
 * just sent.
 */

const VERSION = 1;
const INFO = "molted-metrics revenue rows cursor v1";
const MICROS = /^-?\d{1,20}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface RevenueRowsCursorState {
	site: string;
	/** From `fingerprint` of the parts of the request a page may not change. */
	fingerprint: string;
	asOf: Date;
	key: RevenueRowKey;
}

/** The key the cursors of the revenue rows of this install are signed with. */
export function revenueRowsCursorKey(encryptionKeyHex: string): Buffer {
	return deriveCursorKey(encryptionKeyHex, INFO);
}

export function encodeRevenueRowsCursor(
	key: Buffer,
	state: RevenueRowsCursorState,
): string {
	return sealCursor(key, [
		VERSION,
		state.site,
		state.fingerprint,
		state.asOf.getTime(),
		state.key.at,
		state.key.id,
	]);
}

/** The state of a cursor of the revenue rows this install made, or null for anything else. */
export function decodeRevenueRowsCursor(
	key: Buffer,
	text: string,
): RevenueRowsCursorState | null {
	const value = openCursor(key, text);
	if (value === null || value.length !== 6) return null;
	const [version, site, print, asOf, at, id] = value;
	if (
		version !== VERSION ||
		typeof site !== "string" ||
		typeof print !== "string" ||
		typeof asOf !== "number" ||
		!Number.isFinite(asOf) ||
		typeof at !== "string" ||
		!MICROS.test(at) ||
		typeof id !== "string" ||
		!UUID.test(id)
	) {
		return null;
	}
	return { site, fingerprint: print, asOf: new Date(asOf), key: { at, id } };
}
