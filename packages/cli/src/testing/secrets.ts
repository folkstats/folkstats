import { randomBytes } from "node:crypto";

/**
 * A value shaped like an API key, made at run time. The secret scan reads
 * every commit and has no allowlist, so no test holds one as a literal.
 */
export function fakeApiKey(): string {
	const id = randomBytes(9)
		.toString("base64url")
		.toLowerCase()
		.replace(/[^a-z0-9]/g, "a")
		.slice(0, 12);
	return ["mmk", id, randomBytes(32).toString("base64url")].join("_");
}
