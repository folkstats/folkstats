import { describe, expect, it, vi } from "vitest";
import {
	fakeEvent,
	newSigningSecret,
	serializeEvent,
	signatureHeader,
} from "../testing/fake-stripe.js";

/**
 * The comparison of the Stripe signature goes through Node's
 * `timingSafeEqual` (#29), for every `v1` and every secret, on two buffers of
 * 32 bytes. A comparison with `===` or `Buffer.equals` would stop at the
 * first byte that differs, and this test fails when the check uses one.
 * In a file of its own, because it replaces the module for the whole file.
 */

const calls: [number, number][] = [];

vi.mock("node:crypto", async (original) => {
	const actual = await original<typeof import("node:crypto")>();
	return {
		...actual,
		timingSafeEqual: (a: NodeJS.ArrayBufferView, b: NodeJS.ArrayBufferView) => {
			calls.push([a.byteLength, b.byteLength]);
			return actual.timingSafeEqual(a, b);
		},
	};
});

const { verifyStripeSignature } = await import("./signature.js");

const NOW = new Date("2026-12-10T12:00:00.000Z");

describe("the Stripe signature comparison (#29)", () => {
	it("compares every v1 with every secret in constant time", () => {
		const signedWith = [newSigningSecret(), newSigningSecret()];
		const site = [newSigningSecret(), newSigningSecret(), newSigningSecret()];
		const body = serializeEvent(
			fakeEvent({ type: "invoice.paid", object: { id: "in_1" } }),
		);
		const header = signatureHeader(body, signedWith, { at: NOW });
		calls.length = 0;
		const result = verifyStripeSignature({
			body: new TextEncoder().encode(body),
			header,
			secrets: site,
			now: NOW,
		});
		expect(result).toEqual({ ok: false, reason: "bad_signature" });
		// Two signatures against three secrets, and no comparison skipped.
		expect(calls).toHaveLength(6);
		for (const [a, b] of calls) {
			expect([a, b]).toEqual([32, 32]);
		}
	});

	it("does not stop at the first match", () => {
		const secret = newSigningSecret();
		const body = "{}";
		const header = signatureHeader(body, [secret, newSigningSecret()], {
			at: NOW,
		});
		calls.length = 0;
		const result = verifyStripeSignature({
			body: new TextEncoder().encode(body),
			header,
			secrets: [secret, newSigningSecret()],
			now: NOW,
		});
		expect(result).toEqual({ ok: true, secretIndex: 0 });
		expect(calls).toHaveLength(4);
	});
});
