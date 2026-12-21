import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { run } from "@folkstats/cli";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { createSecretBox, newIdentifySecret } from "../auth/secret-box.js";
import { runMigrations } from "../db/migrate.js";
import type { KeyStore } from "../store/key-store.js";
import { PgKeyStore } from "../store/pg-key-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import type { Site } from "../store/site-store.js";
import {
	captureLogger,
	get,
	serveApp,
	testEncryptionKey,
	testKey,
	testOptions,
} from "../test-helpers.js";
import { useScratchDatabase } from "../testing/scratch.js";

/**
 * The `encryption_key` check of `doctor` (#186) on a real Postgres. A secret
 * is sealed with one key and stored through the key store, the server runs
 * with another, and the check, run as the CLI runs it against the server on a
 * loopback port, fails and names the site's slug. The same for a previous
 * secret only. No sealed value is `skip`, a database that does not answer and
 * a key without `manage` are `blind`, and no key or secret is in any output.
 * Every key and secret is made at run time.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

/** The key in the server's environment. */
const serverKey = testEncryptionKey();
/** Another key, as an operator's earlier `.env` held. */
const oldKey = testEncryptionKey();

let sites: PgSiteStore;
let keys: PgKeyStore;
let home = "";
let port = 0;
let deadPort = 0;
let manageKey = "";
let readKey = "";
let siteManageKey = "";
const closers: (() => Promise<void>)[] = [];
const logs = captureLogger();
/** Every secret this file seals, to look for in every output. */
const secrets: string[] = [];
/** The nonce, tag and ciphertext of every value this file stores. */
const stored: Buffer[] = [];
/** Everything the CLI printed and the route answered. */
const outputs: string[] = [];

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	sites = new PgSiteStore(scratch().pool);
	keys = new PgKeyStore(scratch().pool);
	home = mkdtempSync(join(tmpdir(), "mm-key-check-itest-"));
	manageKey = (await testKey(keys, { scopes: ["read", "manage"] })).key;
	readKey = (await testKey(keys, { scopes: ["read"] })).key;
	const served = await serveApp(
		createApp(
			testOptions({
				dashboardOrigin: "http://127.0.0.1:9",
				sites,
				keys,
				encryptionKey: serverKey,
				logger: logs.logger,
				now: () => new Date(),
			}),
		),
		logs.logger,
	);
	port = served.port;
	closers.push(served.close);
	// A second server whose read of the identify secrets goes to a database
	// that does not answer, a closed port on loopback. The keys are still read
	// from the real one, so the request passes the gate and the read fails.
	const deadPool = new pg.Pool({
		connectionString: "postgres://nobody@127.0.0.1:1/none",
		connectionTimeoutMillis: 1_000,
	});
	closers.push(() => deadPool.end());
	const dead = new PgKeyStore(deadPool);
	const halfDead: KeyStore = Object.assign(Object.create(keys) as KeyStore, {
		listIdentifySecrets: dead.listIdentifySecrets.bind(dead),
	});
	const deadServed = await serveApp(
		createApp(
			testOptions({
				dashboardOrigin: "http://127.0.0.1:9",
				sites,
				keys: halfDead,
				encryptionKey: serverKey,
				logger: logs.logger,
				now: () => new Date(),
			}),
		),
		logs.logger,
	);
	deadPort = deadServed.port;
	closers.push(deadServed.close);
});

afterAll(async () => {
	for (const close of closers) await close();
	rmSync(home, { recursive: true, force: true });
});

beforeEach(async () => {
	// Each test sees only the secrets it stores, because the check covers
	// every site of the install.
	await scratch().pool.query("delete from site_identify_secrets");
});

const made = { n: 0 };
async function newSite(slug: string): Promise<Site> {
	made.n += 1;
	return await sites.create({
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: { analytics_mode: "extended" },
		slug,
		name: slug,
		hostnames: [`${slug}-${made.n}.test`],
	});
}

/** Seals a new secret for the site with `keyHex` and stores it as a rotation does. */
async function seal(site: Site, keyHex: string) {
	const secret = newIdentifySecret();
	secrets.push(secret);
	const sealed = createSecretBox(keyHex).seal(secret, site.id);
	stored.push(sealed.nonce, sealed.tag, sealed.ciphertext);
	await keys.setIdentifySecret(site.id, sealed, new Date());
}

/**
 * Rotates a site's secret through the route on the server, as the fix hint
 * says, with `?previous=` set or left out. The new secret is in that one
 * answer, and is kept only to look for it in every other output.
 */
