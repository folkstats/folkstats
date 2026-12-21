import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { createSecretBox, newIdentifySecret } from "../auth/secret-box.js";
import { buildOpenApiDocument } from "../openapi.js";
import {
	captureLogger,
	fakeKeyStore,
	fakeOwnerStore,
	fakeSiteStore,
	ownerSession,
	testEncryptionKey,
	testKey,
	testOptions,
} from "../test-helpers.js";

/**
 * `GET /v1/identify-secrets/check` (#186), with no database. The route tries
 * to open every stored identify secret, current and previous, with the key in
 * the environment, and answers a yes or no for each. It never answers a key, a
 * secret, a nonce, a tag or anything derived from one, and no log line holds
 * one. Every key and secret here is made at run time. Each guard here was
 * broken once on purpose, and the pull request says so.
 */

const NOW = new Date("2026-12-10T12:00:00.000Z");
const HOUR = 3_600_000;
const base = { timeZone: "UTC", baseCurrency: "USD", settings: {} };
const PATH = "/v1/identify-secrets/check";

async function boot(
	options: { keyHex?: string; listFails?: Error; logger?: KeyStoreLogger } = {},
) {
	const keyHex = options.keyHex ?? testEncryptionKey();
	const sites = fakeSiteStore();
	const a = await sites.create({
		...base,
		slug: "shop",
		name: "Shop",
		hostnames: ["shop.test"],
	});
	const b = await sites.create({
		...base,
		slug: "blog",
		name: "Blog",
		hostnames: ["blog.test"],
	});
	const keys = fakeKeyStore({ sites });
	let reads = 0;
	const list = keys.listIdentifySecrets.bind(keys);
	keys.listIdentifySecrets = async (now) => {
		reads += 1;
		if (options.listFails) throw options.listFails;
		return await list(now);
	};
	const owners = fakeOwnerStore();
	const session = await ownerSession(owners);
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			sites,
			owners,
			keys,
			encryptionKey: keyHex,
			now: () => NOW,
			...(options.logger ? { logger: options.logger.logger } : {}),
		}),
	);
	const call = (headers: Record<string, string>) =>
		app.request(
			PATH,
			{ method: "GET", headers: { host: "127.0.0.1", ...headers } },
			{
				incoming: { url: PATH, socket: { remoteAddress: "127.0.0.1" } },
				outgoing: {},
			},
		);
	return {
		a,
		b,
		keys,
		keyHex,
		session,
		call,
		reads: () => reads,
	};
}

type KeyStoreLogger = ReturnType<typeof captureLogger>;

/** Stores a sealed secret for a site in the fake, and an optional previous one. */
function store(
	keys: ReturnType<typeof fakeKeyStore>,
	siteId: string,
	current: { keyHex: string; secret?: string; context?: string },
	previous?: {
		keyHex: string;
		secret?: string;
		until?: Date;
		keyVersion?: number;
	},
) {
	const sealed = createSecretBox(current.keyHex).seal(
		current.secret ?? newIdentifySecret(),
		current.context ?? siteId,
	);
	keys.secrets.set(siteId, {
		...sealed,
		rotatedAt: new Date(NOW.getTime() - HOUR),
		previous:
			previous === undefined
				? null
				: {
						...createSecretBox(previous.keyHex).seal(
							previous.secret ?? newIdentifySecret(),
							siteId,
						),
						...(previous.keyVersion === undefined
							? {}
							: { keyVersion: previous.keyVersion }),
						until: previous.until ?? new Date(NOW.getTime() + 23 * HOUR),
					},
	});
	return sealed;
}

type Answer = {
	sealed: number;
	sites: {
		site_id: string;
		slug: string;
		current_opens: boolean;
		previous_opens: boolean | null;
	}[];
};

