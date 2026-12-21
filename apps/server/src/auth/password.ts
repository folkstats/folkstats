import { argon2, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * The owner's password is hashed with argon2id, built into Node since 24.7.0
 * as `crypto.argon2`. In the Node 26.14.0 documentation, read on 2026-12-08
 * at nodejs.org/docs/latest-v26.x/api/crypto.html, the function carries no
 * stability marker of its own, so it has the module's "Stability: 2 -
 * Stable". It prints no warning. No package is added for it.
 *
 * The parameters are one of the minimum configurations of the OWASP Password
 * Storage Cheat Sheet (the file in the OWASP CheatSheetSeries repository,
 * read on 2026-12-08): 19 MiB of memory, two passes, one lane. The hash is
 * stored as a PHC string, `$argon2id$v=19$m=..,t=..,p=..$salt$hash`, so a
 * later change of parameters still checks the hashes made before it.
 */
export const ARGON2_PARAMETERS = {
	memory: 19_456,
	passes: 2,
	parallelism: 1,
	tagLength: 32,
	saltLength: 16,
};

export type Argon2Parameters = typeof ARGON2_PARAMETERS;

/** The fewest characters a new password has that are not white space (#164). */
export const MIN_PASSWORD_CHARACTERS = 12;

/** True when a new password has enough characters that are not white space. */
export function strongEnough(password: string): boolean {
	return [...password.replace(/\s/gu, "")].length >= MIN_PASSWORD_CHARACTERS;
}

/** What a stored hash may ask for. A hash outside these bounds is refused. */
const BOUNDS = {
	memory: [7_168, 262_144],
	passes: [1, 16],
	parallelism: [1, 16],
	saltLength: [16, 64],
	tagLength: [16, 64],
} as const;

const VERSION = 19;
const PHC =
	/^\$argon2id\$v=(\d+)\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;

function derive(
	password: string,
	salt: Buffer,
	parameters: Omit<Argon2Parameters, "saltLength">,
): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		argon2(
			"argon2id",
			{
				message: password,
				nonce: salt,
				parallelism: parameters.parallelism,
				tagLength: parameters.tagLength,
				memory: parameters.memory,
				passes: parameters.passes,
			},
			(error, key) => (error ? reject(error) : resolve(key)),
		);
	});
}

const b64 = (bytes: Buffer) => bytes.toString("base64").replace(/=+$/, "");

export async function hashPassword(
	password: string,
	parameters: Argon2Parameters = ARGON2_PARAMETERS,
): Promise<string> {
	const salt = randomBytes(parameters.saltLength);
	const key = await derive(password, salt, parameters);
	return `$argon2id$v=${VERSION}$m=${parameters.memory},t=${parameters.passes},p=${parameters.parallelism}$${b64(salt)}$${b64(key)}`;
}

const within = (value: number, [low, high]: readonly [number, number]) =>
	Number.isSafeInteger(value) && value >= low && value <= high;

/**
 * True only when the password gives the stored hash. A stored hash that is
 * not one this code writes, or asks for parameters outside the bounds, is
 * refused. It never throws, and the keys are compared in constant time.
 */
export async function verifyPassword(
	password: string,
	stored: string,
): Promise<boolean> {
	const match = PHC.exec(stored);
	if (match === null) return false;
	const [, version, m, t, p, saltText, keyText] = match;
	const memory = Number(m);
	const passes = Number(t);
	const parallelism = Number(p);
	const salt = Buffer.from(saltText as string, "base64");
	const expected = Buffer.from(keyText as string, "base64");
	if (
		Number(version) !== VERSION ||
		!within(memory, BOUNDS.memory) ||
		!within(passes, BOUNDS.passes) ||
		!within(parallelism, BOUNDS.parallelism) ||
		!within(salt.length, BOUNDS.saltLength) ||
		!within(expected.length, BOUNDS.tagLength) ||
		b64(salt) !== saltText ||
		b64(expected) !== keyText
	) {
		return false;
	}
	try {
		const key = await derive(password, salt, {
			memory,
			passes,
			parallelism,
			tagLength: expected.length,
		});
		return timingSafeEqual(key, expected);
	} catch {
		return false;
	}
}
