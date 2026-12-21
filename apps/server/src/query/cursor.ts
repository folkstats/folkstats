import { createHash, createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import type { ActorKey } from "../store/event-store.js";

/**
 * The cursor of the actors list (#68), the first cursor of the API.
 *
 * A list is paged by keyset, never by an offset. The cursor holds the key of
 * the last row of a page, the time the first page was taken at (`asOf`), the
 * site, and a fingerprint of the request's range, filters and sort and of
 * the site's time zone. Every page counts only what arrived before `asOf`, so
 * a row cannot move from one page to another while events arrive, and every
 * row comes back once, as long as each write reaches the database within the
 * settle time before `asOf` (#202 tracks the case where one does not).
 *
 * It is opaque text, a payload and a MAC in base64url joined by a dot. The
 * MAC is HMAC-SHA-256 under a key derived with HKDF from the server's
 * encryption key, so a cursor the server did not make, or one changed by a
 * byte, is refused. A cursor is not secret. Its key holds the last row's
 * actor, which the client was just sent. The route refuses a cursor of
 * another site or another request with a 400 that names the field and never
 * the value.
 */

const VERSION = 1;
const INFO = "molted-metrics actors cursor v1";
const KEY_HEX = /^[0-9a-f]{64}$/;
const PART = /^[A-Za-z0-9_-]+$/;
/** The longest cursor read, in characters. A user id is at most 256. */
export const MAX_CURSOR_LENGTH = 2048;

export interface CursorState {
	site: string;
	/** From `fingerprint`, of the parts of the request that a page may not change. */
	fingerprint: string;
	asOf: Date;
	key: ActorKey;
}

/**
 * A key derived with HKDF from the server's encryption key under `info`, the
 * label of one kind of cursor. Each kind has its own label, so a cursor of
 * one kind never opens as another (the journey's is in `journey-cursor.ts`).
 */
export function deriveCursorKey(
	encryptionKeyHex: string,
	info: string,
): Buffer {
	// The message names the variable and never the value.
	if (!KEY_HEX.test(encryptionKeyHex)) {
		throw new Error(
			"METRICS_ENCRYPTION_KEY must be 64 lower case hexadecimal characters.",
		);
	}
	return Buffer.from(
		hkdfSync(
			"sha256",
			Buffer.from(encryptionKeyHex, "hex"),
			Buffer.alloc(0),
			info,
			32,
		),
	);
}

/** The key the cursors of the actors list of this install are signed with. */
export function cursorKey(encryptionKeyHex: string): Buffer {
	return deriveCursorKey(encryptionKeyHex, INFO);
}

/**
 * A short digest of a value written as JSON. The caller builds the value with
 * its keys in a fixed order, so one request gives one fingerprint.
 */
export function fingerprint(value: unknown): string {
	return createHash("sha256")
		.update(JSON.stringify(value))
		.digest("base64url")
		.slice(0, 22);
}

const mac = (key: Buffer, payload: string) =>
	createHmac("sha256", key).update(`cursor\n${payload}`).digest();

/**
 * A list of values as cursor text, the payload in base64url, a dot and the
 * MAC. The caller writes the values in a fixed order and reads them back in
 * the same order from `openCursor`.
 */
export function sealCursor(key: Buffer, values: readonly unknown[]): string {
	const payload = Buffer.from(JSON.stringify(values)).toString("base64url");
	return `${payload}.${mac(key, payload).toString("base64url")}`;
}

/**
 * The values of cursor text that `sealCursor` made with this key, or null
 * for anything else: text too long, not two parts, a MAC that does not match
 * or a payload that is not a JSON list. The caller checks the values.
 */
export function openCursor(key: Buffer, text: string): unknown[] | null {
	if (text.length > MAX_CURSOR_LENGTH) return null;
	const parts = text.split(".");
	if (parts.length !== 2) return null;
	const [payload, signature] = parts as [string, string];
	if (!PART.test(payload) || !PART.test(signature)) return null;
	// The MAC is compared as the text the server wrote. Decoded bytes would
	// let the last character change in the 2 bits base64url leaves unused.
	const given = Buffer.from(signature);
	const wanted = Buffer.from(mac(key, payload).toString("base64url"));
	if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) {
		return null;
	}
	let value: unknown;
	try {
		value = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
	} catch {
		return null;
	}
	return Array.isArray(value) ? value : null;
}

export function encodeCursor(key: Buffer, state: CursorState): string {
	return sealCursor(key, [
		VERSION,
		state.site,
		state.fingerprint,
		state.asOf.getTime(),
		state.key.sessions,
		state.key.lastSeen,
		state.key.type,
		state.key.actor,
	]);
}

/** The state of a cursor this install made, or null for anything else. */
export function decodeCursor(key: Buffer, text: string): CursorState | null {
	const value = openCursor(key, text);
	if (value === null || value.length !== 8) return null;
	const [version, site, print, asOf, sessions, lastSeen, type, actor] = value;
	if (
		version !== VERSION ||
		typeof site !== "string" ||
		typeof print !== "string" ||
		typeof asOf !== "number" ||
		!Number.isFinite(asOf) ||
		typeof sessions !== "number" ||
		!Number.isSafeInteger(sessions) ||
		sessions < 0 ||
		typeof lastSeen !== "string" ||
		!/^-?\d{1,20}$/.test(lastSeen) ||
		(type !== "user" && type !== "visitor") ||
		typeof actor !== "string" ||
		actor.length === 0
	) {
		return null;
	}
	return {
		site,
		fingerprint: print,
		asOf: new Date(asOf),
		key: { sessions, lastSeen, type, actor },
	};
}
