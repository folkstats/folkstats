import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	clearedSessionCookie,
	hashToken,
	newToken,
	readSessionToken,
	SESSION_COOKIE,
	SESSION_DAYS,
	sameSecret,
	sessionCookie,
} from "./tokens.js";

describe("session and CSRF tokens", () => {
	it("are 32 random bytes in base64url, new each time", () => {
		const a = newToken();
		const b = newToken();
		expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(b).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(a).not.toBe(b);
	});

	it("are stored as the SHA-256 of the token and never as the token", () => {
		const token = newToken();
		const hash = hashToken(token);
		expect(hash).toEqual(createHash("sha256").update(token).digest());
		expect(hash.length).toBe(32);
		expect(hash.toString("utf8")).not.toContain(token);
	});

	it("compares secrets in constant time, by their digests, so the length does not matter", () => {
		const secret = randomBytes(24).toString("base64url");
		expect(sameSecret(secret, secret)).toBe(true);
		expect(sameSecret(secret, `${secret}x`)).toBe(false);
		expect(sameSecret(secret, secret.slice(1))).toBe(false);
		expect(sameSecret(secret, "")).toBe(false);
		expect(sameSecret("", "")).toBe(false);
	});
});

describe("the session cookie", () => {
	it("is HttpOnly, Secure and SameSite=Lax on the whole path, for 30 days", () => {
		const token = newToken();
		expect(SESSION_COOKIE).toBe("mm_session");
		expect(SESSION_DAYS).toBe(30);
		expect(sessionCookie(token)).toBe(
			`mm_session=${token}; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax`,
		);
		expect(clearedSessionCookie()).toBe(
			"mm_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax",
		);
	});

	it("is read from the Cookie header, and only a token of the right shape counts", () => {
		const token = newToken();
		expect(readSessionToken(undefined)).toBeNull();
		expect(readSessionToken("")).toBeNull();
		expect(readSessionToken(`mm_session=${token}`)).toBe(token);
		expect(readSessionToken(`a=b; mm_session=${token}; c=d`)).toBe(token);
		expect(readSessionToken(`a=b;mm_session=${token}`)).toBe(token);
		expect(readSessionToken(`xmm_session=${token}`)).toBeNull();
		expect(readSessionToken(`mm_session=${token}x`)).toBeNull();
		expect(readSessionToken("mm_session=short")).toBeNull();
		expect(readSessionToken(`mm_session="${token}"`)).toBeNull();
		expect(readSessionToken("mm_session=")).toBeNull();
	});
});
