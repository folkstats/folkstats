import { timingSafeEqual } from "node:crypto";
import {
	IDENTIFY_DIGEST_BYTES,
	IDENTIFY_PROOF_AHEAD_MS,
	IDENTIFY_PROOF_VALID_MS,
	identifyProofDigest,
	parseIdentifyProof,
} from "@folkstats/core";

/**
 * The server's check of the proof of a browser identify (#83). The proof is
 * defined in `packages/core/src/identify.ts`.
 *
 * - The text must be a proof, `v1.<seconds>.<digest>`, in its one spelling.
 *   The identifier checks the shape before it reads a secret.
 * - The digest is recomputed with each secret the site holds, the current one
 *   and the previous one for 24 hours after a rotation, over this site's key,
 *   this user id and the time in the proof. It is compared with
 *   `timingSafeEqual` on two buffers of 32 bytes. A digest of another length
 *   is refused before any comparison, because `timingSafeEqual` throws on
 *   buffers of different lengths.
 * - Only a proof that checks is looked at for its time. It is valid for 10
 *   minutes after its time, both ends included, and refused when its time is
 *   more than 5 minutes ahead of the server's clock.
 *
 * The answer is a fixed word. Nothing here logs, and the secret, the proof and
 * the user id are in no answer and no error.
 */

export type ProofCheck = "ok" | "bad_proof" | "expired" | "ahead";

export interface ProofInput {
	/** The proof as the browser sent it. Untrusted text. */
	proof: string;
	/** The public key of the site the identify was sent to. */
	siteKey: string;
	/** The user id the identify names. Untrusted text. */
	userId: string;
	/** The site's identify secrets that check a proof now. */
	secrets: readonly string[];
	now: Date;
}

/** True when two digests are the same, in time that does not depend on where they differ. */
export function digestsMatch(expected: Buffer, given: Buffer): boolean {
	if (
		expected.length !== IDENTIFY_DIGEST_BYTES ||
		given.length !== IDENTIFY_DIGEST_BYTES
	) {
		return false;
	}
	return timingSafeEqual(expected, given);
}

export function checkIdentifyProof(input: ProofInput): ProofCheck {
	const parsed = parseIdentifyProof(input.proof);
	if (parsed === null) return "bad_proof";
	// Every secret is tried, so the time taken does not say which one checked.
	let checks = false;
	for (const secret of input.secrets) {
		const expected = identifyProofDigest(
			secret,
			input.siteKey,
			input.userId,
			parsed.seconds,
		);
		if (digestsMatch(expected, parsed.digest)) checks = true;
	}
	if (!checks) return "bad_proof";
	const made = parsed.seconds * 1000;
	const now = input.now.getTime();
	if (made - now > IDENTIFY_PROOF_AHEAD_MS) return "ahead";
	if (now - made > IDENTIFY_PROOF_VALID_MS) return "expired";
	return "ok";
}
