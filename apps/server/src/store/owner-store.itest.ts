import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { hashPassword } from "../auth/password.js";
import { hashToken, newToken } from "../auth/tokens.js";
import { runMigrations } from "../db/migrate.js";
import { get, serveApp, testOptions } from "../test-helpers.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { PgOwnerStore } from "./pg-owner-store.js";
import { PgSiteStore } from "./pg-site-store.js";

/**
 * The owner and the sessions in Postgres (#47), and the whole flow over HTTP
 * on a real database: claim, sign-in, a write, sign-out and the replay.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");
const store = () => new PgOwnerStore(scratch().pool);
const DAY = 86_400_000;

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
});
beforeEach(async () => {
	await scratch().pool.query("delete from owner");
});

const session = (expiresAt: Date) => ({
	tokenHash: hashToken(newToken()),
	csrfToken: newToken(),
	expiresAt,
});

describe("the owner table", () => {
	it("holds one owner at most, and a second insert of any id is refused", async () => {
		const owners = store();
		const hash = await hashPassword(newToken());
		expect(
			await owners.createOwner({ email: "a@example.test", passwordHash: hash }),
		).toBe(true);
		expect(
			await owners.createOwner({ email: "b@example.test", passwordHash: hash }),
		).toBe(false);
		await expect(
			scratch().pool.query(
				"insert into owner (id, email, password_hash) values (2, 'c@example.test', $1)",
				[hash],
			),
		).rejects.toMatchObject({ code: "23514" });
		expect((await owners.getOwner())?.email).toBe("a@example.test");
	});

	it("lets only one of many claims at the same moment make the owner", async () => {
		const owners = store();
		const hash = await hashPassword(newToken());
		const made = await Promise.all(
			Array.from({ length: 6 }, (_, i) =>
				owners.createOwner({ email: `o${i}@example.test`, passwordHash: hash }),
			),
		);
		expect(made.filter(Boolean)).toHaveLength(1);
	});

	it("refuses an email in upper case and a password that is not an argon2id hash", async () => {
		await expect(
			scratch().pool.query(
				"insert into owner (email, password_hash) values ('A@example.test', '$argon2id$x')",
			),
		).rejects.toMatchObject({ code: "23514" });
		await expect(
			scratch().pool.query(
				"insert into owner (email, password_hash) values ('a@example.test', 'plain text')",
			),
		).rejects.toMatchObject({ code: "23514" });
	});
});

describe("the sessions", () => {
	async function withOwner() {
		const owners = store();
		await owners.createOwner({
			email: "owner@example.test",
			passwordHash: await hashPassword(newToken()),
		});
		return owners;
	}

	it("are found by the hash of the token until they expire, and hold no token", async () => {
		const owners = await withOwner();
		const now = new Date();
		const live = session(new Date(now.getTime() + DAY));
		await owners.createSession(live, now);
		const found = await owners.findSession(live.tokenHash, now);
		expect(found?.csrfToken).toBe(live.csrfToken);
		expect(found?.email).toBe("owner@example.test");
		expect(
			await owners.findSession(live.tokenHash, new Date(now.getTime() + DAY)),
		).toBeNull();
		expect(await owners.findSession(hashToken(newToken()), now)).toBeNull();
		const columns = await scratch().pool.query(
			"select column_name from information_schema.columns where table_name = 'owner_sessions' order by ordinal_position",
		);
		expect(columns.rows.map((row) => row.column_name)).toEqual([
			"token_hash",
			"owner_id",
			"csrf_token",
			"created_at",
			"last_seen_at",
			"expires_at",
		]);
	});

	it("removes the expired ones when a new one is made", async () => {
		const owners = await withOwner();
		const now = new Date();
		await owners.createSession(session(new Date(now.getTime() - 1)), now);
		await owners.createSession(session(new Date(now.getTime() + DAY)), now);
		const count = await scratch().pool.query(
			"select count(*)::int as n from owner_sessions",
		);
		expect(count.rows[0].n).toBe(1);
	});

	it("marks the last use at most once a minute", async () => {
		const owners = await withOwner();
		const now = new Date("2026-12-08T12:00:00Z");
		const one = session(new Date(now.getTime() + DAY));
		await owners.createSession(one, now);
		const seen = async () =>
			(
				await scratch().pool.query(
					"select last_seen_at from owner_sessions where token_hash = $1",
					[one.tokenHash],
				)
			).rows[0].last_seen_at.toISOString();
		await owners.findSession(one.tokenHash, new Date(now.getTime() + 30_000));
		expect(await seen()).toBe("2026-12-08T12:00:00.000Z");
		await owners.findSession(one.tokenHash, new Date(now.getTime() + 60_000));
		expect(await seen()).toBe("2026-12-08T12:01:00.000Z");
	});

	it("go with the owner, and a reset removes every one", async () => {
		const owners = await withOwner();
		const now = new Date();
		for (let i = 0; i < 3; i++) {
			await owners.createSession(session(new Date(now.getTime() + DAY)), now);
		}
		expect(await owners.resetPassword(await hashPassword(newToken()))).toEqual({
			sessions: 3,
		});
		await owners.createSession(session(new Date(now.getTime() + DAY)), now);
		await scratch().pool.query("delete from owner");
		const count = await scratch().pool.query(
			"select count(*)::int as n from owner_sessions",
		);
		expect(count.rows[0].n).toBe(0);
		expect(
			await owners.resetPassword(await hashPassword(newToken())),
		).toBeNull();
	});
});

describe("the flow over HTTP on a real database", () => {
	it("claims, signs in, writes with the CSRF token, signs out and refuses the replayed cookie", async () => {
		const token = randomBytes(24).toString("base64url");
		const served = await serveApp(
			createApp(
				testOptions({
					dashboardOrigin: "http://127.0.0.1:9",
					owners: store(),
					sites: new PgSiteStore(scratch().pool),
					bootstrapToken: token,
				}),
			),
		);
		try {
			const json = (
				method: string,
				path: string,
				body?: unknown,
				headers: Record<string, string> = {},
			) =>
				get(served.port, path, {
					method,
					headers: { "content-type": "application/json", ...headers },
					...(body === undefined ? {} : { body: JSON.stringify(body) }),
				});
			const owner = {
				email: "flow@example.test",
				password: randomBytes(16).toString("base64url"),
			};
			expect((await json("GET", "/v1/sites")).status).toBe(401);
			expect(
				(await json("POST", "/v1/claim", { token, ...owner })).status,
			).toBe(204);
			expect(
				(await json("POST", "/v1/claim", { token, ...owner })).status,
			).toBe(404);
			const signIn = await json("POST", "/v1/auth/sign-in", owner);
			expect(signIn.status).toBe(200);
			const cookie =
				(signIn.headers["set-cookie"]?.[0] ?? "").split(";")[0] ?? "";
			const csrf = JSON.parse(signIn.body.toString()).csrf_token;
			const site = {
				name: "Flow",
				slug: "flow",
				hostnames: ["flow.example.test"],
			};
			expect((await json("POST", "/v1/sites", site, { cookie })).status).toBe(
				403,
			);
			expect(
				(
					await json("POST", "/v1/sites", site, {
						cookie,
						"x-csrf-token": csrf,
					})
				).status,
			).toBe(201);
			const stored = await scratch().pool.query(
				"select token_hash, csrf_token from owner_sessions",
			);
			expect(stored.rows).toHaveLength(1);
			// The database holds the hash of the cookie's token and never the token.
			const value = cookie.slice("mm_session=".length);
			expect(stored.rows[0].token_hash).toEqual(hashToken(value));
			const dump = JSON.stringify(
				(await scratch().pool.query("select * from owner_sessions")).rows,
			);
			expect(dump).not.toContain(value);
			expect(
				(
					await json("POST", "/v1/auth/sign-out", undefined, {
						cookie,
						"x-csrf-token": csrf,
					})
				).status,
			).toBe(204);
			expect(
				(await json("GET", "/v1/sites", undefined, { cookie })).status,
			).toBe(401);
		} finally {
			await served.close();
		}
	});
});