describe("GET /v1/identify-secrets/check", () => {
	it("says every value opens when the key in the environment sealed them", async () => {
		const t = await boot();
		store(t.keys, t.a.id, { keyHex: t.keyHex }, { keyHex: t.keyHex });
		store(t.keys, t.b.id, { keyHex: t.keyHex });
		const res = await t.call(t.session.headers);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			sealed: 3,
			sites: [
				{
					site_id: t.b.id,
					slug: "blog",
					current_opens: true,
					previous_opens: null,
				},
				{
					site_id: t.a.id,
					slug: "shop",
					current_opens: true,
					previous_opens: true,
				},
			],
		});
	});

	it("says a value sealed with another key does not open, and names the site", async () => {
		const t = await boot();
		store(t.keys, t.a.id, { keyHex: testEncryptionKey() });
		store(t.keys, t.b.id, { keyHex: t.keyHex });
		const body = (await (await t.call(t.session.headers)).json()) as Answer;
		expect(body.sealed).toBe(2);
		expect(body.sites).toContainEqual({
			site_id: t.a.id,
			slug: "shop",
			current_opens: false,
			previous_opens: null,
		});
		expect(body.sites.find((s) => s.slug === "blog")?.current_opens).toBe(true);
	});

	it("tries the previous secret too, and says when only it does not open", async () => {
		const t = await boot();
		store(
			t.keys,
			t.a.id,
			{ keyHex: t.keyHex },
			{ keyHex: testEncryptionKey() },
		);
		const body = (await (await t.call(t.session.headers)).json()) as Answer;
		expect(body).toEqual({
			sealed: 2,
			sites: [
				{
					site_id: t.a.id,
					slug: "shop",
					current_opens: true,
					previous_opens: false,
				},
			],
		});
	});

	it("counts a key_version the server does not know as not opening", async () => {
		const t = await boot();
		store(
			t.keys,
			t.a.id,
			{ keyHex: t.keyHex },
			{ keyHex: t.keyHex, keyVersion: 2 },
		);
		const stored = t.keys.secrets.get(t.a.id);
		if (stored === undefined) throw new Error("not stored");
		t.keys.secrets.set(t.a.id, { ...stored, keyVersion: 7 });
		const body = (await (await t.call(t.session.headers)).json()) as Answer;
		expect(body.sites[0]).toMatchObject({
			current_opens: false,
			previous_opens: false,
		});
	});

	it("opens a value with its own site's id only, so one copied from another site's row does not open", async () => {
		const t = await boot();
		store(t.keys, t.a.id, { keyHex: t.keyHex, context: t.b.id });
		const body = (await (await t.call(t.session.headers)).json()) as Answer;
		expect(body.sites[0]?.current_opens).toBe(false);
	});

	it("leaves out a previous secret whose 24 hours are over, which checks no proof", async () => {
		const t = await boot();
		store(
			t.keys,
			t.a.id,
			{ keyHex: t.keyHex },
			{ keyHex: testEncryptionKey(), until: new Date(NOW.getTime() - 1) },
		);
		const body = (await (await t.call(t.session.headers)).json()) as Answer;
		expect(body).toEqual({
			sealed: 1,
			sites: [
				{
					site_id: t.a.id,
					slug: "shop",
					current_opens: true,
					previous_opens: null,
				},
			],
		});
		// Nothing is written by a check. The fake still holds it.
		expect(t.keys.secrets.get(t.a.id)?.previous).not.toBeNull();
	});

	it("answers sealed 0 and no site when no identify secret is stored", async () => {
		const t = await boot();
		const res = await t.call(t.session.headers);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ sealed: 0, sites: [] });
	});

	it("answers 500 with the fixed error when the store fails, and never the error's text", async () => {
		const secret = newIdentifySecret();
		const t = await boot({
			listFails: new Error(`connect ECONNREFUSED 10.9.8.7:5432 ${secret}`),
		});
		const res = await t.call(t.session.headers);
		expect(res.status).toBe(500);
		const text = await res.text();
		expect(JSON.parse(text).error.code).toBe("internal_error");
		expect(text).not.toContain("10.9.8.7");
		expect(text).not.toContain(secret);
	});

	it("is in the OpenAPI document with the 401, the 403 and the 500", () => {
		const doc = buildOpenApiDocument() as {
			paths: Record<string, Record<string, { responses: object }>>;
		};
		const found = doc.paths[PATH]?.get?.responses ?? {};
		expect(Object.keys(found)).toEqual(
			expect.arrayContaining(["200", "401", "403", "500"]),
		);
	});
});

