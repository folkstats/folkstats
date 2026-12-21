import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * The owner's session token and CSRF token (#47). Each is 32 bytes from the
 * system's random source, written in base64url. The session token lives in
 * the browser's cookie and nowhere else. The database holds its SHA-256.
 */

export const SESSION_COOKIE = "mm_session";
export const SESSION_DAYS = 30;
const SESSION_SECONDS = SESSION_DAYS * 24 * 60 * 60;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export function newToken(): string {
	return randomBytes(32).toString("base64url");
}

export function hashToken(token: string): Buffer {
	return createHash("sha256").update(token).digest();
}

/**
 * True when two secrets are the same. Both are hashed first, so the
 * comparison takes the same time whatever the lengths, and an empty secret
 * is never a match.
 */
export function sameSecret(given: string, expected: string): boolean {
	if (given === "" || expected === "") return false;
	return timingSafeEqual(hashToken(given), hashToken(expected));
}

/**
 * The cookie is always `Secure`. Chromium keeps a `Secure` cookie set over
 * plain http on `localhost` and `127.0.0.1` (seen on 2026-12-08 with the
 * Chromium Playwright drives), so a local install works, and a public host
 * name needs TLS in front of the server.
 */
const ATTRIBUTES = "Path=/; Max-Age=%; HttpOnly; Secure; SameSite=Lax";

export function sessionCookie(token: string): string {
	return `${SESSION_COOKIE}=${token}; ${ATTRIBUTES.replace("%", String(SESSION_SECONDS))}`;
}

export function clearedSessionCookie(): string {
	return `${SESSION_COOKIE}=; ${ATTRIBUTES.replace("%", "0")}`;
}

/** The session token in a Cookie header, or null. A value of another shape is no token. */
export function readSessionToken(header: string | undefined): string | null {
	if (header === undefined) return null;
	for (const part of header.split(";")) {
		const at = part.indexOf("=");
		if (at === -1) continue;
		if (part.slice(0, at).trim() !== SESSION_COOKIE) continue;
		const value = part.slice(at + 1).trim();
		return TOKEN.test(value) ? value : null;
	}
	return null;
}