async function rotate(site: Site, previous?: "drop") {
	const res = await get(
		port,
		`/v1/sites/${site.id}/identify-secret${previous ? `?previous=${previous}` : ""}`,
		{ method: "POST", headers: { authorization: `Bearer ${manageKey}` } },
	);
	expect(res.status).toBe(200);
	secrets.push(JSON.parse(res.body.toString()).secret as string);
	const row = await scratch().pool.query(
		"select nonce, tag, ciphertext from site_identify_secrets where site_id = $1",
		[site.id],
	);
	stored.push(row.rows[0].nonce, row.rows[0].tag, row.rows[0].ciphertext);
}

async function answer(on = port, key = manageKey) {
	const res = await get(on, "/v1/identify-secrets/check", {
		headers: { authorization: `Bearer ${key}` },
	});
	const text = res.body.toString();
	outputs.push(text);
	return { status: res.status, body: JSON.parse(text) };
}

interface Row {
	id: string;
	site: string | null;
	status: string;
	message: string;
	fix: string | null;
	data?: unknown;
}

/** `doctor --json` as the CLI runs it, and its `encryption_key` row. */
async function doctor(on = port, key = manageKey): Promise<Row> {
	const out: string[] = [];
	const err: string[] = [];
	await run(["doctor", "--json"], {
		env: {
			HOME: home,
			METRICS_URL: `http://127.0.0.1:${on}`,
			METRICS_API_KEY: key,
		},
		out: (text) => out.push(text),
		err: (text) => err.push(text),
		roundTrip: { waitMs: 50, pollMs: 10 },
	});
	outputs.push(...out, ...err);
	const rows = JSON.parse(out.join("\n")) as Row[];
	const found = rows.filter((row) => row.id === "encryption_key");
	expect(found, err.join("\n")).toHaveLength(1);
	return found[0] as Row;
}

describe("the key in the environment sealed every value", () => {
	it("opens each, current and previous, and the check passes", async () => {
		const shop = await newSite("pass-shop");
		await seal(shop, serverKey);
		await seal(shop, serverKey);
		const blog = await newSite("pass-blog");
		await seal(blog, serverKey);
		const { status, body } = await answer();
		expect(status).toBe(200);
		expect(body.sealed).toBe(3);
		expect(body.sites).toEqual([
			{
				site_id: blog.id,
				slug: "pass-blog",
				current_opens: true,
				previous_opens: null,
			},
			{
				site_id: shop.id,
				slug: "pass-shop",
				current_opens: true,
				previous_opens: true,
			},
		]);
		const row = await doctor();
		expect(row.status).toBe("pass");
		expect(row.message).toContain("3 sealed identify secrets");
	});
});

describe("a value sealed with another key", () => {
	it("does not open, and the check fails and names the site by slug", async () => {
		const shop = await newSite("moved-shop");
		await seal(shop, oldKey);
		const fine = await newSite("moved-fine");
		await seal(fine, serverKey);
		const { body } = await answer();
		expect(body.sealed).toBe(2);
		expect(body.sites).toContainEqual({
			site_id: shop.id,
			slug: "moved-shop",
			current_opens: false,
			previous_opens: null,
		});
		const row = await doctor();
		expect(row.status).toBe("fail");
		expect(row.message).toContain("moved-shop");
		expect(row.message).not.toContain("moved-fine");
		expect(row.fix).toContain("METRICS_ENCRYPTION_KEY");
		expect(row.fix).toContain("identify-secret");
	});

	it("fails on a previous secret only, sealed with the old key before a rotation under the new one", async () => {
		const shop = await newSite("previous-shop");
		await seal(shop, oldKey);
		await seal(shop, serverKey);
		const { body } = await answer();
		expect(body).toEqual({
			sealed: 2,
			sites: [
				{
					site_id: shop.id,
					slug: "previous-shop",
					current_opens: true,
					previous_opens: false,
				},
			],
		});
		const row = await doctor();
		expect(row.status).toBe("fail");
		expect(row.message).toContain("previous-shop");
		expect(row.message).toContain("previous");
	});

	it("leaves out a previous secret whose 24 hours are over, and writes nothing", async () => {
		const shop = await newSite("expired-shop");
		await seal(shop, oldKey);
		await seal(shop, serverKey);
		await scratch().pool.query(
			"update site_identify_secrets set previous_until = now() - interval '1 second' where site_id = $1",
			[shop.id],
		);
		const { body } = await answer();
		expect(body.sealed).toBe(1);
		expect(body.sites[0].previous_opens).toBeNull();
		expect((await doctor()).status).toBe("pass");
		const kept = await scratch().pool.query(
			"select previous_ciphertext is not null as kept from site_identify_secrets where site_id = $1",
			[shop.id],
		);
		expect(kept.rows[0].kept).toBe(true);
	});

	it("counts a key_version the server does not know as not opening", async () => {
		const shop = await newSite("version-shop");
		await seal(shop, serverKey);
		await scratch().pool.query(
			"update site_identify_secrets set key_version = 2 where site_id = $1",
			[shop.id],
		);
		const { body } = await answer();
		expect(body.sites[0].current_opens).toBe(false);
		expect((await doctor()).status).toBe("fail");
	});
});

