import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { createSecretBox } from "../auth/secret-box.js";
import { runMigrations } from "../db/migrate.js";
import {
	authorize,
	confirmOAuth,
	disconnect,
	eligibleProperties,
	oauthStart,
	readStatus,
	ScopeError,
} from "../store/pg-search-console.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import { dumpDatabase } from "../testing/dump-database.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { syncStatus, tick } from "./worker.js";

const scratch = useScratchDatabase();
const oauth = {
	clientId: randomUUID(),
	clientSecret: randomUUID(),
	redirectUri: "https://admin.test/callback",
};
const credential = {
	type: "oauth" as const,
	client_id: oauth.clientId,
	refresh_token: randomUUID(),
};
const access = randomUUID(),
	property = "https://one.test/docs/",
	domain = "sc-domain:one.test";
const choice = { property, schedule: "daily" as const, refresh_days: 1 };
const hosts = ["one.test", "www.one.test"];
const box = createSecretBox(randomBytes(32).toString("hex"));
let id: string, other: string, sites: PgSiteStore;
let denied = false,
	revoked = false,
	requests: string[] = [],
	interrupt: (() => Promise<void>) | undefined;
let date = "2026-11-18";
const send = async (r: Request) => {
	if (r.redirect !== "error") throw Error();
	const u = new URL(r.url);
	if (u.hostname === "oauth2.googleapis.com") {
		const form = new URLSearchParams(await r.text());
		if (
			form.get("grant_type") !== "refresh_token" ||
			form.get("refresh_token") !== credential.refresh_token ||
			form.get("client_secret") !== oauth.clientSecret
		)
			throw Error();
		requests.push("refresh");
		return revoked
			? Response.json({ error: "invalid_grant" }, { status: 400 })
			: Response.json({
					access_token: access,
					token_type: "Bearer",
					expires_in: 3600,
				});
	}
	if (r.headers.get("authorization") !== `Bearer ${access}`) throw Error();
	if (r.method === "GET") {
		requests.push("verify");
		if (interrupt) await interrupt();
		return Response.json({
			siteUrl: decodeURIComponent(u.pathname.split("/")[4] ?? ""),
			permissionLevel: denied ? "siteUnverifiedUser" : "siteOwner",
		});
	}
	requests.push("analytics");
	const body = (await r.json()) as { dimensions: string[] };
	return Response.json({
		responseAggregationType:
			body.dimensions[0] === "page" ? "byPage" : "byProperty",
	});
};
const ctx = () => ({
	pool: scratch().pool,
	box,
	send,
	oauth,
	now: () => new Date(`${date}T18:00Z`),
});
const connect = async () =>
	confirmOAuth(ctx(), id, await oauthStart(ctx(), id), credential, choice);
