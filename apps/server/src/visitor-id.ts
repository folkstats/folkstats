import { createHmac } from "node:crypto";

/**
 * The visitor id (#37). HMAC with SHA-256, from Node's own `crypto`, keyed
 * with the day's random salt. The message is the site, the address and the
 * user agent, each with its length in front (four bytes, big endian), so two
 * different triples can never be the same bytes. The digest is cut to 16
 * bytes, which is the id.
 *
 * The site is in the message, so one person on two sites has two unrelated
 * ids. The id is for counting. It is not an identity: two people behind one
 * network on one browser version share it for the day, and nothing may be
 * joined on it alone (see "Identity" in docs/architecture.md).
 *
 * The address and the agent are arguments of this function and nowhere else.
 */
export const VISITOR_ID_BYTES = 16;

export function visitorHash(
	salt: Buffer,
	siteId: string,
	address: string,
	userAgent: string,
): Buffer {
	const hmac = createHmac("sha256", salt);
	for (const part of [siteId, address, userAgent]) {
		const bytes = Buffer.from(part, "utf8");
		const length = Buffer.alloc(4);
		length.writeUInt32BE(bytes.length);
		hmac.update(length);
		hmac.update(bytes);
	}
	return hmac.digest().subarray(0, VISITOR_ID_BYTES);
}
