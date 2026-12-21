import { createHmac, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { eventSchema } from "./event.js";
import {
	IDENTIFY_PREVIOUS_SECRET_MS,
	IDENTIFY_PROOF_AHEAD_MS,
	IDENTIFY_PROOF_CONTEXT,
	IDENTIFY_PROOF_VALID_MS,
	identifyProof,
	identifyProofDigest,
	MAX_IDENTIFY_PROOF_LENGTH,
	parseIdentifyProof,
} from "./identify.js";

/**
 * The proof of a browser identify (#83). The site's backend makes it with the
 * site's identify secret, and the server checks it. Every secret and site key
 * here is made at run time.
 */

const secret = () => `mmis_${randomBytes(32).toString("base64url")}`;
const siteKey = () => `mm_${randomBytes(16).toString("hex")}`;
const AT = new Date("2026-12-09T10:00:00.000Z");
const SECONDS = AT.getTime() / 1000;

describe("the proof", () => {
	it("has the decided windows", () => {
		expect({
			IDENTIFY_PROOF_VALID_MS,
			IDENTIFY_PROOF_AHEAD_MS,
			IDENTIFY_PREVIOUS_SECRET_MS,
		}).toEqual({
			// Ten minutes since the review of #83. The tracker sends the proof
			// seconds after the page view, and a longer window only helps a
			// replay of a proof that leaked.
			IDENTIFY_PROOF_VALID_MS: 10 * 60 * 1000,
			IDENTIFY_PROOF_AHEAD_MS: 5 * 60 * 1000,
			IDENTIFY_PREVIOUS_SECRET_MS: 24 * 60 * 60 * 1000,
		});
	});

	it("is v1, the time in whole seconds and the digest in base64url", () => {
		const s = secret();
		const key = siteKey();
		const proof = identifyProof(s, key, "acct_1", AT);
		expect(proof).toMatch(/^v1\.\d+\.[A-Za-z0-9_-]{43}$/);
		const [, seconds, digest] = proof.split(".");
		expect(Number(seconds)).toBe(SECONDS);
		expect(Buffer.from(digest as string, "base64url")).toEqual(
			identifyProofDigest(s, key, "acct_1", SECONDS),
		);
		expect(proof.length).toBeLessThanOrEqual(MAX_IDENTIFY_PROOF_LENGTH);
	});

	it("is an HMAC-SHA-256 keyed with the secret over the context, the site key, the user id and the time, each with its length in front", () => {
		const s = secret();
		const key = siteKey();
		const hmac = createHmac("sha256", Buffer.from(s, "utf8"));
		for (const part of [IDENTIFY_PROOF_CONTEXT, key, "acct_1", "1765274400"]) {
			const bytes = Buffer.from(part, "utf8");
			const length = Buffer.alloc(4);
			length.writeUInt32BE(bytes.length);
			hmac.update(length);
			hmac.update(bytes);
		}
		expect(identifyProofDigest(s, key, "acct_1", 1765274400)).toEqual(
			hmac.digest(),
		);
	});

	it("differs for another user id, another site key, another secret and another time", () => {
		const s = secret();
		const key = siteKey();
		const base = identifyProofDigest(s, key, "acct_1", SECONDS);
		expect(identifyProofDigest(s, key, "acct_2", SECONDS)).not.toEqual(base);
		expect(identifyProofDigest(s, siteKey(), "acct_1", SECONDS)).not.toEqual(
			base,
		);
		expect(identifyProofDigest(secret(), key, "acct_1", SECONDS)).not.toEqual(
			base,
		);
		expect(identifyProofDigest(s, key, "acct_1", SECONDS + 1)).not.toEqual(
			base,
		);
	});

	it("never makes the same bytes for two ways to split one text between the site key and the user id", () => {
		const s = secret();
		expect(identifyProofDigest(s, "mm_ab", "c", SECONDS)).not.toEqual(
			identifyProofDigest(s, "mm_a", "bc", SECONDS),
		);
	});

	it("is read back into its time and digest, and anything else is not a proof", () => {
		const proof = identifyProof(secret(), siteKey(), "acct_1", AT);
		const parsed = parseIdentifyProof(proof);
		expect(parsed?.seconds).toBe(SECONDS);
		expect(parsed?.digest.length).toBe(32);
		for (const bad of [
			"",
			"v2.1.abc",
			`v1..${proof.split(".")[2]}`,
			`v1.-1.${proof.split(".")[2]}`,
			"v1.1.",
			"v1.1.a+b",
			`v1.1.${proof.split(".")[2]}.x`,
			`v1.${"9".repeat(14)}.${proof.split(".")[2]}`,
			`v1.0${SECONDS}.${proof.split(".")[2]}`,
			`v1.${SECONDS}.${proof.split(".")[2]}=`,
			`v1.${SECONDS}.${(proof.split(".")[2] as string).slice(0, 42)}`,
			`v1.${SECONDS}.${proof.split(".")[2]}A`,
		]) {
			expect(parseIdentifyProof(bad), bad).toBeNull();
		}
	});

	it("reads only the one spelling of a digest, of the four that decode to the same bytes", () => {
		// 43 base64url characters carry 258 bits, and a digest is 256, so the
		// last character has 2 bits that decoding ignores. Only the spelling
		// with those bits zero is a proof (review of #83).
		const proof = identifyProof(secret(), siteKey(), "acct_1", AT);
		const [, seconds, digest] = proof.split(".") as [string, string, string];
		const alphabet =
			"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
		const last = alphabet.indexOf(digest.slice(-1));
		expect(last % 4).toBe(0);
		for (let bits = 1; bits < 4; bits++) {
			const other = `${digest.slice(0, -1)}${alphabet[last + bits]}`;
			expect(Buffer.from(other, "base64url")).toEqual(
				Buffer.from(digest, "base64url"),
			);
			expect(parseIdentifyProof(`v1.${seconds}.${other}`), other).toBeNull();
		}
		expect(parseIdentifyProof(proof)).not.toBeNull();
	});
});

describe("the identify event of POST /api/event", () => {
	const site = siteKey();
	const ok = (value: unknown) => eventSchema.safeParse(value).success;

	it("takes a user id with a proof, and one without, which the server counts", () => {
		const proof = identifyProof(secret(), site, "acct_1", AT);
		expect(ok({ site, type: "identify", user_id: "acct_1", proof })).toBe(true);
		expect(ok({ site, type: "identify", user_id: "acct_1" })).toBe(true);
	});

	it("refuses a user id the server would not store, and a proof over the cap", () => {
		for (const user_id of ["", "a".repeat(257), "a\u0000", "a\ud800", "a\n"]) {
			expect(ok({ site, type: "identify", user_id }), user_id).toBe(false);
		}
		expect(
			ok({
				site,
				type: "identify",
				user_id: "acct_1",
				proof: "v".repeat(MAX_IDENTIFY_PROOF_LENGTH + 1),
			}),
		).toBe(false);
		expect(ok({ site, type: "identify", user_id: "acct_1", proof: 1 })).toBe(
			false,
		);
	});
});
