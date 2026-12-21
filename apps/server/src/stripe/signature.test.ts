import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	fakeEvent,
	fakeSignature,
	newSigningSecret,
	serializeEvent,
	signatureHeader,
} from "../testing/fake-stripe.js";
import {
	MAX_SIGNATURE_HEADER_CHARS,
	MIN_STRIPE_SECRET_CHARS,
	parseSignatureHeader,
	STRIPE_TOLERANCE_SECONDS,
	verifyStripeSignature,
} from "./signature.js";

/**
 * The signature check of the Stripe webhook (#29), against the fake and
 * against an HMAC computed here from the notes. Every way a header can be
 * wrong is refused, and the check runs on the bytes received.
 */

const NOW = new Date("2026-12-10T12:00:00.000Z");
const T = String(NOW.getTime() / 1000);
const bytes = (text: string) => new TextEncoder().encode(text);

function signed(options: { secrets?: string[]; at?: Date } = {}) {
	const secret = newSigningSecret();
	const body = serializeEvent(
		fakeEvent({ type: "invoice.paid", object: { id: "in_1" } }),
	);
	const header = signatureHeader(body, options.secrets ?? [secret], {
		at: options.at ?? NOW,
	});
	return { secret, body, header };
}

const verify = (
	body: string | Uint8Array,
	header: string | undefined,
	secrets: string[],
	now = NOW,
) =>
	verifyStripeSignature({
		body: typeof body === "string" ? bytes(body) : body,
		header,
		secrets,
		now,
	});

