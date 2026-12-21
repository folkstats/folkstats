import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	type CursorState,
	cursorKey,
	decodeCursor,
	encodeCursor,
	fingerprint,
} from "./cursor.js";

/**
 * The cursor of the actors list (#68), the first cursor of the API. It is
 * opaque text with a MAC under a key derived from the server's encryption
 * key, so a cursor the server did not make, or one changed by a byte, is
 * refused. Every key here is made at run time.
 */

const encryptionKey = () => randomBytes(32).toString("hex");

const STATE: CursorState = {
	site: "00000000-0000-4000-8000-00000000000a",
	fingerprint: fingerprint({ sort: "last_seen", direction: "desc" }),
	asOf: new Date("2026-11-20T11:59:55.000Z"),
	key: {
		sessions: 2,
		lastSeen: "1763373600000000",
		type: "user",
		actor: "u-alice",
	},
};

describe("the actors cursor", () => {
	it("comes back as it was made, with the same key", () => {
		const key = cursorKey(encryptionKey());
		const text = encodeCursor(key, STATE);
		expect(text).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
		expect(decodeCursor(key, text)).toEqual(STATE);
	});

	it("is refused under another key, so another install's cursor does not open", () => {
		const text = encodeCursor(cursorKey(encryptionKey()), STATE);
		expect(decodeCursor(cursorKey(encryptionKey()), text)).toBeNull();
	});

	it("is refused when any character of it changed", () => {
		const key = cursorKey(encryptionKey());
		const text = encodeCursor(key, STATE);
		for (const at of [0, 5, text.indexOf(".") - 1, text.length - 1]) {
			const swapped = text[at] === "A" ? "B" : "A";
			const forged = `${text.slice(0, at)}${swapped}${text.slice(at + 1)}`;
			expect(decodeCursor(key, forged), `changed at ${at}`).toBeNull();
		}
	});

	it("is refused when it was made for other state, even with a good MAC", () => {
		const key = cursorKey(encryptionKey());
		// A payload with a good MAC that is not a cursor's shape.
		const forged = encodeCursor(key, {
			...STATE,
			key: { ...STATE.key, type: "robot" as "user" },
		});
		expect(decodeCursor(key, forged)).toBeNull();
		const noTime = encodeCursor(key, {
			...STATE,
			asOf: new Date(Number.NaN),
		});
		expect(decodeCursor(key, noTime)).toBeNull();
	});

	it("refuses text that is not a cursor at all", () => {
		const key = cursorKey(encryptionKey());
		for (const text of [
			"",
			".",
			"abc",
			"abc.def",
			"a.b.c",
			`${Buffer.from("{}").toString("base64url")}.x`,
			"\u0000.\u0000",
		]) {
			expect(decodeCursor(key, text), JSON.stringify(text)).toBeNull();
		}
	});

	it("gives the same fingerprint for the same request and another for any change", () => {
		const a = fingerprint({ range: { preset: "7d" }, sort: "last_seen" });
		expect(fingerprint({ range: { preset: "7d" }, sort: "last_seen" })).toBe(a);
		expect(
			fingerprint({ range: { preset: "30d" }, sort: "last_seen" }),
		).not.toBe(a);
		expect(fingerprint({ range: { preset: "7d" }, sort: "sessions" })).not.toBe(
			a,
		);
	});

	it("derives a key from the encryption key and refuses one of the wrong form", () => {
		const hex = encryptionKey();
		expect(cursorKey(hex).equals(cursorKey(hex))).toBe(true);
		// The cursor key is not the encryption key itself.
		expect(cursorKey(hex).equals(Buffer.from(hex, "hex"))).toBe(false);
		expect(() => cursorKey("not hex")).toThrow(/METRICS_ENCRYPTION_KEY/);
	});
});
