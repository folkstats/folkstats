import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { verifyPassword } from "../auth/password.js";
import { runMigrations } from "../db/migrate.js";
import { PgOwnerStore } from "../store/pg-owner-store.js";
import { ownerSession } from "../test-helpers.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { runOwnerReset } from "./reset.js";

/**
 * The password reset command on a real database (#47). It sets a new
 * password from METRICS_OWNER_PASSWORD, deletes every session, prints a count
 * and nothing else, and sends no email. There is no code that sends email.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

async function run(env: Record<string, string>) {
	const out: string[] = [];
	const err: string[] = [];
	const code = await runOwnerReset(
		[],
		{ METRICS_DATABASE_URL: scratch().url, ...env },
		{ out: (line) => out.push(line), err: (line) => err.push(line) },
	);
	return { code, out, err, all: [...out, ...err].join("\n") };
}

describe("the owner password reset command", () => {
	it("refuses a database that is not migrated, and changes nothing", async () => {
		const res = await run({
			METRICS_OWNER_PASSWORD: randomBytes(12).toString("base64url"),
		});
		expect(res.code).toBe(1);
		expect(res.all).toContain("not migrated");
		expect(res.all).toContain("node dist/migrate.js");
	});

	describe("on a migrated database", () => {
		beforeAll(async () => {
			await runMigrations({ pool: scratch().pool, directory });
		});

		it("refuses when no owner exists yet", async () => {
			const res = await run({
				METRICS_OWNER_PASSWORD: randomBytes(12).toString("base64url"),
			});
			expect(res.code).toBe(1);
			expect(res.all).toContain("No owner exists yet");
		});

		it("sets the new password, signs every session out and prints only a count", async () => {
			const owners = new PgOwnerStore(scratch().pool);
			const first = await ownerSession(owners);
			await ownerSession(owners);
			await ownerSession(owners);
			const before = await owners.getOwner();
			const password = randomBytes(15).toString("base64url");
			const res = await run({ METRICS_OWNER_PASSWORD: password });
			expect(res.code).toBe(0);
			expect(res.out).toEqual([
				"The owner's password was changed and 3 sessions were signed out. No email was sent.",
			]);
			expect(res.err).toEqual([]);
			expect(res.all).not.toContain(password);
			expect(res.all).not.toContain(before?.email);
			expect(res.all).not.toContain(scratch().url);
			const after = await owners.getOwner();
			expect(after?.email).toBe(before?.email);
			expect(after?.passwordHash).not.toBe(before?.passwordHash);
			expect(await verifyPassword(password, after?.passwordHash ?? "")).toBe(
				true,
			);
			expect(
				await verifyPassword(first.password ?? "", after?.passwordHash ?? ""),
			).toBe(false);
			const left = await scratch().pool.query(
				"select count(*)::int as n from owner_sessions",
			);
			expect(left.rows[0].n).toBe(0);
		});
	});
});
