import { generateKeyPairSync, randomUUID, verify } from "node:crypto";
import { resolve } from "node:path";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { createApp } from "./app.js";
import { runMigrations } from "./db/migrate.js";
import { PgKeyStore } from "./store/pg-key-store.js";
import { PgOwnerStore } from "./store/pg-owner-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import type { Site } from "./store/site-store.js";
import {
	captureLogger,
	ownerSession,
	requestFromPeer,
	testKey,
	testOptions,
} from "./test-helpers.js";
import { dumpDatabase } from "./testing/dump-database.js";
import { useScratchDatabase } from "./testing/scratch.js";

const scratch = useScratchDatabase();
const { logger, lines } = captureLogger();
const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const planted = randomUUID();
const credential = {
	type: "service_account",
	client_email: `agent-${planted}@synthetic-445.iam.gserviceaccount.com`,
	private_key: pair.privateKey
		.export({ format: "pem", type: "pkcs8" })
		.toString(),
};
const property = "https://first.test/docs/";
const intent = { property, coverage: "url_prefix" };
const token = randomUUID();
const boxKey =
	randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
const calls: string[] = [];
let failure = "",
	reported = property,
	scope = "",
	signed = false;
let during: (() => Promise<void>) | undefined;
const provider = async (request: Request) => {
	const url = new URL(request.url);
	calls.push(url.href);
	if (request.redirect !== "error") throw Error();
	if (failure === "down") throw Error(planted);
	if (url.origin === "https://oauth2.googleapis.com") {
		const assertion = (await request.formData()).get("assertion") as string;
		const [h = "", p = "", s = ""] = assertion.split(".");
		scope = JSON.parse(Buffer.from(p, "base64url").toString()).scope;
		signed = verify(
			"RSA-SHA256",
			Buffer.from(`${h}.${p}`),
			pair.publicKey,
			Buffer.from(s, "base64url"),
		);
		if (failure === "expired")
			return Response.json(
				{ error: "invalid_grant", description: planted },
				{ status: 400 },
			);
		return Response.json({
			access_token: token,
			token_type: "Bearer",
			expires_in: 3600,
		});
	}
	if (request.headers.get("authorization") !== `Bearer ${token}`) throw Error();
	if (during) await during();
	if (failure === "quota")
		return Response.json(
			{ error: { errors: [{ reason: "userRateLimitExceeded" }] } },
			{ status: 403 },
		);
	if (failure === "unverified")
		return Response.json({
			siteUrl: reported,
			permissionLevel: "siteUnverifiedUser",
		});
	if (failure === "denied")
		return Response.json({ error: planted }, { status: 403 });
	return Response.json({
		siteUrl: reported,
		permissionLevel: "siteRestrictedUser",
		untrusted: planted,
	});
};
const resultOf = async (r: Response) =>
	(await r.json()) as import("./store/pg-search-console.js").Status;
type Headers = Record<string, string>;
let a: Site,
	b: Site,
	owner: Headers,
	read: Headers,
	manage: Headers,
	app: ReturnType<typeof createApp>,
	sites: PgSiteStore;
beforeAll(async () => {
	const { pool } = scratch();
	await runMigrations({
		pool,
		directory: resolve(import.meta.dirname, "../../../db/migrations"),
	});
	sites = new PgSiteStore(pool);
	const keys = new PgKeyStore(pool),
		owners = new PgOwnerStore(pool);
	const make = (slug: string, host: string) =>
		sites.create({
			slug,
			name: slug,
			timeZone: "UTC",
			baseCurrency: "EUR",
			hostnames: [host],
			settings: {},
		});
	a = await make("first", "first.test");
	b = await make("second", "shop.first.test");
	owner = (await ownerSession(owners)).headers;
	read = (await testKey(keys, { siteId: a.id, scopes: ["read"] })).headers;
	manage = (
		await testKey(keys, { siteId: a.id, scopes: ["read", "manage", "revenue"] })
	).headers;
	const frozen = new Date();
	const opts = {
		now: () => frozen,
		encryptionKey: boxKey,
		dashboardOrigin: "http://127.0.0.1:9",
		sites,
		keys,
		owners,
		logger,
		searchConsole: { pool, send: provider },
	};
	app = createApp(testOptions(opts));
});
beforeEach(async () => {
	failure = "";
	reported = property;
	during = undefined;
	calls.length = 0;
	scope = "";
	signed = false;
	await scratch().pool.query("delete from search_console_connections");
	await sites.update(a.id, {
		archived: false,
		hostnames: ["first.test"],
		settings: { search_console: null },
	});
	await sites.update(b.id, {
		archived: false,
		hostnames: ["shop.first.test"],
		settings: { search_console: null },
	});
});
const call = (
	site: Site,
	key: Headers,
	method = "GET",
	body?: unknown,
	suffix = "/search-console",
) =>
	requestFromPeer(app, "127.0.0.1", `/v1/sites/${site.id}${suffix}`, {
		method,
		headers: { "content-type": "application/json", ...key },
		...(body ? { body: JSON.stringify(body) } : {}),
	});
