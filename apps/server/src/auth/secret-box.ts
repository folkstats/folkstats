import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Secrets the server must read back, kept encrypted (#55). The first is the
 * identify secret of a site, which #83 verifies HMACs with, so it cannot be
 * a hash. The key is METRICS_ENCRYPTION_KEY, 32 bytes written as 64 lower
 * case hex characters, which the environment check requires. This is the
 * first code that reads it.
 *
 * AES-256-GCM from Node's own `crypto`, with a fresh 12 byte nonce from the
 * system's random source for each value and a 16 byte tag. The context, the
 * site's id, is additional authenticated data, so a value copied to another
 * site's row does not open. Checked on 2026-12-08 against the Node 26.14.0
 * documentation (nodejs.org/docs/latest-v26.x/api/crypto.html), a decipher
 * refuses a tag whose length does not match `authTagLength`, and since
 * v26.0.0 a GCM tag other than 128 bits is refused unless that length is set.
 * Both sides set it to 16 here.
 *
 * `keyVersion` names the environment key a value was sealed under. Today
 * there is one, version 1. A later change of the key can seal new values
 * under version 2 and still open the old ones.
 */

const ALGORITHM = "aes-256-gcm";
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_VERSION = 1;
const KEY_HEX = /^[0-9a-f]{64}$/;

export const IDENTIFY_SECRET_PREFIX = "mmis_";

/** A new identify secret, 32 random bytes in base64url after `mmis_`. */
export function newIdentifySecret(): string {
	return `${IDENTIFY_SECRET_PREFIX}${randomBytes(32).toString("base64url")}`;
}

export interface Sealed {
	ciphertext: Buffer;
	nonce: Buffer;
	tag: Buffer;
	keyVersion: number;
}

export interface SecretBox {
	seal(text: string, context: string): Sealed;
	/** The text, or null when the key, the context or any stored byte is wrong. */
	open(sealed: Sealed, context: string): string | null;
}

export function createSecretBox(keyHex: string): SecretBox {
	// The message names the variable and never the value.
	if (!KEY_HEX.test(keyHex)) {
		throw new Error(
			"METRICS_ENCRYPTION_KEY must be 64 lower case hexadecimal characters.",
		);
	}
	const key = Buffer.from(keyHex, "hex");
	return {
		seal(text, context) {
			const nonce = randomBytes(NONCE_BYTES);
			const cipher = createCipheriv(ALGORITHM, key, nonce, {
				authTagLength: TAG_BYTES,
			});
			cipher.setAAD(Buffer.from(context, "utf8"));
			const ciphertext = Buffer.concat([
				cipher.update(text, "utf8"),
				cipher.final(),
			]);
			return {
				ciphertext,
				nonce,
				tag: cipher.getAuthTag(),
				keyVersion: KEY_VERSION,
			};
		},
		open(sealed, context) {
			if (sealed.keyVersion !== KEY_VERSION) return null;
			if (sealed.nonce.length !== NONCE_BYTES) return null;
			if (sealed.tag.length !== TAG_BYTES) return null;
			try {
				const decipher = createDecipheriv(ALGORITHM, key, sealed.nonce, {
					authTagLength: TAG_BYTES,
				});
				decipher.setAAD(Buffer.from(context, "utf8"));
				decipher.setAuthTag(sealed.tag);
				return Buffer.concat([
					decipher.update(sealed.ciphertext),
					decipher.final(),
				]).toString("utf8");
			} catch {
				return null;
			}
		},
	};
}
