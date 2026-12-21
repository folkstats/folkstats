import { describe, expect, it } from "vitest";
import { createSecretBox } from "../auth/secret-box.js";
import { MIN_STRIPE_SECRET_CHARS } from "../stripe/signature.js";
import { testEncryptionKey } from "../test-helpers.js";
import { newSigningSecret } from "../testing/fake-stripe.js";
import { openStripeSecret, sealStripeSecret } from "./stripe-secret-store.js";

/** Sealing a Stripe signing secret (#29). An empty key would let anyone sign. */

const SITE = "00000000-0000-4000-8000-000000000001";

describe("sealing a Stripe signing secret (#29)", () => {
	it("refuses an empty or implausibly short secret, and never says what it was", () => {
		const box = createSecretBox(testEncryptionKey());
		for (const weak of [
			"",
			"whsec_",
			"x".repeat(MIN_STRIPE_SECRET_CHARS - 1),
		]) {
			let message = "";
			try {
				sealStripeSecret(box, SITE, false, weak);
			} catch (error) {
				message = (error as Error).message;
			}
			expect(message, JSON.stringify(weak)).toMatch(/too short/);
			if (weak !== "") expect(message).not.toContain(weak);
		}
	});

	it("seals a secret of a plausible length, which opens for its own site and mode only", () => {
		const box = createSecretBox(testEncryptionKey());
		const secret = newSigningSecret();
		const sealed = sealStripeSecret(box, SITE, true, secret);
		const stored = {
			livemode: true,
			sealed,
			createdAt: new Date(),
			endpointId: null,
			eventTypes: null,
			lastVerifiedAt: null,
			lastFailedAt: null,
		};
		expect(openStripeSecret(box, SITE, stored)).toBe(secret);
		expect(
			openStripeSecret(box, SITE, { ...stored, livemode: false }),
		).toBeNull();
	});
});
