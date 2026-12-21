import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ARGON2_PARAMETERS, hashPassword, verifyPassword } from "./password.js";

// Built at run time. A literal that looks like a password would trip the secret scan.
const secret = () => randomBytes(12).toString("base64url");

describe("the owner's password hash", () => {
	it("uses argon2id with the OWASP parameters of 2026-12-08", () => {
		// m=19456 KiB, t=2, p=1 is one of the minimum configurations of the
		// OWASP Password Storage Cheat Sheet, read on 2026-12-08.
		expect(ARGON2_PARAMETERS).toEqual({
			memory: 19_456,
			passes: 2,
			parallelism: 1,
			tagLength: 32,
			saltLength: 16,
		});
	});

	it("writes a PHC string that holds no part of the password", async () => {
		const password = secret();
		const hash = await hashPassword(password);
		expect(hash).toMatch(
			/^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/,
		);
		expect(hash).not.toContain(password);
	});

	it("salts each hash, so one password gives two different hashes", async () => {
		const password = secret();
		expect(await hashPassword(password)).not.toBe(await hashPassword(password));
	});

	it("accepts the password and refuses any other", async () => {
		const password = secret();
		const hash = await hashPassword(password);
		expect(await verifyPassword(password, hash)).toBe(true);
		expect(await verifyPassword(`${password}x`, hash)).toBe(false);
		expect(await verifyPassword(password.slice(1), hash)).toBe(false);
		expect(await verifyPassword("", hash)).toBe(false);
	});

	it("refuses a stored hash it cannot read, and never throws", async () => {
		const password = secret();
		const hash = await hashPassword(password);
		for (const broken of [
			"",
			"plain",
			hash.replace("argon2id", "argon2i"),
			hash.replace("v=19", "v=16"),
			hash.replace("m=19456", "m=8"),
			hash.replace("t=2", "t=0"),
			hash.replace("p=1", "p=99999999"),
			hash.slice(0, -4),
			`${hash}$extra`,
		]) {
			expect(await verifyPassword(password, broken), broken).toBe(false);
		}
	});

	it("checks a hash made with other parameters by the parameters it holds", async () => {
		const password = secret();
		const hash = await hashPassword(password, {
			memory: 8_192,
			passes: 3,
			parallelism: 1,
			tagLength: 32,
			saltLength: 16,
		});
		expect(hash).toContain("$m=8192,t=3,p=1$");
		expect(await verifyPassword(password, hash)).toBe(true);
	});
});