beforeAll(async () => {
	const { pool } = scratch();
	await runMigrations({
		pool,
		directory: resolve(import.meta.dirname, "../../../../db/migrations"),
	});
	sites = new PgSiteStore(pool);
	const make = (slug: string, hostnames: string[]) =>
		sites.create({
			slug,
			name: slug,
			hostnames,
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: { analytics_mode: "privacy" },
		});
	id = (await make("first", hosts)).id;
	other = (await make("other", ["two.test"])).id;
});
beforeEach(async () => {
	await scratch().pool.query(
		"truncate search_console_connections,search_runs,search_days",
	);
	await sites.update(id, {
		archived: false,
		hostnames: hosts,
		settings: { search_console: null },
	});
	await sites.update(other, { archived: false, hostnames: ["two.test"] });
	requests = [];
	denied = false;
	revoked = false;
	interrupt = undefined;
	date = "2026-11-18";
});
it("binds a first intent and schedule only after a fresh check and refreshes daily from a sealed grant", async () => {
	const start = await oauthStart(ctx(), id);
	expect(start).toMatchObject({
		method: null,
		property: null,
		hosts,
		slug: "first",
	});
	expect(
		await eligibleProperties(ctx(), id, start, [
			property,
			domain,
			"https://www.one.test/",
			"https://two.test/",
			"https://one.test/../",
		]),
	).toEqual([property, domain, "https://www.one.test/"]);
	expect((await readStatus(ctx(), id)).property).toBeNull();
	const saved = await confirmOAuth(ctx(), id, start, credential, choice);
	expect(saved).toMatchObject({ property, state: "connected" });
	expect(await oauthStart(ctx(), id)).toMatchObject({
		...choice,
		method: "oauth",
	});
	expect(requests).toEqual(["refresh", "verify"]);
	expect((await sites.get(id))?.settings.search_console).toEqual({
		...choice,
		coverage: "url_prefix",
	});
	const dump = await dumpDatabase(scratch());
	for (const value of [
		oauth.clientId,
		oauth.clientSecret,
		credential.refresh_token,
		access,
	]) {
		expect(dump.includes(value)).toBe(false);
		expect(JSON.stringify(saved).includes(value)).toBe(false);
	}
	requests = [];
	await tick(ctx());
	expect(requests.slice(0, 3)).toEqual(["refresh", "verify", "analytics"]);
	expect(await syncStatus(ctx(), id)).toMatchObject({
		state: "done",
		schedule: "daily",
		refresh_days: 1,
	});
	date = "2026-11-19";
	revoked = true;
	requests = [];
	await tick(ctx());
	expect(requests).toEqual(["refresh"]);
	expect((await readStatus(ctx(), id)).state).toBe("expired_or_revoked");
});
it("restricts preconfigured intent, excludes overlapping children even when archived and rejects stale or swapped starts", async () => {
	const start = await oauthStart(ctx(), id);
	await sites.update(other, { hostnames: ["sub.one.test"], archived: true });
	expect(
		await eligibleProperties(ctx(), id, start, [domain, property]),
	).toEqual([property]);
	await expect(
		confirmOAuth(ctx(), id, start, credential, { ...choice, property: domain }),
	).rejects.toThrow(ScopeError);
	await expect(
		confirmOAuth(ctx(), id, start, credential, {
			...choice,
			property: "https://two.test/",
		}),
	).rejects.toThrow(ScopeError);
	await expect(
		confirmOAuth(ctx(), id, start, credential, { ...choice, refresh_days: 0 }),
	).rejects.toThrow(ScopeError);
	await sites.update(id, {
		settings: { search_console: { property, coverage: "url_prefix" } },
	});
	await expect(
		eligibleProperties(ctx(), id, start, [property]),
	).rejects.toThrow(ScopeError);
	const current = await oauthStart(ctx(), id);
	const otherPrefix = "https://one.test/";
	expect(
		await eligibleProperties(ctx(), id, current, [property, otherPrefix]),
	).toEqual([property]);
	await expect(
		confirmOAuth(ctx(), id, current, credential, {
			...choice,
			property: otherPrefix,
		}),
	).rejects.toThrow(ScopeError);
	await expect(
		confirmOAuth(ctx(), id, { ...current, siteId: other }, credential, choice),
	).rejects.toThrow(ScopeError);
	await sites.update(id, { archived: true });
	await expect(oauthStart(ctx(), id)).rejects.toThrow(ScopeError);
	expect(requests).toEqual([]);
});
it("rejects child and site changes during verification and rolls back intent if sealing fails", async () => {
	interrupt = async () => {
		await sites.update(other, { hostnames: ["sub.one.test"] });
	};
	await expect(
		confirmOAuth(ctx(), id, await oauthStart(ctx(), id), credential, {
			...choice,
			property: domain,
		}),
	).rejects.toThrow(ScopeError);
	interrupt = async () => {
		await sites.update(id, { name: "changed" });
	};
	await expect(connect()).rejects.toThrow(ScopeError);
	interrupt = undefined;
	await expect(
		confirmOAuth(
			{
				...ctx(),
				box: {
					...box,
					seal() {
						throw Error("seal failed");
					},
				},
			},
			id,
			await oauthStart(ctx(), id),
			credential,
			choice,
		),
	).rejects.toThrow("seal failed");
	expect(await readStatus(ctx(), id)).toMatchObject({
		property: null,
		state: "disconnected",
	});
});
it("keeps the previous revision and schedule on denied replacement, and never saves a stale approval over disconnect", async () => {
	const saved = await connect();
	const start = await oauthStart(ctx(), id);
	denied = true;
	const status = await confirmOAuth(ctx(), id, start, credential, {
		...choice,
		schedule: "manual",
	});
	expect(status.state).toBe("denied");
	expect(await readStatus(ctx(), id)).toEqual(saved);
	expect((await syncStatus(ctx(), id)).schedule).toBe("daily");
	denied = false;
	interrupt = async () => {
		await disconnect(ctx(), id, { property, hosts, revision: saved.revision });
	};
	await expect(connect()).rejects.toThrow(ScopeError);
	expect((await readStatus(ctx(), id)).state).toBe("disconnected");
});
it("locks an OAuth grant without its original client, including probes and worker refresh", async () => {
	const saved = await connect();
	requests = [];
	const changed = { ...ctx(), oauth: { ...oauth, clientId: randomUUID() } };
	const { oauth: _disabled, ...disabled } = ctx();
	for (const context of [changed, disabled]) {
		expect((await readStatus(context, id)).state).toBe("locked");
		expect(
			(
				await authorize(context, id, {
					property,
					hosts,
					revision: saved.revision,
				})
			).state,
		).toBe("locked");
	}
	await tick(changed);
	expect(requests).toEqual([]);
	expect((await syncStatus(ctx(), id)).failure).toBe("locked");
});
it.each([
	{ slug: "another" },
	{ siteId: randomUUID() },
	{ hosts: ["one.test"] },
	{ revision: randomUUID() },
	{ stamp: "old" },
	{ property: domain },
	{ schedule: "daily" as const },
	{ refresh_days: 2 },
])("rejects a stale start before refreshing (%j)", async (patch) => {
	const start = await oauthStart(ctx(), id);
	await expect(
		confirmOAuth(ctx(), id, { ...start, ...patch }, credential, choice),
	).rejects.toThrow(ScopeError);
	expect(requests).toEqual([]);
});
it("never overrides a concurrent failed probe even when the clock is frozen", async () => {
	const saved = await connect();
	interrupt = async () => {
		interrupt = undefined;
		revoked = true;
		await authorize(ctx(), id, { property, hosts, revision: saved.revision });
		revoked = false;
	};
	await expect(connect()).rejects.toThrow(ScopeError);
	expect((await readStatus(ctx(), id)).state).toBe("expired_or_revoked");
});
it("refuses a credential from a different client before asking the provider", async () => {
	await expect(
		confirmOAuth(
			ctx(),
			id,
			await oauthStart(ctx(), id),
			{ ...credential, client_id: randomUUID() },
			choice,
		),
	).rejects.toThrow(ScopeError);
	expect(requests).toEqual([]);
});
it("uses the same grant for a deliberate schedule change and locks if the sealed revision no longer matches", async () => {
	const saved = await connect();
	const first = await syncStatus(ctx(), id);
	const changed = await confirmOAuth(
		ctx(),
		id,
		await oauthStart(ctx(), id),
		credential,
		{ ...choice, schedule: "manual" },
	);
	expect(changed.revision).not.toBe(saved.revision);
	expect(await syncStatus(ctx(), id)).toMatchObject({
		connection_id: first.connection_id,
		schedule: "manual",
	});
	requests = [];
	await tick(ctx());
	expect(requests).toEqual([]);
	await scratch().pool.query(
		"update search_console_connections set revision=gen_random_uuid() where site_id=$1",
		[id],
	);
	expect((await readStatus(ctx(), id)).state).toBe("locked");
});

