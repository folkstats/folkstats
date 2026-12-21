import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	CHECKOUT_METADATA_KEYS,
	CHECKOUT_REF_PREFIX,
	decodeCheckoutRef,
	encodeCheckoutRef,
	MAX_CLIENT_REFERENCE_ID_LENGTH,
} from "./checkout.js";
import { SESSION_ID_PATTERN, VISITOR_ID_PATTERN } from "./revenue.js";

/**
 * The checkout ref (#54). One value that holds the visitor id and the session
 * id of a page, for Stripe's `client_reference_id` on a Payment Link, and for
 * the `mm-ids` header a page sends to its own backend.
 *
 * Checked 2026-12-10 at https://docs.stripe.com/payment-links/url-parameters.
 * On a Payment Link `client_reference_id` may hold letters, digits, dashes
 * and underscores, up to 200 characters, and an invalid value is silently
 * dropped. `stripeKeeps` below is that rule as the page states it, and
 * nothing more. The property tests are seeded, so a run is the same each time.
 */
const stripeKeeps = (value: string) => /^[A-Za-z0-9_-]{1,200}$/.test(value);

/** A small seeded generator (mulberry32), so a failure can be replayed. */
function seeded(seed: number) {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const HEX = "0123456789abcdef";
function hex(next: () => number, length: number): string {
	let out = "";
	for (let i = 0; i < length; i++) out += HEX[Math.floor(next() * 16)];
	return out;
}
const randomVisitor = (next: () => number) => hex(next, 32);
const randomSession = (next: () => number) =>
	`${hex(next, 8)}-${hex(next, 4)}-${hex(next, 4)}-${hex(next, 4)}-${hex(next, 12)}`;

// Characters a hostile page or visitor could write, the allowed ones too.
const ANY = [
	..."abcdefABCDEF0123456789_-.:/?#&=+%~ !\"'<>\\XYZm1",
	"\u0000",
	"\n",
	"\t",
	"é",
	" ",
	"😀",
];
function randomText(next: () => number, max: number): string {
	const length = Math.floor(next() * max);
	let out = "";
	for (let i = 0; i < length; i++) {
		out += ANY[Math.floor(next() * ANY.length)];
	}
	return out;
}

const VISITOR = "0123456789abcdef0123456789abcdef";
const SESSION = "01234567-89ab-cdef-0123-456789abcdef";

describe("the checkout ref", () => {
	it("is the prefix, the visitor id and the session id, joined by underscores", () => {
		expect(CHECKOUT_REF_PREFIX).toBe("mm1");
		expect(
			encodeCheckoutRef({ visitor_id: VISITOR, session_id: SESSION }),
		).toBe(`mm1_${VISITOR}_${SESSION}`);
		expect(MAX_CLIENT_REFERENCE_ID_LENGTH).toBe(200);
		expect(CHECKOUT_METADATA_KEYS).toEqual({
			visitor: "mm_visitor_id",
			session: "mm_session_id",
		});
	});

	it("for any pair of ids the server makes, is only letters, digits, dash and underscore, fits in 200, and decodes back", () => {
		const next = seeded(54);
		for (let i = 0; i < 5000; i++) {
			const ids = {
				visitor_id: randomVisitor(next),
				session_id: i % 2 === 0 ? randomSession(next) : randomUUID(),
			};
			const ref = encodeCheckoutRef(ids);
			expect(ref, JSON.stringify(ids)).not.toBeNull();
			expect(stripeKeeps(ref as string), ref as string).toBe(true);
			expect((ref as string).length).toBeLessThanOrEqual(
				MAX_CLIENT_REFERENCE_ID_LENGTH,
			);
			expect(decodeCheckoutRef(ref as string)).toEqual(ids);
		}
	});

	it("for any text, encodes nothing a Payment Link would drop, and decodes only what it would have encoded", () => {
		const next = seeded(4054);
		for (let i = 0; i < 20000; i++) {
			// Half the time one id is good, so the other one decides.
			const visitor = i % 4 === 0 ? VISITOR : randomText(next, 40);
			const session = i % 4 === 1 ? SESSION : randomText(next, 40);
			const ref = encodeCheckoutRef({
				visitor_id: visitor,
				session_id: session,
			});
			if (ref !== null) {
				expect(stripeKeeps(ref), ref).toBe(true);
				expect(VISITOR_ID_PATTERN.test(visitor)).toBe(true);
				expect(SESSION_ID_PATTERN.test(session)).toBe(true);
			}
			const text =
				i % 3 === 0
					? `mm1_${randomText(next, 40)}_${randomText(next, 40)}`
					: randomText(next, 90);
			const decoded = decodeCheckoutRef(text);
			if (decoded !== null) expect(encodeCheckoutRef(decoded)).toBe(text);
		}
	});

	it("refuses an id with a character a Payment Link drops, so a ref is never lost without a trace", () => {
		// What Stripe does with such a value. It drops it, and the checkout
		// carries no ids, with no error anywhere.
		expect(stripeKeeps(`mm1_${VISITOR}.x_${SESSION}`)).toBe(false);
		for (const bad of [".", " ", "/", "%", "é", "+", "&", "#", "="]) {
			const visitor = `${VISITOR.slice(0, 31)}${bad}`;
			const session = `${SESSION.slice(0, 35)}${bad}`;
			expect(
				encodeCheckoutRef({ visitor_id: visitor, session_id: SESSION }),
				visitor,
			).toBeNull();
			expect(
				encodeCheckoutRef({ visitor_id: VISITOR, session_id: session }),
				session,
			).toBeNull();
		}
	});

	it("refuses ids that are not in the form the server makes", () => {
		for (const [visitor, session] of [
			[VISITOR.toUpperCase(), SESSION],
			[VISITOR, SESSION.toUpperCase()],
			[VISITOR.slice(1), SESSION],
			[`${VISITOR}0`, SESSION],
			[VISITOR, SESSION.replaceAll("-", "")],
			[VISITOR, `${SESSION}0`],
			["", SESSION],
			[VISITOR, ""],
		] as const) {
			expect(
				encodeCheckoutRef({ visitor_id: visitor, session_id: session }),
			).toBeNull();
		}
		expect(
			encodeCheckoutRef({ visitor_id: 7, session_id: SESSION } as never),
		).toBeNull();
		expect(encodeCheckoutRef(null as never)).toBeNull();
	});

	it("decodes nothing but its own form", () => {
		const good = `mm1_${VISITOR}_${SESSION}`;
		expect(decodeCheckoutRef(good)).toEqual({
			visitor_id: VISITOR,
			session_id: SESSION,
		});
		for (const bad of [
			`MM1_${VISITOR}_${SESSION}`,
			`mm2_${VISITOR}_${SESSION}`,
			`mm1-${VISITOR}-${SESSION}`,
			`mm1_${VISITOR}_${SESSION}_`,
			` ${good}`,
			`${good}\n`,
			`${good}x`,
			`mm1_${VISITOR.toUpperCase()}_${SESSION}`,
			"acct_123",
			"",
		]) {
			expect(decodeCheckoutRef(bad), bad).toBeNull();
		}
		expect(decodeCheckoutRef(undefined as never)).toBeNull();
		expect(decodeCheckoutRef(42 as never)).toBeNull();
	});
});
