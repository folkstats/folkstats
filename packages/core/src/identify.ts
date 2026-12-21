import { createHmac } from "node:crypto";

/**
 * The proof of a browser identify (#83). One definition, read by the server,
 * which checks it, and copied by the Node SDK, which makes it (a test there
 * holds the copy against this one).
 *
 * The site's backend makes the proof with the site's identify secret (#55),
 * which only the backend and the server hold, and puts it in the page it
 * renders for a signed-in user. The tracker sends it with the user id. The
 * server recomputes it and links the visitor's open session only when it
 * checks. A browser that holds no proof for a user id cannot make one.
 *
 * The digest is an HMAC-SHA-256 from Node's own `crypto`, keyed with the
 * secret's text in UTF-8, over four parts, each with its length in front
 * (four bytes, big endian), as the visitor id of #37 is made, so two
 * different inputs can never be the same bytes:
 *   1. a fixed context with a version, `IDENTIFY_PROOF_CONTEXT`,
 *   2. the site's public key, so a proof is for one site,
 *   3. the user id, so a proof is for one user,
 *   4. the time the proof was made, in whole seconds since 1970, as decimal
 *      text, so a proof stops working.
 *
 * The proof is `v1.<seconds>.<digest in base64url>`. The time is decimal
 * with no leading zero, and the digest is the 43 characters base64url writes
 * for 32 bytes, with no padding. 43 characters carry 258 bits, so the last
 * character has 2 bits that decoding ignores, and only the spelling with
 * those bits zero is read, so one digest has one spelling. Text of any other
 * shape is not a proof, and the server refuses it before it reads a secret.
 *
 * A proof is valid for 10 minutes after its time and refused when its time
 * is more than 5 minutes ahead of the server's clock. The tracker sends it
 * seconds after the page view, and the backend makes a new one for each
 * page, so a longer window would only help a replay. It has no nonce and is
 * bound to nothing about the browser, so within that window a proof that
 * leaks (from the page's HTML, a cache, a saved page) links any number of the
 * holder's own sessions to that user. See "`identify` has to be proven" in
 * docs/architecture.md.
 *
 * Checked on 2026-12-09 by running them on Node 26.14.0, `node:crypto` has
 * `createHmac` and `timingSafeEqual`, and `timingSafeEqual` throws on two
 * buffers of different lengths, so the server checks the length first.
 */

export const IDENTIFY_PROOF_CONTEXT = "molted-metrics identify proof v1";
const VERSION = "v1";
/** How long a proof is valid after the time in it, 10 minutes (review of #83). */
export const IDENTIFY_PROOF_VALID_MS = 10 * 60 * 1000;
/** How far ahead of the server's clock the time of a proof may be, for clocks that drift. */
export const IDENTIFY_PROOF_AHEAD_MS = 5 * 60 * 1000;
/** How long the previous secret still checks a proof after a rotation. */
export const IDENTIFY_PREVIOUS_SECRET_MS = 24 * 60 * 60 * 1000;
/** The bytes of a digest, SHA-256's 32. */
export const IDENTIFY_DIGEST_BYTES = 32;
/** The longest proof the event takes. A real one is 57 characters. */
export const MAX_IDENTIFY_PROOF_LENGTH = 128;

/**
 * The one spelling of a proof. The last of the digest's 43 characters is one
 * whose 2 low bits are zero, so no other spelling decodes to the same bytes.
 */
const PROOF = /^v1\.(0|[1-9]\d{0,11})\.([A-Za-z0-9_-]{42}[AEIMQUYcgkosw048])$/;

/** The digest of a proof. Every argument is text the caller holds. */
export function identifyProofDigest(
	secret: string,
	siteKey: string,
	userId: string,
	seconds: number,
): Buffer {
	const hmac = createHmac("sha256", Buffer.from(secret, "utf8"));
	for (const part of [
		IDENTIFY_PROOF_CONTEXT,
		siteKey,
		userId,
		String(seconds),
	]) {
		const bytes = Buffer.from(part, "utf8");
		const length = Buffer.alloc(4);
		length.writeUInt32BE(bytes.length);
		hmac.update(length);
		hmac.update(bytes);
	}
	return hmac.digest();
}

/** The proof for one user id on one site, made at `at`. */
export function identifyProof(
	secret: string,
	siteKey: string,
	userId: string,
	at: Date,
): string {
	const seconds = Math.floor(at.getTime() / 1000);
	const digest = identifyProofDigest(secret, siteKey, userId, seconds);
	return `${VERSION}.${seconds}.${digest.toString("base64url")}`;
}

/**
 * The time and the digest of a proof, or null when the text is not one. A
 * digest that parses is 32 bytes. The comparison checks the length again.
 */
export function parseIdentifyProof(
	text: string,
): { seconds: number; digest: Buffer } | null {
	const match = PROOF.exec(text);
	if (match === null) return null;
	return {
		seconds: Number(match[1]),
		digest: Buffer.from(match[2] as string, "base64url"),
	};
}
