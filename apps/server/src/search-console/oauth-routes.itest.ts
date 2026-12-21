import { createHash, randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { createApp } from "../app.js";
import { runMigrations } from "../db/migrate.js";
import { PgKeyStore } from "../store/pg-key-store.js";
import { PgOwnerStore } from "../store/pg-owner-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import type { Site } from "../store/site-store.js";
import {
	captureLogger,
	ownerSession,
	requestFromPeer,
	testKey,
	testOptions,
} from "../test-helpers.js";
import { useScratchDatabase } from "../testing/scratch.js";

const scratch = useScratchDatabase();
const { logger, lines } = captureLogger();
const callback = "/v1/search-console/oauth/callback";
const oauth = {
	clientId: `${randomUUID()}.apps.googleusercontent.com`,
	clientSecret: randomUUID(),
	redirectUri: `https://metrics.test${callback}`,
};
const encryptionKey = randomBytes(32).toString("hex");
const property = "https://first.test/docs/";
const scope = "https://www.googleapis.com/auth/webmasters.readonly";
type Headers = Record<string, string>;
let a: Site,
	b: Site,
	owner: Headers,
	other: Headers,
	manager: Headers,
	app: ReturnType<typeof createApp>,
	sites: PgSiteStore;
let time = Date.now();
const owners = () => new PgOwnerStore(scratch().pool);
const keys = () => new PgKeyStore(scratch().pool);
const requests: string[] = [];
const access = randomUUID(),
	refresh = randomUUID(),
	code = randomUUID();
const hidden = `https://${randomUUID()}.test/`;
const endpoint = "https://www.googleapis.com/webmasters/v3/sites";
let verifier = "",
	failure = "",
	during: (() => Promise<void>) | undefined;
async function send(req: Request): Promise<Response> {
	if (req.redirect !== "error") throw Error();
	if (req.url === "https://oauth2.googleapis.com/token") {
		const body = new URLSearchParams(await req.text());
		const grant = body.get("grant_type") ?? "";
		requests.push(grant);
		if (
			body.get("client_secret") !== oauth.clientSecret ||
			body.get("client_id") !== oauth.clientId
		)
			throw Error();
		if (grant === "authorization_code") {
			if (
				body.get("code") !== code ||
				body.get("redirect_uri") !== oauth.redirectUri
			)
				throw Error();
			verifier = body.get("code_verifier") ?? "";
			if (failure === "down") throw Error(refresh);
			if (during) await during();
		} else if (
			grant !== "refresh_token" ||
			body.get("refresh_token") !== refresh
		)
			throw Error();
		return Response.json({
			access_token: access,
			refresh_token: refresh,
			token_type: "Bearer",
			expires_in: 3600,
			scope,
		});
	}
	if (req.headers.get("authorization") !== `Bearer ${access}`) throw Error();
	const permissionLevel = "siteRestrictedUser";
	if (req.url === endpoint) {
		requests.push("list");
		const choices =
			failure === "empty"
				? [hidden]
				: [
						property,
						"sc-domain:first.test",
						hidden,
						"https://shop.first.test/",
					];
		return Response.json({
			siteEntry: choices.map((siteUrl) => ({ siteUrl, permissionLevel })),
		});
	}
	if (req.url !== `${endpoint}/${encodeURIComponent(property)}`) throw Error();
	requests.push("verify");
	if (during) await during();
	return failure === "denied"
		? Response.json({ error: refresh }, { status: 403 })
		: Response.json({ siteUrl: property, permissionLevel });
}
function create(enabled = true, publicUrl = "https://metrics.test") {
	const { pool } = scratch();
	return createApp(
		testOptions({
			now: () => new Date(time),
			encryptionKey,
			publicUrl,
			dashboardOrigin: "http://127.0.0.1:9",
			sites,
			keys: keys(),
			owners: owners(),
			logger,
			searchConsole: { pool, send, ...(enabled ? { oauth } : {}) },
		}),
	);
}
beforeAll(async () => {
	const { pool } = scratch();
	await runMigrations({
		pool,
		directory: resolve(import.meta.dirname, "../../../../db/migrations"),
	});
	sites = new PgSiteStore(pool);
	const make = (slug: string, hostname: string) =>
		sites.create({
			slug,
			name: slug,
			timeZone: "UTC",
			baseCurrency: "EUR",
			hostnames: [hostname],
			settings: {},
		});
	a = await make("first", "first.test");
	b = await make("second", "shop.first.test");
	owner = (await ownerSession(owners())).headers;
	other = (await ownerSession(owners())).headers;
	manager = (
		await testKey(keys(), { siteId: null, scopes: ["read", "manage"] })
	).headers;
});
beforeEach(async () => {
	time = Date.now();
	lines.length = 0;
	requests.length = 0;
	during = undefined;
	failure = "";
	verifier = "";
	await scratch().pool.query("delete from search_console_connections");
	await sites.update(b.id, { archived: false, hostnames: ["shop.first.test"] });
	await sites.update(a.id, {
		archived: false,
		hostnames: ["first.test"],
		settings: { search_console: null },
	});
	app = create();
});
const call = (
	path: string,
	headers: Headers = owner,
	body?: unknown,
	method = body ? "POST" : "GET",
) =>
	requestFromPeer(app, "127.0.0.1", path, {
		method,
		headers: {
			host: "metrics.test",
			"content-type": "application/json",
			...headers,
		},
		...(body ? { body: JSON.stringify(body) } : {}),
	});
const base = (site = a) => `/v1/sites/${site.id}/search-console/oauth`;
it("requires the live owner session even for readiness and CSRF for every write", async () => {
	const status = await call(base());
	expect(status.status).toBe(200);
	expect(await status.json()).toMatchObject({
		site_id: a.id,
		enabled: true,
		state: "idle",
		properties: [],
	});
	expect((await call(base(), {})).status).toBe(401);
	expect((await call(base(), manager)).status).toBe(403);
	for (const action of ["start", "confirm", "cancel"]) {
		const path = `${base()}/${action}`;
		expect((await call(path, manager, {})).status).toBe(403);
		expect((await call(path, { cookie: owner.cookie ?? "" }, {})).status).toBe(
			403,
		);
	}
	expect(requests).toHaveLength(0);
});
const begin = () => call(`${base()}/start`, owner, {});
const selection = (flow_id: string) => ({
	flow_id,
	property,
	schedule: "daily",
	refresh_days: 2,
});
const confirm = (flow: string, site = a, who = owner) =>
	call(`${base(site)}/confirm`, who, selection(flow));
const cancel = (flow_id: string) =>
	call(`${base()}/cancel`, owner, { flow_id });
const go = (state: string, headers = owner, extra = `code=${code}`) =>
	call(`${callback}?state=${state}&${extra}`, headers);
const tenMinutes = 10 * 60 * 1000;
const page = "/s/first/search";
function privateReply(r: Response) {
	expect(r.headers.get("cache-control")).toContain("no-store");
	expect(r.headers.get("referrer-policy")).toBe("no-referrer");
}
async function start() {
	const reply = await begin();
	expect(reply.status).toBe(200);
	privateReply(reply);
	const info = (await reply.json()) as {
		site_id: string;
		flow_id: string;
		url: string;
	};
	expect(info.site_id).toBe(a.id);
	const url = new URL(info.url);
	expect(url.origin + url.pathname).toBe(
		"https://accounts.google.com/o/oauth2/v2/auth",
	);
	expect(url.searchParams.get("redirect_uri")).toBe(oauth.redirectUri);
	expect(url.searchParams.get("scope")).toBe(scope);
	expect(url.searchParams.get("code_challenge_method")).toBe("S256");
	const state = url.searchParams.get("state") ?? "";
	expect(state).toMatch(/^[a-zA-Z0-9_-]{43}$/);
	expect(JSON.stringify(info).includes(oauth.clientSecret)).toBe(false);
	return {
		flow: info.flow_id,
		state,
		challenge: url.searchParams.get("code_challenge"),
	};
}
const status = async (site = a, who = owner) => {
	const reply = await call(base(site), who);
	expect(reply.status).toBe(200);
	privateReply(reply);
	return reply.json();
};
const noLeaks = (state: string, ...responses: unknown[]) => {
	const all = JSON.stringify([lines, responses]);
	for (const value of [
		code,
		state,
		refresh,
		access,
		verifier,
		oauth.clientSecret,
		hidden,
	].filter(Boolean))
		expect(all.includes(value)).toBe(false);
};
it("disables Google sign-in without the optional client and rejects supplied redirect destinations", async () => {
	app = create(false);
	expect(await status()).toMatchObject({ enabled: false, method: null });
	expect((await begin()).status).toBe(409);
	app = create();
	const bad = await call(`${base()}/start`, owner, { redirect_uri: hidden });
	expect(bad.status).toBe(400);
	expect((await bad.text()).includes(hidden)).toBe(false);
	expect(requests).toHaveLength(0);
});
it("refuses a private callback configuration on a standalone installation", () => {
	expect(() => create(true, "https://different.test")).toThrow();
});
it("requires the configured callback host and ignores a receipt without consuming local state", async () => {
	const { state } = await start();
	for (const redirect of [
		() => go(state, { ...owner, host: "127.0.0.1" }),
		() => go(state, owner, `code=${code}&receipt=other`),
	]) {
		const response = await redirect();
		expect(response.headers.get("location") === "/").toBe(true);
		expect(requests.length).toBe(0);
	}
	expect((await go(state)).headers.get("location") === page).toBe(true);
	expect(await status()).toMatchObject({ state: "ready" });
});
it("binds the code to its owner session, only returns eligible choices and explicitly confirms once", async () => {
	const { flow, state, challenge } = await start();
	const initial = await status();
	expect(initial).toMatchObject({
		state: "pending",
		flow_id: flow,
		properties: [],
		expires_at: new Date(time + tenMinutes).toISOString(),
	});
	expect((await confirm(flow)).status).toBe(409);
	for (const [headers, expected] of [
		[{}, 401],
		[manager, 403],
		[other, 303],
	] as const) {
		const wrong = await go(state, headers);
		expect(wrong.status).toBe(expected);
		privateReply(wrong);
		if (expected === 303) expect(wrong.headers.get("location")).toBe("/");
	}
	expect(requests).toHaveLength(0);
	const result = await go(state, owner, `code=${code}&next=${hidden}`);
	expect(result.status).toBe(303);
	expect(result.headers.get("location")).toBe(page);
	privateReply(result);
	expect(verifier).toMatch(/^[a-zA-Z0-9_-]{43}$/);
	expect(
		createHash("sha256").update(verifier).digest("base64url") === challenge,
	).toBe(true);
	expect((await go(state)).headers.get("location")).toBe("/");
	expect(requests).toEqual(["authorization_code", "list"]);
	const ready = await status();
	expect(ready).toMatchObject({
		state: "ready",
		flow_id: flow,
		method: null,
		property: null,
		hosts: ["first.test"],
		properties: [property],
	});
	expect(await status(a, other)).toMatchObject({
		state: "idle",
		properties: [],
	});
	expect(await status(b)).toMatchObject({ state: "idle", properties: [] });
	expect((await confirm(flow, b)).status).toBe(409);
	expect((await confirm(flow, a, other)).status).toBe(409);
	expect(
		(
			await call(`${base()}/confirm`, owner, {
				...selection(flow),
				property: hidden,
			})
		).status,
	).toBe(409);
	expect(
		(await call(`${base()}/confirm`, owner, { flow_id: flow, property }))
			.status,
	).toBe(400);
	expect(requests).toEqual(["authorization_code", "list"]);
	const saved = await confirm(flow);
	expect(saved.status).toBe(200);
	const grant = await saved.json();
	expect(grant).toMatchObject({
		site_id: a.id,
		property,
		revision: expect.any(String),
		state: "connected",
	});
	expect((await confirm(flow)).status).toBe(409);
	const done = await status();
	expect(done).toMatchObject({
		state: "idle",
		method: "oauth",
		property,
		schedule: "daily",
		refresh_days: 2,
		properties: [],
	});
	expect(requests).toEqual([
		"authorization_code",
		"list",
		"refresh_token",
		"verify",
	]);
	noLeaks(state, initial, ready, grant, done, await result.text());
});
it("honors denial and cancellation before or after consent and ignores an old tab or a restarted flow", async () => {
	const denied = await start();
	expect(
		(
			await go(
				denied.state,
				owner,
				`error=access_denied&error_description=${refresh}`,
			)
		).headers.get("location"),
	).toBe(page);
	const refused = await status();
	expect(refused).toMatchObject({
		state: "denied",
		properties: [],
		flow_id: null,
	});
	noLeaks(denied.state, refused);
	await go(denied.state);
	const old = await start();
	const latest = await start();
	expect((await cancel(old.flow)).status).toBe(409);
	await go(old.state);
	expect((await cancel(latest.flow)).status).toBe(200);
	await go(latest.state);
	const restart = await start();
	app = create();
	await go(restart.state);
	expect(requests).toHaveLength(0);
	const approved = await start();
	await go(approved.state);
	expect((await cancel(approved.flow)).status).toBe(200);
	expect((await confirm(approved.flow)).status).toBe(409);
	expect(await status()).toMatchObject({
		state: "idle",
		properties: [],
		method: null,
	});
});
it("rejects duplicate state, duplicate code, wrong issuer and expired returns without exchanging", async () => {
	for (const extra of [
		"state=duplicate",
		"code=duplicate",
		"iss=https://invalid.test",
	]) {
		const first = await start();
		await go(first.state, owner, `code=${code}&${extra}`);
	}
	const { state } = await start();
	time += tenMinutes;
	await go(state);
	expect(await status()).toMatchObject({ state: "expired", properties: [] });
	expect(requests).toHaveLength(0);
});
it("expires a ready credential and refuses confirmation if the site changed", async () => {
	const expired = await start();
	await go(expired.state);
	time += tenMinutes;
	expect((await confirm(expired.flow)).status).toBe(409);
	expect(await status()).toMatchObject({ state: "expired", properties: [] });
	const stale = await start();
	await go(stale.state);
	await sites.update(a.id, { hostnames: ["first.test", "another.test"] });
	expect((await confirm(stale.flow)).status).toBe(409);
	expect(await status()).toMatchObject({ state: "stale", properties: [] });
	expect(requests).not.toContain("refresh_token");
});
it("discards unselectable lists and transport errors without recording secrets", async () => {
	for (const [reason, expected] of [
		["empty", "no_matches"],
		["down", "failed"],
	] as const) {
		failure = reason;
		const { flow, state } = await start();
		const reply = await go(state);
		expect(reply.headers.get("location")).toBe(page);
		const seen = await status();
		expect(seen).toMatchObject({
			state: expected,
			properties: [],
			method: null,
		});
		expect((await confirm(flow)).status).toBe(409);
		noLeaks(state, seen);
	}
});
it("consumes before I/O, and a cancellation during exchange cannot restore a choice", async () => {
	const { flow, state } = await start();
	const competing: number[] = [];
	during = async () => {
		competing.push((await go(state)).status);
		competing.push((await cancel(flow)).status);
	};
	await go(state);
	expect(competing).toEqual([303, 200]);
	expect(requests.filter((r) => r === "authorization_code")).toHaveLength(1);
	expect(await status()).toMatchObject({ state: "idle", properties: [] });
});
it("allows only the single accepted confirmation to settle across expiry", async () => {
	const { flow, state } = await start();
	await go(state);
	const competing: number[] = [];
	during = async () => {
		time += tenMinutes + 61_000;
		competing.push((await confirm(flow)).status);
		competing.push((await cancel(flow)).status);
		competing.push((await begin()).status);
	};
	const reply = await confirm(flow);
	expect(competing).toEqual([409, 409, 409]);
	expect(await reply.json()).toMatchObject({ state: "connected" });
	expect(await status()).toMatchObject({ state: "idle", method: "oauth" });
});
it("keeps the previous connection and schedule after a rejected replacement", async () => {
	const first = await start();
	await go(first.state);
	const previous = (await (await confirm(first.flow)).json()) as {
		revision: string;
	};
	const next = await start();
	await go(next.state);
	failure = "denied";
	const refused = await call(`${base()}/confirm`, owner, {
		...selection(next.flow),
		schedule: "manual",
	});
	expect(await refused.json()).toMatchObject({
		state: "denied",
		revision: previous.revision,
	});
	expect(await status()).toMatchObject({
		state: "failed",
		property,
		schedule: "daily",
		method: "oauth",
	});
	expect((await confirm(next.flow)).status).toBe(409);
});
it("rechecks a domain choice if an archived site now holds a child host", async () => {
	await sites.update(b.id, { hostnames: ["second.test"] });
	const { flow, state } = await start();
	await go(state);
	expect(await status()).toMatchObject({
		state: "ready",
		properties: expect.arrayContaining([property, "sc-domain:first.test"]),
	});
	await sites.update(b.id, { hostnames: ["shop.first.test"], archived: true });
	expect(await status()).toMatchObject({ state: "stale", properties: [] });
	expect((await confirm(flow)).status).toBe(409);
	expect(requests).not.toContain("refresh_token");
});
it("requires a GET return and drops a code exchange completed after the deadline", async () => {
	const { flow, state } = await start();
	const reply = await call(
		`${callback}?state=${state}&code=${code}`,
		owner,
		undefined,
		"HEAD",
	);
	privateReply(reply);
	expect(requests).toHaveLength(0);
	during = async () => {
		time += tenMinutes;
	};
	await go(state);
	expect(requests).toEqual(["authorization_code", "list"]);
	expect(await status()).toMatchObject({ state: "expired", properties: [] });
	expect((await confirm(flow)).status).toBe(409);
	noLeaks(state);
});
