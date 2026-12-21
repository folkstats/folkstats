import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * The signature check of the Stripe webhook (#29). What Stripe does is in
 * "Signatures" in `docs/stripe-notes.md`, read on 2026-12-10.
 *
 * - The header is split on `,` and each entry at its first `=`. `t` and
 *   every `v1` are kept. Every other entry is ignored, including `v0`, which
 *   is never valid, and the unsigned debug entries, which must never
 *   authenticate.
 * - The HMAC-SHA256 is computed over the bytes of `t`, `.` and the body as
 *   received, keyed with the whole secret. The body is never decoded,
 *   parsed or written again first.
 * - Every `v1` is compared with every secret with `timingSafeEqual`, on two
 *   buffers of 32 bytes, and no comparison is skipped once one matches.
 * - A secret shorter than MIN_STRIPE_SECRET_CHARS never matches.
 * - Only after a match is the timestamp read. It must be within the
 *   tolerance of the clock in both directions. A tolerance of 0 or less
 *   would switch the check off, so it throws.
 *
 * A failure is one of three fixed words, and nothing from the header, the
 * body or a secret is ever returned, thrown or logged.
 */

export const STRIPE_TOLERANCE_SECONDS = 300;

/** Far longer than any header Stripe sends, and far shorter than the work it could cause. */
export const MAX_SIGNATURE_HEADER_CHARS = 8192;

/**
 * The shortest secret that can ever match. An empty HMAC key would let
 * anyone sign. A secret Stripe makes is far longer (see the notes).
 */
export const MIN_STRIPE_SECRET_CHARS = 16;

export type SignatureFailure = "bad_header" | "bad_signature" | "expired";

export interface ParsedSignatureHeader {
	/** As received, 1 to 12 digits. It is signed as text. */
	timestamp: string;
	/** Every `v1`, each 32 bytes. */
	signatures: Buffer[];
}

const TIMESTAMP = /^\d{1,12}$/;
const SIGNATURE = /^[0-9a-f]{64}$/;

/** The timestamp and every `v1`, or null for a header that has no usable pair. */
export function parseSignatureHeader(
	header: string | undefined,
): ParsedSignatureHeader | null {
	if (header === undefined || header.length > MAX_SIGNATURE_HEADER_CHARS) {
		return null;
	}
	let timestamp: string | null = null;
	let timestamps = 0;
	const signatures: Buffer[] = [];
	let unusable = false;
	for (const entry of header.split(",")) {
		const at = entry.indexOf("=");
		if (at <= 0) continue;
		const key = entry.slice(0, at);
		const value = entry.slice(at + 1);
		if (key === "t") {
			timestamps += 1;
			timestamp = value;
		} else if (key === "v1") {
			if (SIGNATURE.test(value)) signatures.push(Buffer.from(value, "hex"));
			else unusable = true;
		}
	}
	if (timestamps !== 1 || timestamp === null || !TIMESTAMP.test(timestamp)) {
		return null;
	}
	// A v1 that is not 64 hex characters is not a signature Stripe made.
	if (unusable || signatures.length === 0) return null;
	return { timestamp, signatures };
}

export interface VerifyInput {
	/** The body exactly as received. */
	body: Uint8Array;
	header: string | undefined;
	/** The site's secrets. The result says which one matched. */
	secrets: readonly string[];
	now: Date;
	toleranceSeconds?: number;
}

export type VerifyResult =
	| { ok: true; secretIndex: number }
	| { ok: false; reason: SignatureFailure };

function expectedSignature(
	secret: string,
	timestamp: string,
	body: Uint8Array,
): Buffer {
	const hmac = createHmac("sha256", Buffer.from(secret, "utf8"));
	hmac.update(Buffer.from(`${timestamp}.`, "utf8"));
	hmac.update(body);
	return hmac.digest();
}

export function verifyStripeSignature(input: VerifyInput): VerifyResult {
	const tolerance = input.toleranceSeconds ?? STRIPE_TOLERANCE_SECONDS;
	if (!(tolerance > 0)) {
		throw new Error("The tolerance of the Stripe signature must be above 0.");
	}
	const parsed = parseSignatureHeader(input.header);
	if (parsed === null) return { ok: false, reason: "bad_header" };
	let matched = -1;
	input.secrets.forEach((secret, index) => {
		const expected = expectedSignature(secret, parsed.timestamp, input.body);
		for (const given of parsed.signatures) {
			// Every pair is compared, so the time taken does not say which matched.
			// A secret that is too short is checked too, and never matches.
			if (
				timingSafeEqual(expected, given) &&
				secret.length >= MIN_STRIPE_SECRET_CHARS &&
				matched === -1
			) {
				matched = index;
			}
		}
	});
	if (matched === -1) return { ok: false, reason: "bad_signature" };
	const signedAt = Number(parsed.timestamp);
	const nowSeconds = input.now.getTime() / 1000;
	if (Math.abs(nowSeconds - signedAt) > tolerance) {
		return { ok: false, reason: "expired" };
	}
	return { ok: true, secretIndex: matched };
}