async function authorizeService() {
	const account = {
		type: "service_account" as const,
		client_email: "server@fake.iam.gserviceaccount.com",
		private_key: generateKeyPairSync("rsa", { modulusLength: 2048 })
			.privateKey.export({ format: "pem", type: "pkcs8" })
			.toString(),
	};
	const { oauth: _disabled, ...local } = ctx();
	const service = {
		...local,
		send: async (r: Request) => {
			if (r.url !== "https://oauth2.googleapis.com/token") return send(r);
			const form = new URLSearchParams(await r.text());
			if (!form.has("assertion")) throw Error();
			return Response.json({
				access_token: access,
				token_type: "Bearer",
				expires_in: 3600,
			});
		},
	};
	const saved = await authorize(
		service,
		id,
		{ property, hosts, revision: null },
		account,
	);
	expect(saved.state).toBe("connected");
	return { service, saved };
}
it("keeps an independent service account usable after denied OAuth replacement", async () => {
	await sites.update(id, {
		settings: { search_console: { property, coverage: "url_prefix" } },
	});
	const { service, saved } = await authorizeService();
	denied = true;
	expect((await connect()).state).toBe("denied");
	expect(await readStatus(service, id)).toEqual(saved);
	expect(await oauthStart(service, id)).toMatchObject({
		method: "service_account",
		schedule: "manual",
	});
	denied = false;
	expect(
		(
			await authorize(service, id, {
				property,
				hosts,
				revision: saved.revision,
			})
		).state,
	).toBe("connected");
});

it("cannot revive a grant connected and disconnected during first OAuth approval", async () => {
	await sites.update(id, {
		settings: { search_console: { property, coverage: "url_prefix" } },
	});
	interrupt = async () => {
		interrupt = undefined;
		const { service, saved } = await authorizeService();
		await disconnect(service, id, {
			property,
			hosts,
			revision: saved.revision,
		});
	};
	await expect(connect()).rejects.toThrow(ScopeError);
	expect(await readStatus(ctx(), id)).toMatchObject({
		state: "disconnected",
		revision: null,
	});
});