const set = (target: unknown) =>
	call(a, manage, "PATCH", { settings: { search_console: target } }, "");
const select = { property, hosts: ["first.test"], revision: null };
const grant = { ...select, credential };
it("isolates intent and refuses keys before any external request (#445)", async () => {
	expect((await set(intent)).status).toBe(200);
	expect((await call(b, read)).status).toBe(404);
	for (const key of [read, manage]) {
		for (const method of ["PUT", "POST", "DELETE"])
			expect((await call(a, key, method, grant)).status).toBe(403);
	}
	expect(calls).toEqual([]);
});
it("refuses a child property conflict or wrong prefix and checks the exact authorized property (#445)", async () => {
	const broad = "sc-domain:first.test";
	expect(
		(await set({ property: broad, coverage: "domain_and_children" })).status,
	).toBe(200);
	expect(
		(await call(a, owner, "PUT", { ...grant, property: broad })).status,
	).toBe(409);
	expect((await set(intent)).status).toBe(200);
	for (const wrong of [
		"http://first.test/docs/",
		"https://first.test/",
		"https://shop.first.test/docs/",
	])
		expect(
			(await call(a, owner, "PUT", { ...grant, property: wrong })).status,
		).toBe(409);
	expect(calls).toEqual([]);
	reported = "https://first.test/";
	const wrong = await call(a, owner, "PUT", grant);
	expect(wrong.status).toBe(409);
	expect((await wrong.text()).includes(reported)).toBe(false);
	reported = property;
});
it("stores only a sealed grant, detects stale replacements and reports access failures without leaking (#445)", async () => {
	expect((await set(intent)).status).toBe(200);
	const connected = await call(a, owner, "PUT", grant);
	expect(connected.status).toBe(200);
	const result = await resultOf(connected);
	expect(result.state).toBe("connected");
	expect(signed).toBe(true);
	expect(scope).toBe("https://www.googleapis.com/auth/webmasters.readonly");
	expect(calls.slice(-2)).toEqual([
		"https://oauth2.googleapis.com/token",
		`https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(property)}`,
	]);
	expect(await (await call(a, owner, "PUT", grant)).json()).toEqual(result);
	expect(
		(await resultOf(await call({ ...a, id: a.id.toUpperCase() }, owner))).state,
	).toBe("connected");
	expect(
		(await call(a, owner, "PATCH", { hostnames: ["first.test"] }, "")).status,
	).toBe(200);
	expect((await set(null)).status).toBe(409);
	const current = { ...select, revision: result.revision };
	for (const [cause, state] of [
		["expired", "expired_or_revoked"],
		["denied", "denied"],
		["quota", "quota"],
		["unverified", "denied"],
		["down", "unreachable"],
	] as const) {
		failure = cause;
		const probed = await call(a, owner, "POST", current);
		expect((await resultOf(probed)).state).toBe(state);
		expect((await resultOf(await call(a, read))).state).toBe(state);
	}
	failure = "";
	const replaced = await call(a, owner, "PUT", {
		...current,
		credential: {
			...credential,
			client_email: `other-${credential.client_email}`,
		},
	});
	expect(replaced.status).toBe(200);
	const next = await resultOf(replaced);
	expect(next.revision).not.toBe(current.revision);
	expect((await call(a, owner, "DELETE", current)).status).toBe(409);
	const serialized =
		JSON.stringify([lines, result, next, await resultOf(await call(a, read))]) +
		(await dumpDatabase(scratch()));
	for (const needle of [token, planted, credential.private_key.slice(45, 90)])
		expect(serialized.includes(needle)).toBe(false);
	const updated = { ...select, revision: next.revision };
	expect(
		(await call(a, owner, "DELETE", { ...updated, hosts: ["second.test"] }))
			.status,
	).toBe(409);
	const stop = () => call(a, owner, "DELETE", updated);
	during = async () => {
		expect((await stop()).status).toBe(200);
	};
	expect((await call(a, owner, "POST", updated)).status).toBe(409);
	during = undefined;
	expect((await stop()).status).toBe(200);
	expect((await call(a, owner, "POST", updated)).status).toBe(409);
	expect((await resultOf(await call(a, read))).state).toBe("disconnected");
});

