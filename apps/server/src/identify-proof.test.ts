import { randomBytes } from "node:crypto";
import {
	IDENTIFY_PROOF_AHEAD_MS,
	IDENTIFY_PROOF_VALID_MS,
	identifyProof,
} from "@folkstats/core";
import { describe, expect, it } from "vitest";
import { checkIdentifyProof, digestsMatch } from "./identify-proof.js";

/**
 * The server's check of a browser identify's proof (#83). The three
 * rejection tests of the issue are the first three: a forged proof for
 * someone else's id, a proof made for user A sent for user B, and a proof
 * made with another site's secret. Every secret, site key and proof is made
 * at run time.
 */

const newSecret = () => `mmis_${randomBytes(32).toString("base64url")}`;
const newSiteKey = () => `mm_${randomBytes(16).toString("hex")}`;
const NOW = new Date("2026-12-09T12:00:00.000Z");
const at = (ms: number) => new Date(NOW.getTime() + ms);

const siteKey = newSiteKey();
const secret = newSecret();

const check = (
	proof: string,
	userId = "acct_a",
	options: { secrets?: string[]; key?: string; now?: Date } = {},
) =>
	checkIdentifyProof({
		proof,
		siteKey: options.key ?? siteKey,
		userId,
		secrets: options.secrets ?? [secret],
		now: options.now ?? NOW,
	});

describe("the proof of a browser identify", () => {
	it("checks a proof the site's backend made for this user id on this site", () => {
		expect(check(identifyProof(secret, siteKey, "acct_a", NOW))).toBe("ok");
	});

	it("refuses a forged proof for someone else's id", () => {
		// What a stranger can make without the secret: the right shape, the
		// right time and a digest of its own.
		const forged = `v1.${NOW.getTime() / 1000}.${randomBytes(32).toString("base64url")}`;
		expect(check(forged, "acct_victim")).toBe("bad_proof");
		// And one made with a secret the stranger made up.
		expect(
			check(
				identifyProof(newSecret(), siteKey, "acct_victim", NOW),
				"acct_victim",
			),
		).toBe("bad_proof");
	});

	it("refuses a proof made for user A when it is sent for user B", () => {
		const forA = identifyProof(secret, siteKey, "acct_a", NOW);
		expect(check(forA, "acct_a")).toBe("ok");
		expect(check(forA, "acct_b")).toBe("bad_proof");
	});

	it("refuses a proof made with another site's secret", () => {
		const otherSecret = newSecret();
		const otherKey = newSiteKey();
		// Made with site B's secret for site A's key.
		expect(
			check(identifyProof(otherSecret, siteKey, "acct_a", NOW), "acct_a"),
		).toBe("bad_proof");
		// Made for site B, sent to site A.
		expect(
			check(identifyProof(otherSecret, otherKey, "acct_a", NOW), "acct_a"),
		).toBe("bad_proof");
		// Site A's own secret over site B's key is no proof for site A either.
		expect(check(identifyProof(secret, otherKey, "acct_a", NOW))).toBe(
			"bad_proof",
		);
	});

	it("is valid for exactly 10 minutes after its time and not a millisecond more", () => {
		const TEN_MINUTES = 10 * 60 * 1000;
		expect(IDENTIFY_PROOF_VALID_MS).toBe(TEN_MINUTES);
		const made = at(-TEN_MINUTES);
		const proof = identifyProof(secret, siteKey, "acct_a", made);
		expect(check(proof)).toBe("ok");
		expect(check(proof, "acct_a", { now: at(1) })).toBe("expired");
		expect(check(proof, "acct_a", { now: at(-TEN_MINUTES) })).toBe("ok");
	});

	it("refuses a proof made an hour ago, which a page sent long since", () => {
		const proof = identifyProof(secret, siteKey, "acct_a", at(-60 * 60 * 1000));
		expect(check(proof)).toBe("expired");
	});

	it("refuses the three other spellings of a digest that decode to the same bytes", () => {
		const proof = identifyProof(secret, siteKey, "acct_a", NOW);
		const [, seconds, digest] = proof.split(".") as [string, string, string];
		const alphabet =
			"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
		const last = alphabet.indexOf(digest.slice(-1));
		expect(check(proof)).toBe("ok");
		for (let bits = 1; bits < 4; bits++) {
			const other = `v1.${seconds}.${digest.slice(0, -1)}${alphabet[last + bits]}`;
			expect(check(other), other).toBe("bad_proof");
		}
	});

	it("takes a time up to 5 minutes ahead of the clock and refuses one a second further", () => {
		const ahead = identifyProof(
			secret,
			siteKey,
			"acct_a",
			at(IDENTIFY_PROOF_AHEAD_MS),
		);
		expect(check(ahead)).toBe("ok");
		const further = identifyProof(
			secret,
			siteKey,
			"acct_a",
			at(IDENTIFY_PROOF_AHEAD_MS + 1000),
		);
		expect(check(further)).toBe("ahead");
	});

	it("says nothing about the time of a proof that does not check", () => {
		const old = identifyProof(
			newSecret(),
			siteKey,
			"acct_a",
			at(-2 * IDENTIFY_PROOF_VALID_MS),
		);
		expect(check(old)).toBe("bad_proof");
	});

	it("checks a proof against each secret it is given, the previous one included", () => {
		const previous = newSecret();
		const proof = identifyProof(previous, siteKey, "acct_a", NOW);
		expect(check(proof, "acct_a", { secrets: [secret] })).toBe("bad_proof");
		expect(check(proof, "acct_a", { secrets: [secret, previous] })).toBe("ok");
		expect(check(proof, "acct_a", { secrets: [] })).toBe("bad_proof");
	});

	it("refuses a digest of the wrong length before it is compared, and throws nothing", () => {
		const proof = identifyProof(secret, siteKey, "acct_a", NOW);
		const [, seconds, digest] = proof.split(".");
		const full = Buffer.from(digest as string, "base64url");
		for (const bytes of [
			full.subarray(0, 31),
			Buffer.concat([full, full.subarray(0, 1)]),
			full.subarray(0, 1),
		]) {
			expect(check(`v1.${seconds}.${bytes.toString("base64url")}`)).toBe(
				"bad_proof",
			);
		}
		expect(digestsMatch(full, full.subarray(0, 16))).toBe(false);
		expect(digestsMatch(full, Buffer.from(full))).toBe(true);
	});

	it("refuses text that is not a proof", () => {
		for (const text of ["", "v1", "v2.1.abc", "proof", " ".repeat(10)]) {
			expect(check(text), text).toBe("bad_proof");
		}
	});
});