describe("the Stripe signature check (#29)", () => {
	it("accepts a body signed with the site's secret", () => {
		const { secret, body, header } = signed();
		expect(verify(body, header, [secret])).toEqual({
			ok: true,
			secretIndex: 0,
		});
	});

	it("accepts an HMAC computed from the notes alone, keyed with the whole secret", () => {
		const secret = newSigningSecret();
		const body = '{"id":"evt_1","object":"event"}';
		const v1 = createHmac("sha256", secret)
			.update(`${T}.${body}`)
			.digest("hex");
		expect(verify(body, `t=${T},v1=${v1}`, [secret]).ok).toBe(true);
	});

	it("refuses a wrong secret", () => {
		const { body, header } = signed();
		expect(verify(body, header, [newSigningSecret()])).toEqual({
			ok: false,
			reason: "bad_signature",
		});
	});

	it("refuses the secret without its prefix, so the whole secret is the key", () => {
		const { secret, body, header } = signed();
		expect(verify(body, header, [secret.slice(6)]).ok).toBe(false);
	});

	it("refuses an altered body", () => {
		const { secret, body, header } = signed();
		const altered = body.replace('"in_1"', '"in_2"');
		expect(verify(altered, header, [secret])).toEqual({
			ok: false,
			reason: "bad_signature",
		});
	});

	it("refuses a body that parses to the same JSON and differs in bytes", () => {
		const { secret, body, header } = signed();
		const compact = JSON.stringify(JSON.parse(body));
		expect(JSON.parse(compact)).toEqual(JSON.parse(body));
		expect(compact).not.toBe(body);
		expect(verify(compact, header, [secret])).toEqual({
			ok: false,
			reason: "bad_signature",
		});
		// One byte more of white space at the end is a different body too.
		expect(verify(`${body}\n`, header, [secret]).ok).toBe(false);
	});

	it("checks the bytes as received, not text decoded and encoded again", () => {
		const secret = newSigningSecret();
		// A byte that is not UTF-8. Decoding would replace it and change the bytes.
		const raw = new Uint8Array([...bytes('{"a":"'), 0xff, ...bytes('"}')]);
		const header = signatureHeader(raw, [secret], { at: NOW });
		expect(verify(raw, header, [secret]).ok).toBe(true);
		const roundTrip = bytes(new TextDecoder().decode(raw));
		expect(verify(roundTrip, header, [secret]).ok).toBe(false);
	});

	it("refuses an altered timestamp", () => {
		const { secret, body, header } = signed();
		const moved = header.replace(`t=${T}`, `t=${Number(T) + 1}`);
		expect(verify(body, moved, [secret])).toEqual({
			ok: false,
			reason: "bad_signature",
		});
	});

	it("refuses a missing or malformed header", () => {
		const { secret, body, header } = signed();
		const v1 = header.split(",").find((entry) => entry.startsWith("v1="));
		for (const bad of [
			undefined,
			"",
			"garbage",
			// No timestamp.
			v1 as string,
			// No v1.
			`t=${T}`,
			// Only a v0, which is never valid.
			`t=${T},v0=${fakeSignature(secret, T, body)}`,
			// Two timestamps.
			`t=${T},t=${T},${v1}`,
			// A timestamp that is not a number of seconds.
			`t=${T}.5,${v1}`,
			`t=-${T},${v1}`,
			`t=,${v1}`,
			// A v1 that is not 64 hex characters.
			`t=${T},v1=${"z".repeat(64)}`,
			`t=${T},v1=${"a".repeat(63)}`,
			// Too long to be a header Stripe sent.
			`${header},${"x".repeat(MAX_SIGNATURE_HEADER_CHARS)}`,
		]) {
			expect(verify(body, bad, [secret]), String(bad)).toEqual({
				ok: false,
				reason: "bad_header",
			});
		}
	});

	it("accepts several v1 signatures when one matches, and refuses when none does", () => {
		const old = newSigningSecret();
		const current = newSigningSecret();
		const { body } = signed();
		// While a rolled secret is active, Stripe signs with both.
		const both = signatureHeader(body, [old, current], { at: NOW });
		expect(verify(body, both, [current])).toEqual({
			ok: true,
			secretIndex: 0,
		});
		expect(verify(body, both, [old]).ok).toBe(true);
		expect(verify(body, both, [newSigningSecret()])).toEqual({
			ok: false,
			reason: "bad_signature",
		});
	});

	it("says which of the site's secrets matched", () => {
		const test = newSigningSecret();
		const live = newSigningSecret();
		const { body } = signed();
		const header = signatureHeader(body, [live], { at: NOW });
		expect(verify(body, header, [test, live])).toEqual({
			ok: true,
			secretIndex: 1,
		});
	});

	it("ignores v0, the debug entries, unknown entries and the order", () => {
		const { secret, body } = signed();
		const header = signatureHeader(body, [secret], {
			at: NOW,
			sandbox: true,
			debug: true,
		});
		expect(verify(body, header, [secret]).ok).toBe(true);
		const reordered = [...header.split(","), "v9=abc", "novalue"]
			.reverse()
			.join(",");
		expect(verify(body, reordered, [secret]).ok).toBe(true);
	});

	it("refuses a correct signature whose timestamp is outside 5 minutes, in both directions", () => {
		expect(STRIPE_TOLERANCE_SECONDS).toBe(300);
		const secret = newSigningSecret();
		const { body } = signed();
		const at = (seconds: number) =>
			signatureHeader(body, [secret], {
				at: new Date(NOW.getTime() + seconds * 1000),
			});
		expect(verify(body, at(-300), [secret]).ok).toBe(true);
		expect(verify(body, at(300), [secret]).ok).toBe(true);
		expect(verify(body, at(-301), [secret])).toEqual({
			ok: false,
			reason: "expired",
		});
		expect(verify(body, at(301), [secret])).toEqual({
			ok: false,
			reason: "expired",
		});
		// A replay a day later, with the header it was first sent with.
		const sent = at(0);
		expect(
			verify(body, sent, [secret], new Date(NOW.getTime() + 86_400_000)),
		).toEqual({ ok: false, reason: "expired" });
	});

	it("checks the time only after a signature matches", () => {
		const { body } = signed();
		const old = signatureHeader(body, [newSigningSecret()], {
			at: new Date(NOW.getTime() - 3_600_000),
		});
		expect(verify(body, old, [newSigningSecret()])).toEqual({
			ok: false,
			reason: "bad_signature",
		});
	});

	it("refuses everything when the site has no secret", () => {
		const { body, header } = signed();
		expect(verify(body, header, [])).toEqual({
			ok: false,
			reason: "bad_signature",
		});
	});

	it("never matches with an empty or implausibly short secret, which anyone could sign with", () => {
		const { body } = signed();
		for (const weak of [
			"",
			"a",
			"whsec_",
			"x".repeat(MIN_STRIPE_SECRET_CHARS - 1),
		]) {
			const header = signatureHeader(body, [weak], { at: NOW });
			expect(verify(body, header, [weak]), JSON.stringify(weak)).toEqual({
				ok: false,
				reason: "bad_signature",
			});
		}
		const enough = "x".repeat(MIN_STRIPE_SECRET_CHARS);
		const header = signatureHeader(body, [enough], { at: NOW });
		expect(verify(body, header, [enough]).ok).toBe(true);
	});

	it("cannot be given a tolerance that switches the check off", () => {
		const { secret, body, header } = signed();
		for (const toleranceSeconds of [0, -1, Number.NaN]) {
			expect(() =>
				verifyStripeSignature({
					body: bytes(body),
					header,
					secrets: [secret],
					now: NOW,
					toleranceSeconds,
				}),
			).toThrow();
		}
	});

	it("parses the timestamp and every v1, and nothing else", () => {
		const a = "a".repeat(64);
		const b = "b".repeat(64);
		const parsed = parseSignatureHeader(
			`v0=${"c".repeat(64)},t=${T},v1=${a},secret=x,v1=${b}`,
		);
		expect(parsed?.timestamp).toBe(T);
		expect(parsed?.signatures.map((s) => s.toString("hex"))).toEqual([a, b]);
	});
});
