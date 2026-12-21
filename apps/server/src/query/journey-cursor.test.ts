import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	cursorKey,
	decodeCursor,
	encodeCursor,
	fingerprint,
} from "./cursor.js";
import {
	decodeJourneyCursor,
	encodeJourneyCursor,
	type JourneyCursorState,
	journeyCursorKey,
} from "./journey-cursor.js";

/**
 * The cursor of a journey (#74). It is signed as the actors cursor is, under
 * a key with a label of its own, so one kind never opens as the other. Every
 * key here is made at run time.
 */

const encryptionKey = () => randomBytes(32).toString("hex");

const STATE: JourneyCursorState = {
	site: "00000000-0000-4000-8000-00000000000a",
	actor: fingerprint(["user", "u-alice"]),
	asOf: new Date("2026-11-20T11:59:55.000Z"),
	position: {
		at: "1762765200000000",
		kind: "session",
		id: "00000000-0000-4000-8000-000000000001",
		step: { at: "1762765800000000", id: "42" },
	},
};

describe("the journey cursor", () => {
	it("comes back as it was made, on a step, on a header, on a server event and on money", () => {
		const key = journeyCursorKey(encryptionKey());
		for (const state of [
			STATE,
			{ ...STATE, position: { ...STATE.position, step: null } },
			{
				...STATE,
				position: {
					at: "1762934400000000",
					kind: "server" as const,
					id: "7",
					step: null,
				},
			},
			{
				...STATE,
				position: {
					at: "1762934400000000",
					kind: "revenue" as const,
					id: "00000000-0000-4000-8000-0000000000aa",
					step: null,
				},
			},
		]) {
			const text = encodeJourneyCursor(key, state);
			expect(text).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
			expect(decodeJourneyCursor(key, text)).toEqual(state);
		}
	});

	it("holds no user id, only its fingerprint", () => {
		const text = encodeJourneyCursor(journeyCursorKey(encryptionKey()), STATE);
		const payload = Buffer.from(
			text.split(".")[0] as string,
			"base64url",
		).toString("utf8");
		expect(payload).not.toContain("u-alice");
	});

	it("is refused under another install's key, and a cursor of the actors list never opens as one", () => {
		const hex = encryptionKey();
		const text = encodeJourneyCursor(journeyCursorKey(hex), STATE);
		expect(decodeJourneyCursor(journeyCursorKey(encryptionKey()), text)).toBe(
			null,
		);
		// The same install's two kinds of cursor have two keys.
		expect(decodeCursor(cursorKey(hex), text)).toBeNull();
		const actors = encodeCursor(cursorKey(hex), {
			site: STATE.site,
			fingerprint: "x",
			asOf: STATE.asOf,
			key: { sessions: 1, lastSeen: "1", type: "user", actor: "u" },
		});
		expect(decodeJourneyCursor(journeyCursorKey(hex), actors)).toBeNull();
	});

	it("is refused when any character of it changed", () => {
		const key = journeyCursorKey(encryptionKey());
		const text = encodeJourneyCursor(key, STATE);
		for (const at of [0, 5, text.indexOf(".") - 1, text.length - 1]) {
			const swapped = text[at] === "A" ? "B" : "A";
			const forged = `${text.slice(0, at)}${swapped}${text.slice(at + 1)}`;
			expect(decodeJourneyCursor(key, forged), `changed at ${at}`).toBeNull();
		}
	});

	it("is refused when the last character of its MAC differs only in bits the MAC does not use", () => {
		// 32 bytes are 43 base64url characters, and the last one carries 2
		// bits that decode to nothing. Text that decodes to the same MAC is
		// still not the text the server made.
		const key = journeyCursorKey(encryptionKey());
		const text = encodeJourneyCursor(key, STATE);
		const alphabet =
			"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
		const last = alphabet.indexOf(text.at(-1) as string);
		for (const bits of [1, 2, 3]) {
			const forged = `${text.slice(0, -1)}${alphabet[last ^ bits]}`;
			expect(decodeJourneyCursor(key, forged), `bits ${bits}`).toBeNull();
		}
	});

	it("is refused when its signed values are not a position, even with a good MAC", () => {
		const key = journeyCursorKey(encryptionKey());
		const bad: JourneyCursorState[] = [
			{ ...STATE, asOf: new Date(Number.NaN) },
			{ ...STATE, position: { ...STATE.position, at: "soon" } },
			{ ...STATE, position: { ...STATE.position, id: "not-a-uuid" } },
			{
				...STATE,
				position: { ...STATE.position, kind: "robot" as "server" },
			},
			// A server event has no steps.
			{ ...STATE, position: { ...STATE.position, kind: "server", id: "7" } },
			// Money (#210) has none either, and its id is a revenue row's uuid.
			{ ...STATE, position: { ...STATE.position, kind: "revenue" } },
			{
				...STATE,
				position: { ...STATE.position, kind: "revenue", id: "7", step: null },
			},
			{
				...STATE,
				position: { ...STATE.position, step: { at: "1", id: "x" } },
			},
		];
		for (const state of bad) {
			const text = encodeJourneyCursor(key, state);
			expect(decodeJourneyCursor(key, text), JSON.stringify(state)).toBeNull();
		}
	});

	it("refuses text that is not a cursor at all", () => {
		const key = journeyCursorKey(encryptionKey());
		for (const text of ["", ".", "abc", "abc.def", "a.b.c", "x".repeat(3000)]) {
			expect(decodeJourneyCursor(key, text), text.slice(0, 20)).toBeNull();
		}
	});
});
