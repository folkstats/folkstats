import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { runOwnerReset } from "./reset.js";

/**
 * What the reset command refuses before it touches a database. The database
 * work is in reset.itest.ts.
 */
async function run(argv: string[], env: Record<string, string | undefined>) {
	const out: string[] = [];
	const err: string[] = [];
	const code = await runOwnerReset(argv, env, {
		out: (line) => out.push(line),
		err: (line) => err.push(line),
	});
	return { code, all: [...out, ...err].join("\n"), out, err };
}

const password = () => randomBytes(12).toString("base64url");
// A connection string to a port nothing listens on. Never opened by these tests.
const url = () =>
	`postgres://u:${randomBytes(6).toString("hex")}@127.0.0.1:9/metrics_test`;

describe("the owner password reset command", () => {
	it("needs METRICS_OWNER_PASSWORD and never takes the password from an argument", async () => {
		const secret = password();
		const res = await run([secret], { METRICS_DATABASE_URL: url() });
		expect(res.code).toBe(2);
		expect(res.all).toContain("takes no arguments");
		expect(res.all).not.toContain(secret);
		const missing = await run([], { METRICS_DATABASE_URL: url() });
		expect(missing.code).toBe(2);
		expect(missing.all).toContain("METRICS_OWNER_PASSWORD is missing");
	});

	it("refuses a password shorter than 12 characters and never prints it", async () => {
		const short = randomBytes(4).toString("hex").slice(0, 11);
		const res = await run([], {
			METRICS_DATABASE_URL: url(),
			METRICS_OWNER_PASSWORD: short,
		});
		expect(res.code).toBe(2);
		expect(res.all).toContain("at least 12 characters");
		expect(res.all).not.toContain(short);
	});

	it("refuses a password with fewer than 12 characters that are not white space (#164)", async () => {
		for (const blank of [" ".repeat(30), `${"\t".repeat(20)}abcdefghijk`]) {
			const res = await run([], {
				METRICS_DATABASE_URL: url(),
				METRICS_OWNER_PASSWORD: blank,
			});
			expect(res.code, JSON.stringify(blank)).toBe(2);
			expect(res.all).toContain(
				"at least 12 characters that are not white space",
			);
		}
	});

	it("needs METRICS_DATABASE_URL and never prints it", async () => {
		const missing = await run([], { METRICS_OWNER_PASSWORD: password() });
		expect(missing.code).toBe(2);
		expect(missing.all).toContain("METRICS_DATABASE_URL is missing");
		const bad = `mysql://u:${randomBytes(6).toString("hex")}@h/db`;
		const malformed = await run([], {
			METRICS_DATABASE_URL: bad,
			METRICS_OWNER_PASSWORD: password(),
		});
		expect(malformed.code).toBe(2);
		expect(malformed.all).toContain("METRICS_DATABASE_URL is malformed");
		expect(malformed.all).not.toContain(bad);
	});

	it("says it could not reach the database by class and code only", async () => {
		const address = url();
		const secret = password();
		const res = await run([], {
			METRICS_DATABASE_URL: address,
			METRICS_OWNER_PASSWORD: secret,
		});
		expect(res.code).toBe(1);
		expect(res.all).toContain("could not reach the database");
		expect(res.all).not.toContain(address);
		expect(res.all).not.toContain(secret);
		expect(res.all).not.toContain("127.0.0.1");
	});
});