describe("following the fix hint after the key was lost", () => {
	it("names previous=drop, and a rotation with it passes the check at once", async () => {
		const shop = await newSite("lost-shop");
		await seal(shop, oldKey);
		const before = await doctor();
		expect(before.status).toBe("fail");
		expect(before.fix).toContain("?previous=drop");
		await rotate(shop, "drop");
		const { body } = await answer();
		expect(body.sites[0]).toMatchObject({
			slug: "lost-shop",
			current_opens: true,
			previous_opens: null,
		});
		expect((await doctor()).status).toBe("pass");
	});

	it("still fails for 24 hours after a rotation that keeps the previous secret, which no longer opens", async () => {
		const shop = await newSite("kept-shop");
		await seal(shop, oldKey);
		await rotate(shop);
		const { body } = await answer();
		expect(body.sites[0]).toMatchObject({
			current_opens: true,
			previous_opens: false,
		});
		const row = await doctor();
		expect(row.status).toBe("fail");
		expect(row.message).toContain("previous");
	});
});

describe("an install with no sealed value", () => {
	it("is skipped, not passed, and says there is nothing to see", async () => {
		await newSite("nothing-sealed");
		const { body } = await answer();
		expect(body).toEqual({ sealed: 0, sites: [] });
		const row = await doctor();
		expect(row.status).toBe("skip");
		expect(row.status).not.toBe("pass");
		expect(row.message).toContain("nothing to see");
	});
});

describe("what the check cannot see", () => {
	it("is blind, and not shaped like a pass, when the database does not answer", async () => {
		const shop = await newSite("dead-shop");
		await seal(shop, serverKey);
		const { status, body } = await answer(deadPort);
		expect(status).toBe(500);
		expect(body.error.code).toBe("internal_error");
		expect(body.sealed).toBeUndefined();
		const row = await doctor(deadPort);
		expect(row.status).toBe("blind");
		expect(row.message).toMatch(/^Could not see\./);
		expect(row.data).toBeUndefined();
		// The same install on the server whose database answers passes.
		expect((await doctor()).status).toBe("pass");
	});

	it("is blind with a key that has no manage scope, and the fix names the scope", async () => {
		const shop = await newSite("read-shop");
		await seal(shop, oldKey);
		expect((await answer(port, readKey)).status).toBe(403);
		const row = await doctor(port, readKey);
		expect(row.status).toBe("blind");
		expect(row.fix).toContain("manage");
	});

	it("refuses a manage key restricted to one site, because the check covers every site", async () => {
		const shop = await newSite("own-shop");
		await seal(shop, oldKey);
		siteManageKey = (
			await testKey(keys, { scopes: ["read", "manage"], siteId: shop.id })
		).key;
		expect((await answer(port, siteManageKey)).status).toBe(403);
		expect((await doctor(port, siteManageKey)).status).toBe("blind");
	});
});

describe("the leak test", () => {
	it("puts no key or secret, in any form, in an answer, a line the CLI printed or a log line", () => {
		const forms = (value: Buffer | string): string[] => {
			const bytes =
				typeof value === "string" ? Buffer.from(value, "utf8") : value;
			const digest = createHash("sha256").update(bytes).digest();
			return [
				...(typeof value === "string" ? [value] : []),
				bytes.toString("hex"),
				bytes.toString("base64").replace(/=+$/, ""),
				bytes.toString("base64url"),
				digest.toString("hex"),
				digest.toString("base64").replace(/=+$/, ""),
			];
		};
		const markers = [
			...forms(serverKey),
			...forms(Buffer.from(serverKey, "hex")),
			...forms(oldKey),
			...forms(Buffer.from(oldKey, "hex")),
			...forms(manageKey),
			...forms(readKey),
			...forms(siteManageKey),
			...secrets.flatMap(forms),
			...stored.flatMap(forms),
		];
		expect(secrets.length).toBeGreaterThan(5);
		expect(stored.length).toBe(secrets.length * 3);
		expect(outputs.length).toBeGreaterThan(10);
		expect(logs.lines.length).toBeGreaterThan(10);
		const all = [...outputs, ...logs.lines];
		// The label is the marker's place in the list, never the marker.
		markers.forEach((marker, place) => {
			all.forEach((output, at) => {
				expect(output.includes(marker), `marker ${place} in output ${at}`).toBe(
					false,
				);
			});
		});
	});
});
