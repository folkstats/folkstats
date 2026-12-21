import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { createKeyUseWriter } from "../auth/key-use.js";
import { hashApiKey, newApiKey } from "../auth/keys.js";
import { createSecretBox, newIdentifySecret } from "../auth/secret-box.js";
import { runMigrations } from "../db/migrate.js";
import {
	captureLogger,
	get,
	ownerSession,
	serveApp,
	testEncryptionKey,
	testOptions,
} from "../test-helpers.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { PgEventStore } from "./pg-event-store.js";
import { PgKeyStore } from "./pg-key-store.js";
import { PgOwnerStore } from "./pg-owner-store.js";
import { PgSiteStore } from "./pg-site-store.js";
import type { Site } from "./site-store.js";

/**
 * API keys and identify secrets in Postgres (#55), and the flow over HTTP on
 * a real database. Every key and secret is made at run time.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");
const keys = () => new PgKeyStore(scratch().pool);
const sites = () => new PgSiteStore(scratch().pool);

let a: Site;
let b: Site;

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
});
beforeEach(async () => {
	await scratch().pool.query("delete from api_keys");
	await scratch().pool.query("delete from site_identify_secrets");
	await scratch().pool.query("delete from events");
	await scratch().pool.query("delete from sites");
	const base = { timeZone: "UTC", baseCurrency: "USD", settings: {} };
	a = await sites().create({
		...base,
		settings: { analytics_mode: "extended" },
		slug: "keys-a",
		name: "A",
		hostnames: ["keys-a.example.test"],
	});
	b = await sites().create({
		...base,
		slug: "keys-b",
		name: "B",
		hostnames: ["keys-b.example.test"],
	});
});

const newKey = (siteId: string | null = null) => {
	const made = newApiKey();
	return {
		made,
		input: {
			id: made.id,
			name: "Backend",
			keyHash: hashApiKey(made.key),
			scopes: ["read" as const],
			siteId,
			createdByKeyId: null as string | null,
		},
	};
};

describe("the api_keys table", () => {
	it("has no column for the key or its secret, and holds a 32 byte hash", async () => {
		const columns = await scratch().pool.query(
			"select column_name from information_schema.columns where table_name = 'api_keys' order by ordinal_position",
		);
		expect(columns.rows.map((r) => r.column_name)).toEqual([
			"id",
			"name",
			"key_hash",
			"scopes",
			"site_id",
			"created_by_key_id",
			"created_at",
			"last_used_at",
			"revoked_at",
		]);
		const { made, input } = newKey();
		await keys().createKey(input, new Date());
		const dump = JSON.stringify(
			(await scratch().pool.query("select * from api_keys")).rows,
		);
		expect(dump).not.toContain(made.key);
		expect(dump).not.toContain(made.secret);
		const stored = await keys().findKey(made.id);
		expect(stored?.keyHash.equals(hashApiKey(made.key))).toBe(true);
	});

	it("refuses an unknown scope, no scope, a short hash and an id of another shape", async () => {
		const { input } = newKey();
		const insert = (over: Record<string, unknown>) =>
			scratch().pool.query(
				"insert into api_keys (id, name, key_hash, scopes) values ($1, $2, $3, $4)",
				[
					over.id ?? input.id,
					"x",
					over.keyHash ?? input.keyHash,
					over.scopes ?? ["read"],
				],
			);
		await expect(insert({ scopes: ["admin"] })).rejects.toMatchObject({
			code: "23514",
		});
		await expect(insert({ scopes: [] })).rejects.toMatchObject({
			code: "23514",
		});
		await expect(insert({ keyHash: Buffer.alloc(16) })).rejects.toMatchObject({
			code: "23514",
		});
		await expect(insert({ id: "ABCDEFGHIJKL" })).rejects.toMatchObject({
			code: "23514",
		});
	});

	it("says when an id is taken", async () => {
		const { input } = newKey();
		await keys().createKey(input, new Date());
		await expect(
			keys().createKey(
				{ ...input, keyHash: hashApiKey(newApiKey().key) },
				new Date(),
			),
		).rejects.toMatchObject({ name: "KeyIdTakenError" });
	});

	it("writes the last-used time at most once a minute", async () => {
		const { input } = newKey();
		const at = new Date("2026-12-08T10:00:00Z");
		await keys().createKey(input, at);
		await keys().markKeyUsed(input.id, at);
		await keys().markKeyUsed(input.id, new Date(at.getTime() + 30_000));
		expect((await keys().findKey(input.id))?.lastUsedAt).toEqual(at);
		const later = new Date(at.getTime() + 60_000);
		await keys().markKeyUsed(input.id, later);
		expect((await keys().findKey(input.id))?.lastUsedAt).toEqual(later);
	});

	it("lists newest first, a site's keys only when asked, and revokes once", async () => {
		const wide = newKey();
		const onA = newKey(a.id);
		const onB = newKey(b.id);
		await keys().createKey(wide.input, new Date("2026-12-08T10:00:00Z"));
		await keys().createKey(onA.input, new Date("2026-12-08T10:01:00Z"));
		await keys().createKey(onB.input, new Date("2026-12-08T10:02:00Z"));
		expect((await keys().listKeys(null)).map((k) => k.id)).toEqual([
			onB.input.id,
			onA.input.id,
			wide.input.id,
		]);
		expect((await keys().listKeys(a.id)).map((k) => k.id)).toEqual([
			onA.input.id,
		]);
		expect(await keys().revokeKey("zzzzzzzzzzzz", new Date())).toBeNull();
		const first = new Date("2026-12-08T11:00:00Z");
		const once = await keys().revokeKey(onA.input.id, first);
		expect(once?.key.revokedAt).toEqual(first);
		expect(once?.revoked).toBe(1);
		const again = await keys().revokeKey(onA.input.id, new Date());
		expect(again?.key.revokedAt).toEqual(first);
		expect(again?.revoked).toBe(0);
	});

	it("revokes every key a key made, and every key those made, from the top and from the middle", async () => {
		const make = async (by: string | null) => {
			const key = newKey();
			await keys().createKey({ ...key.input, createdByKeyId: by }, new Date());
			return key.input.id;
		};
		const top = await make(null);
		const middle = await make(top);
		const bottom = await make(middle);
		const side = await make(top);
		const other = await make(null);
		expect((await keys().findKey(middle))?.createdByKeyId).toBe(top);
		const fromMiddle = await keys().revokeKey(middle, new Date());
		expect(fromMiddle?.revoked).toBe(2);
		const live = async () =>
			(await keys().listKeys(null))
				.filter((k) => k.revokedAt === null)
				.map((k) => k.id)
				.sort();
		expect(await live()).toEqual([top, side, other].sort());
		const fromTop = await keys().revokeKey(top, new Date());
		expect(fromTop?.revoked).toBe(2);
		expect(await live()).toEqual([other]);
		expect(bottom).not.toBe(other);
	});

	it("refuses to store a key made by a revoked key", async () => {
		const maker = newKey();
		await keys().createKey(maker.input, new Date());
		await keys().revokeKey(maker.input.id, new Date());
		const child = newKey();
		await expect(
			keys().createKey(
				{ ...child.input, createdByKeyId: maker.input.id },
				new Date(),
			),
		).rejects.toMatchObject({ name: "KeyCreatorRevokedError" });
		expect(await keys().findKey(child.input.id)).toBeNull();
	});

	it("makes a key that a key is making while it is revoked wait, so the revoke takes it too or the make is refused", async () => {
		const maker = newKey();
		await keys().createKey(maker.input, new Date());
		// The make holds its lock on the maker, and the revoke starts meanwhile.
		const client = await scratch().pool.connect();
		const child = newKey();
		try {
			await client.query("begin");
			await client.query(
				"select 1 from api_keys where id = $1 and revoked_at is null for share",
				[maker.input.id],
			);
			await client.query(
				"insert into api_keys (id, name, key_hash, scopes, created_by_key_id) values ($1, 'child', $2, $3, $4)",
				[child.input.id, child.input.keyHash, ["read"], maker.input.id],
			);
			const revoking = keys().revokeKey(maker.input.id, new Date());
			await new Promise((resolve) => setTimeout(resolve, 100));
			await client.query("commit");
			const result = await revoking;
			expect(result?.revoked).toBe(2);
		} finally {
			client.release();
		}
		expect((await keys().findKey(child.input.id))?.revokedAt).not.toBeNull();
	});

	it("goes with its site, and so does the site's identify secret", async () => {
		const onA = newKey(a.id);
		await keys().createKey(onA.input, new Date());
		const box = createSecretBox(testEncryptionKey());
		await keys().setIdentifySecret(
			a.id,
			box.seal(newIdentifySecret(), a.id),
			new Date(),
		);
		await scratch().pool.query("delete from sites where id = $1", [a.id]);
		expect(await keys().findKey(onA.input.id)).toBeNull();
		expect(await keys().getIdentifySecret(a.id)).toBeNull();
	});
});

describe("the identify secret in Postgres", () => {
	it("is stored sealed, opens after a restart with the same environment key, and rotates", async () => {
		const envKey = testEncryptionKey();
		const secret = newIdentifySecret();
		const first = await keys().setIdentifySecret(
			a.id,
			createSecretBox(envKey).seal(secret, a.id),
			new Date("2026-12-08T10:00:00Z"),
		);
		expect(first.replaced).toBe(false);
		expect(first.previousUntil).toBeNull();
		const dump = JSON.stringify(
			(await scratch().pool.query("select * from site_identify_secrets")).rows,
		);
		expect(dump).not.toContain(secret);
		expect(dump).not.toContain(secret.slice(5));
		// A new store and a new box, as after a restart, with the same key.
		const stored = await new PgKeyStore(scratch().pool).getIdentifySecret(a.id);
		if (stored === null) throw new Error("not stored");
		expect(createSecretBox(envKey).open(stored, a.id)).toBe(secret);
		expect(createSecretBox(testEncryptionKey()).open(stored, a.id)).toBeNull();
		const next = newIdentifySecret();
		const second = await keys().setIdentifySecret(
			a.id,
			createSecretBox(envKey).seal(next, a.id),
			new Date("2026-12-08T11:00:00Z"),
		);
		expect(second).toEqual({
			rotatedAt: new Date("2026-12-08T11:00:00Z"),
			replaced: true,
			previousUntil: new Date("2026-12-09T11:00:00Z"),
		});
		const now = await keys().getIdentifySecret(a.id);
		if (now === null) throw new Error("not stored");
		expect(createSecretBox(envKey).open(now, a.id)).toBe(next);
		const rows = await scratch().pool.query(
			"select count(*)::int as n from site_identify_secrets",
		);
		expect(rows.rows[0].n).toBe(1);
	});
});

describe("the previous identify secret (#83)", () => {
	it("keeps the secret a rotation replaced, sealed, for 24 hours, and only the last one", async () => {
		const envKey = testEncryptionKey();
		const box = createSecretBox(envKey);
		const [one, two, three] = [
			newIdentifySecret(),
			newIdentifySecret(),
			newIdentifySecret(),
		];
		await keys().setIdentifySecret(
			a.id,
			box.seal(one, a.id),
			new Date("2026-12-08T10:00:00Z"),
		);
		const fresh = await keys().getIdentifySecret(a.id);
		expect(fresh?.previous).toBeNull();
		await keys().setIdentifySecret(
			a.id,
			box.seal(two, a.id),
			new Date("2026-12-08T11:00:00Z"),
		);
		const once = await keys().getIdentifySecret(a.id);
		if (once?.previous == null) throw new Error("no previous secret");
		expect(box.open(once, a.id)).toBe(two);
		expect(box.open(once.previous, a.id)).toBe(one);
		expect(once.previous.until).toEqual(new Date("2026-12-09T11:00:00Z"));
		await keys().setIdentifySecret(
			a.id,
			box.seal(three, a.id),
			new Date("2026-12-08T12:00:00Z"),
		);
		const twice = await keys().getIdentifySecret(a.id);
		if (twice?.previous == null) throw new Error("no previous secret");
		expect(box.open(twice, a.id)).toBe(three);
		expect(box.open(twice.previous, a.id)).toBe(two);
		expect(twice.previous.until).toEqual(new Date("2026-12-09T12:00:00Z"));
		const dump = JSON.stringify(
			(await scratch().pool.query("select * from site_identify_secrets")).rows,
		);
		for (const secret of [one, two, three]) {
			expect(dump).not.toContain(secret.slice(5));
		}
		// A sealed value is opened with its own site only.
		expect(box.open(twice.previous, b.id)).toBeNull();
	});

	it("refuses a row with part of a previous secret", async () => {
		await keys().setIdentifySecret(
			a.id,
			createSecretBox(testEncryptionKey()).seal(newIdentifySecret(), a.id),
			new Date(),
		);
		await expect(
			scratch().pool.query(
				"update site_identify_secrets set previous_until = now() where site_id = $1",
				[a.id],
			),
		).rejects.toThrow();
	});

	it("drops the previous secret at once on a rotation that asks, and clears a dead one when it is read (review of #83)", async () => {
		const box = createSecretBox(testEncryptionKey());
		const at = (text: string) => new Date(text);
		await keys().setIdentifySecret(
			a.id,
			box.seal(newIdentifySecret(), a.id),
			at("2026-12-08T10:00:00Z"),
		);
		await keys().setIdentifySecret(
			a.id,
			box.seal(newIdentifySecret(), a.id),
			at("2026-12-08T11:00:00Z"),
		);
		const dropped = await keys().setIdentifySecret(
			a.id,
			box.seal(newIdentifySecret(), a.id),
			at("2026-12-08T12:00:00Z"),
			{ previous: "drop" },
		);
		expect(dropped).toMatchObject({ replaced: true, previousUntil: null });
		const columns = async () =>
			(
				await scratch().pool.query(
					`select previous_ciphertext, previous_nonce, previous_tag, previous_key_version, previous_until
					from site_identify_secrets where site_id = $1`,
					[a.id],
				)
			).rows[0];
		expect(await columns()).toEqual({
			previous_ciphertext: null,
			previous_nonce: null,
			previous_tag: null,
			previous_key_version: null,
			previous_until: null,
		});
		// Kept by a rotation, it is read while it checks a proof, and cleared
		// from the row by the first read after its end.
		await keys().setIdentifySecret(
			a.id,
			box.seal(newIdentifySecret(), a.id),
			at("2026-12-08T13:00:00Z"),
		);
		const within = await keys().getIdentifySecret(
			a.id,
			at("2026-12-09T12:59:59Z"),
		);
		expect(within?.previous).not.toBeNull();
		expect((await columns()).previous_ciphertext).not.toBeNull();
		const over = await keys().getIdentifySecret(
			a.id,
			at("2026-12-09T13:00:00Z"),
		);
		expect(over?.previous).toBeNull();
		expect(await columns()).toEqual({
			previous_ciphertext: null,
			previous_nonce: null,
			previous_tag: null,
			previous_key_version: null,
			previous_until: null,
		});
		// The current secret is untouched.
		expect(over?.ciphertext.length).toBeGreaterThan(0);
	});
});

describe("keys over HTTP on a real database", () => {
	it("makes a key, reads with it, refuses a write and another site, and refuses it once revoked", async () => {
		const owners = new PgOwnerStore(scratch().pool);
		await scratch().pool.query("delete from owner");
		const session = await ownerSession(owners);
		const pool = scratch().pool;
		const writer = new PgEventStore(pool);
		const at = new Date(Date.now() - 3_600_000);
		const pageview = (site: Site) => ({
			siteId: site.id,
			type: "pageview" as const,
			name: null,
			receivedAt: at,
			properties: {},
			hostname: site.hostnames[0] ?? null,
			path: "/",
			params: {},
			hasClickId: false,
			visitorId: randomBytes(16),
		});
		await writer.insertBatch([pageview(a), pageview(b), pageview(b)]);
		// A key's last use is written beside the request and not awaited by it
		// (#165). The test holds the writer, so it can wait for the write (#298).
		const keyStore = keys();
		const keyUses = createKeyUseWriter({
			keys: keyStore,
			logger: captureLogger().logger,
		});
		const served = await serveApp(
			createApp(
				testOptions({
					dashboardOrigin: "http://127.0.0.1:9",
					owners,
					sites: sites(),
					keys: keyStore,
					store: writer,
					keyUses,
				}),
			),
		);
		try {
			const call = (
				method: string,
				path: string,
				headers: Record<string, string>,
				body?: unknown,
			) =>
				get(served.port, path, {
					method,
					headers: { "content-type": "application/json", ...headers },
					...(body === undefined ? {} : { body: JSON.stringify(body) }),
				});
			const created = await call("POST", "/v1/keys", session.headers, {
				name: "Agent for A",
				scopes: ["read"],
				site_id: a.id,
			});
			expect(created.status, created.body.toString()).toBe(201);
			const made = JSON.parse(created.body.toString());
			const auth = { authorization: `Bearer ${made.key}` };
			const summary = await call("GET", "/v1/sites/summary", auth);
			expect(summary.status).toBe(200);
			const body = JSON.parse(summary.body.toString());
			expect(body.sites.map((s: { id: string }) => s.id)).toEqual([a.id]);
			expect(body.totals.pageviews).toBe(1);
			expect((await call("GET", `/v1/sites/${b.id}`, auth)).status).toBe(404);
			expect(
				(await call("PATCH", `/v1/sites/${a.id}`, auth, { name: "Taken" }))
					.status,
			).toBe(403);
			await keyUses.drain();
			const listed = await call("GET", "/v1/keys", session.headers);
			const listedText = listed.body.toString();
			expect(listedText).not.toContain(made.key);
			expect(listedText).not.toContain(hashApiKey(made.key).toString("hex"));
			expect(JSON.parse(listedText).keys[0].last_used_at).not.toBeNull();
			const dump = JSON.stringify(
				(await scratch().pool.query("select * from api_keys")).rows,
			);
			expect(dump).not.toContain(made.key);
			const revoked = await call(
				"DELETE",
				`/v1/keys/${made.id}`,
				session.headers,
			);
			expect(revoked.status).toBe(200);
			expect((await call("GET", "/v1/sites/summary", auth)).status).toBe(401);
			const secret = await call(
				"POST",
				`/v1/sites/${a.id}/identify-secret`,
				session.headers,
			);
			expect(secret.status).toBe(200);
			const shown = JSON.parse(secret.body.toString()).secret as string;
			const secrets = JSON.stringify(
				(await scratch().pool.query("select * from site_identify_secrets"))
					.rows,
			);
			expect(secrets).not.toContain(shown);
		} finally {
			await served.close();
		}
	});
});
