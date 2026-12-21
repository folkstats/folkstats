import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	createSecretBox,
	IDENTIFY_SECRET_PREFIX,
	newIdentifySecret,
} from "./secret-box.js";

/**
 * The identify secret is kept encrypted, not hashed (#55), because #83 has to
 * verify HMACs with it and so must read it back. AES-256-GCM, under
 * METRICS_ENCRYPTION_KEY, a fresh 12 byte nonce for each value, a 16 byte
 * tag, and the site's id as additional data so a value cannot be moved to
 * another site. Keys and secrets are made at run time.
 */

const envKey = () => randomBytes(32).toString("hex");
const SITE = "00000000-0000-4000-8000-00000000000a";
const OTHER = "00000000-0000-4000-8000-00000000000b";

describe("the identify secret", () => {
	it("is mmis_ and 32 random bytes in base64url, new each time", () => {
		const a = newIdentifySecret();
		expect(a.startsWith(IDENTIFY_SECRET_PREFIX)).toBe(true);
		expect(a.slice(IDENTIFY_SECRET_PREFIX.length)).toMatch(
			/^[A-Za-z0-9_-]{43}$/,
		);
		expect(newIdentifySecret()).not.toBe(a);
	});
});

describe("the secret box", () => {
	it("seals with a 12 byte nonce and a 16 byte tag, and the text is not in what it stores", () => {
		const box = createSecretBox(envKey());
		const secret = newIdentifySecret();
		const sealed = box.seal(secret, SITE);
		expect(sealed.nonce).toHaveLength(12);
		expect(sealed.tag).toHaveLength(16);
		expect(sealed.keyVersion).toBe(1);
		expect(sealed.ciphertext.toString("utf8")).not.toContain(secret);
		expect(sealed.ciphertext.toString("base64url")).not.toContain(
			secret.slice(IDENTIFY_SECRET_PREFIX.length),
		);
		expect(box.open(sealed, SITE)).toBe(secret);
	});

	it("uses a fresh nonce for each value", () => {
		const box = createSecretBox(envKey());
		const secret = newIdentifySecret();
		const a = box.seal(secret, SITE);
		const b = box.seal(secret, SITE);
		expect(a.nonce.equals(b.nonce)).toBe(false);
		expect(a.ciphertext.equals(b.ciphertext)).toBe(false);
	});

	it("opens after a restart with the same key from the environment", () => {
		const key = envKey();
		const secret = newIdentifySecret();
		const sealed = createSecretBox(key).seal(secret, SITE);
		expect(createSecretBox(key).open(sealed, SITE)).toBe(secret);
	});

	it("refuses another key, another site, and a changed ciphertext, nonce or tag", () => {
		const key = envKey();
		const box = createSecretBox(key);
		const sealed = box.seal(newIdentifySecret(), SITE);
		expect(createSecretBox(envKey()).open(sealed, SITE)).toBeNull();
		expect(box.open(sealed, OTHER)).toBeNull();
		const flip = (buffer: Buffer) => {
			const copy = Buffer.from(buffer);
			copy[0] = (copy[0] ?? 0) ^ 1;
			return copy;
		};
		expect(
			box.open({ ...sealed, ciphertext: flip(sealed.ciphertext) }, SITE),
		).toBeNull();
		expect(box.open({ ...sealed, nonce: flip(sealed.nonce) }, SITE)).toBeNull();
		expect(box.open({ ...sealed, tag: flip(sealed.tag) }, SITE)).toBeNull();
		expect(
			box.open({ ...sealed, tag: sealed.tag.subarray(0, 12) }, SITE),
		).toBeNull();
		expect(box.open({ ...sealed, keyVersion: 2 }, SITE)).toBeNull();
	});

	it("takes only a key of 32 bytes, written as 64 lower case hex characters", () => {
		expect(() => createSecretBox(randomBytes(16).toString("hex"))).toThrow();
		expect(() => createSecretBox("")).toThrow();
		expect(() =>
			createSecretBox(randomBytes(32).toString("hex").toUpperCase()),
		).toThrow();
	});
});