it("refuses a stale probe after concurrent rotation and keeps failed replacements isolated (#445)", async () => {
	expect((await set(intent)).status).toBe(200);
	const initial = await resultOf(await call(a, owner, "PUT", grant));
	const current = { ...select, revision: initial.revision };
	const replacement = {
		...current,
		credential: {
			...credential,
			client_email: `replacement-${credential.client_email}`,
		},
	};
	failure = "denied";
	expect((await resultOf(await call(a, owner, "PUT", replacement))).state).toBe(
		"denied",
	);
	expect(await resultOf(await call(a, read))).toEqual(initial);
	failure = "";
	during = async () => {
		during = undefined;
		const response = await call(a, owner, "PUT", replacement);
		if (response.status !== 200) throw Error();
		failure = "denied";
	};
	expect((await call(a, owner, "POST", current)).status).toBe(409);
	const final = await resultOf(await call(a, read));
	expect(final.revision).not.toBe(initial.revision);
	expect(final.state).toBe("connected");
});

it("does not restore access when a concurrent probe already observed revocation in the same millisecond (#445)", async () => {
	expect((await set(intent)).status).toBe(200);
	const initial = await resultOf(await call(a, owner, "PUT", grant));
	const current = { ...select, revision: initial.revision };
	during = async () => {
		during = undefined;
		failure = "denied";
		await call(a, owner, "POST", current);
		failure = "";
	};
	expect((await call(a, owner, "POST", current)).status).toBe(409);
	const final = await resultOf(await call(a, read));
	expect(final.checked_at).toBe(initial.checked_at);
	expect(final.state).toBe("denied");
});

it("pins domain host sets, blocks transfer and rechecks edits after a request (#445)", async () => {
	const p = "sc-domain:first.test";
	const intent = { property: p, coverage: "domain_and_children" };
	const body = { ...grant, property: p };
	reported = p;
	expect((await set(intent)).status).toBe(200);
	await sites.update(b.id, { hostnames: ["second.test"] });
	during = async () => {
		await sites.update(a.id, { name: "changed" });
	};
	expect((await call(a, owner, "PUT", body)).status).toBe(409);
	during = undefined;
	expect(
		(
			await call(a, owner, "PUT", {
				...body,
				hosts: ["first.test", "other.test"],
			})
		).status,
	).toBe(409);
	const active = await call(a, owner, "PUT", body);
	expect(active.status).toBe(200);
	const bound = {
		...select,
		property: p,
		revision: (await resultOf(active)).revision,
	};
	expect(
		(await call(a, owner, "PATCH", { hostnames: ["other.test"] }, "")).status,
	).toBe(409);
	expect(
		(
			await call(
				a,
				owner,
				"PATCH",
				{ hostnames: ["first.test", "extra.first.test"] },
				"",
			)
		).status,
	).toBe(409);
	await sites.update(b.id, { hostnames: ["child.first.test"] });
	const count = calls.length;
	expect((await call(a, owner, "POST", bound)).status).toBe(409);
	expect((await resultOf(await call(a, read))).state).toBe("mismatch");
	await sites.update(b.id, { hostnames: ["second.test"] });
	await sites.update(a.id, { archived: true });
	expect((await call(a, owner, "POST", bound)).status).toBe(409);
	expect(calls.length).toBe(count);
	await sites.update(a.id, { archived: false });
	expect((await call(a, owner, "DELETE", bound)).status).toBe(200);
	expect((await set(null)).status).toBe(200);
});
it("never opens a credential transplanted from a different site (#445)", async () => {
	await sites.update(b.id, { hostnames: ["second.test"] });
	const second = "https://second.test/";
	const x = await call(
		b,
		owner,
		"PATCH",
		{
			settings: {
				search_console: { property: second, coverage: "url_prefix" },
			},
		},
		"",
	);
	expect(x.status).toBe(200);
	reported = second;
	const res = await call(b, owner, "PUT", {
		...grant,
		property: second,
		hosts: ["second.test"],
	});
	expect(res.status).toBe(200);
	const { pool } = scratch();
	// Alter only the destination site ID. Even a matching encrypted envelope
	// and all original row metadata must fail authentication.
	const row = (
		await pool.query(
			"select * from search_console_connections where site_id=$1",
			[b.id],
		)
	).rows[0];
	const { createSecretBox } = await import("./auth/secret-box.js");
	const box = createSecretBox(boxKey);
	const sealed = { ...row, keyVersion: row.key_version };
	const ctx = (id: string) =>
		JSON.stringify([
			"search-console",
			id,
			row.connection_id,
			row.revision,
			row.property,
			row.hostnames,
		]);
	// Actual opening is covered by the scoped read. A tag mutation must
	// prevent even a valid JWT exchange under the correct site's identity.
	const before = calls.length;
	await pool.query(
		"update search_console_connections set tag=decode(md5(random()::text),'hex') where site_id=$1",
		[b.id],
	);
	expect((await resultOf(await call(b, owner))).state).toBe("locked");
	expect(calls.length).toBe(before);
	expect(box.open(sealed, ctx(b.id)) !== null).toBe(true);
	expect(box.open(sealed, ctx(a.id)) === null).toBe(true);
});