describe("who may ask", () => {
	it("refuses a key without the manage scope, and reads nothing", async () => {
		const t = await boot();
		store(t.keys, t.a.id, { keyHex: t.keyHex });
		for (const scopes of [
			["read"],
			["ingest"],
			["revenue"],
			["read", "ingest", "revenue"],
		] as const) {
			const key = await testKey(t.keys, { scopes: [...scopes] });
			const res = await t.call(key.headers);
			expect(res.status, scopes.join()).toBe(403);
		}
		expect(t.reads()).toBe(0);
	});

	it("refuses a manage key restricted to one site, because the check covers every site", async () => {
		const t = await boot();
		store(t.keys, t.a.id, { keyHex: t.keyHex });
		const own = await testKey(t.keys, { scopes: ["manage"], siteId: t.a.id });
		expect((await t.call(own.headers)).status).toBe(403);
		expect(t.reads()).toBe(0);
		const every = await testKey(t.keys, { scopes: ["manage"] });
		expect((await t.call(every.headers)).status).toBe(200);
		expect(t.reads()).toBe(1);
	});

	it("refuses a request with no session and no key", async () => {
		const t = await boot();
		expect((await t.call({})).status).toBe(401);
		expect(t.reads()).toBe(0);
	});
});

/**
 * Every form a key, a secret or a stored byte of one could take in text: the
 * raw text, hex, base64 and base64url, and a SHA-256 of it, which is what a
 * fingerprint would most likely be.
 */
function forms(value: Buffer | string): string[] {
	const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : value;
	const digest = createHash("sha256").update(bytes).digest();
	const out = [
		bytes.toString("hex"),
		bytes.toString("base64").replace(/=+$/, ""),
		bytes.toString("base64url"),
		digest.toString("hex"),
		digest.toString("base64").replace(/=+$/, ""),
		digest.toString("base64url"),
	];
	if (typeof value === "string") out.push(value);
	return out;
}

describe("the leak test", () => {
	it("puts no key, secret, nonce, tag, ciphertext or hash of one in any answer or log line", async () => {
		const capture = captureLogger();
		const keyHex = testEncryptionKey();
		const otherHex = testEncryptionKey();
		const t = await boot({ keyHex, logger: capture });
		const secrets = [newIdentifySecret(), newIdentifySecret()];
		const previousSecret = newIdentifySecret();
		const sealedA = store(
			t.keys,
			t.a.id,
			{ keyHex, secret: secrets[0] },
			{ keyHex: otherHex, secret: previousSecret },
		);
		const sealedB = store(t.keys, t.b.id, {
			keyHex: otherHex,
			secret: secrets[1],
		});
		const storedPrevious = t.keys.secrets.get(t.a.id)?.previous;
		if (!storedPrevious) throw new Error("no previous");

		const answers: string[] = [];
		const record = async (res: Response) => {
			answers.push(
				`${res.status} ${JSON.stringify([...res.headers])} ${await res.text()}`,
			);
		};
		await record(await t.call(t.session.headers));
		const manage = await testKey(t.keys, { scopes: ["manage"] });
		await record(await t.call(manage.headers));
		const read = await testKey(t.keys, { scopes: ["read"] });
		await record(await t.call(read.headers));
		const own = await testKey(t.keys, { scopes: ["manage"], siteId: t.a.id });
		await record(await t.call(own.headers));
		await record(await t.call({}));
		// A store that fails with every secret in its error's message.
		const failing = await boot({
			keyHex,
			logger: capture,
			listFails: new Error(
				`${keyHex} ${secrets.join(" ")} ${sealedA.nonce.toString("hex")}`,
			),
		});
		await record(await failing.call(failing.session.headers));

		expect(answers[0]).toMatch(/^200 /);
		expect(answers[1]).toMatch(/^200 /);
		expect(answers[0]).toContain('"current_opens":false');
		expect(answers.at(-1)).toMatch(/^500 /);
		expect(capture.lines.length).toBeGreaterThan(0);

		const markers = [
			...forms(Buffer.from(keyHex, "hex")),
			...forms(keyHex),
			...forms(Buffer.from(otherHex, "hex")),
			...forms(otherHex),
			...[...secrets, previousSecret].flatMap(forms),
			...[sealedA, sealedB, storedPrevious].flatMap((s) => [
				...forms(s.nonce),
				...forms(s.tag),
				...forms(s.ciphertext),
			]),
		];
		const outputs = [...answers, ...capture.lines];
		// The label is the marker's place in the list, never the marker.
		markers.forEach((marker, place) => {
			outputs.forEach((output, at) => {
				expect(output.includes(marker), `marker ${place} in output ${at}`).toBe(
					false,
				);
			});
		});
	});
});
