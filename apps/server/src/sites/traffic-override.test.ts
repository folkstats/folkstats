import { expect, it } from "vitest";
import { createApp } from "../app.js";
import {
	fakeKeyStore,
	fakeOwnerStore,
	fakeSiteStore,
	fakeStore,
	ownerSession,
	serveApp,
	testKey,
	testOptions,
} from "../test-helpers.js";

it("keeps every override behind its site and scope and takes the key id from access alone", async ({
	onTestFinished,
}) => {
	const sites = fakeSiteStore("extended"),
		keys = fakeKeyStore(),
		store = fakeStore();
	const make = (slug: string) =>
		sites.create({
			slug,
			name: slug,
			timeZone: "UTC",
			baseCurrency: "EUR",
			hostnames: [slug + ".example"],
			settings: {},
		});
	const a = await make("a"),
		b = await make("b");
	const manage = await testKey(keys, { scopes: ["manage"], siteId: a.id }),
		read = await testKey(keys, { scopes: ["read"], siteId: a.id }),
		ingest = await testKey(keys, { scopes: ["ingest"], siteId: a.id });
	let writes = 0,
		reads = 0;
	store.readOverride = async () => {
		reads++;
		return null;
	};
	store.writeOverride = async (_site, _actor, kind, keyId) => {
		writes++;
		return kind === null ? null : { kind, keyId, at: new Date("2026-12-01") };
	};
	const owners = fakeOwnerStore(),
		owner = await ownerSession(owners);
	const app = createApp(
		testOptions({
			owners,
			keys,
			sites,
			store,
			dashboardOrigin: "http://127.0.0.1:9",
		}),
	);
	const server = await serveApp(app);
	onTestFinished(server.close);
	const visitor = { type: "visitor", actor: "f".repeat(32) };
	const call = (
		id: string,
		method: string,
		auth: { headers: Record<string, string> } | undefined,
		patch = {},
	) =>
		fetch(
			`http://127.0.0.1:${server.port}/v1/sites/` + id + "/traffic-override",
			{
				method,
				headers: { ...auth?.headers, "content-type": "application/json" },
				body: JSON.stringify({
					...visitor,
					...(method === "PUT" && { kind: "bot" }),
					...patch,
				}),
			},
		);
	for (const method of ["POST", "PUT", "DELETE"]) {
		const key = method === "POST" ? read : manage;
		expect((await call(b.id, method, key)).status).toBe(404);
		expect((await call(a.id, method, ingest)).status).toBe(403);
		expect((await call(a.id, method, undefined)).status).toBe(401);
		expect(
			(await call(a.id, method, key, { actor: "not-a-visitor" })).status,
		).toBe(400);
		expect((await call(a.id, method, key, { marker: "bot" })).status).toBe(400);
	}
	expect((await call(a.id, "PUT", read)).status).toBe(403);
	expect((await call(a.id, "DELETE", read)).status).toBe(403);
	expect((await call(a.id, "PUT", manage, { key_id: "fake" })).status).toBe(
		400,
	);
	expect([writes, reads]).toEqual([0, 0]);
	expect((await call(a.id, "POST", read)).status).toBe(200);
	expect(await (await call(a.id, "PUT", manage)).json()).toMatchObject({
		override: {
			kind: "bot",
			key_id: manage.id,
			by: "key",
			at: "2026-12-01T00:00:00.000Z",
		},
	});
	expect(await (await call(a.id, "DELETE", manage)).json()).toEqual({
		override: null,
	});
	expect([writes, reads]).toEqual([2, 1]);
	expect(
		(await call(a.id, "PUT", { headers: { cookie: owner.cookie } })).status,
	).toBe(403);
	expect(
		await (
			await call(a.id, "PUT", owner, { type: "user", actor: "some/user" })
		).json(),
	).toEqual({
		override: {
			kind: "bot",
			key_id: null,
			by: "owner",
			at: "2026-12-01T00:00:00.000Z",
		},
	});
	const decision = (
		fields: Record<string, string>,
		headers: Record<string, string> = {},
	) =>
		fetch(
			`http://127.0.0.1:${server.port}/v1/sites/${a.id}/traffic-override/decision`,
			{
				method: "POST",
				headers: {
					cookie: owner.cookie,
					"sec-fetch-site": "same-origin",
					...headers,
				},
				redirect: "manual",
				body: new URLSearchParams({
					csrf_token: owner.csrf,
					type: "user",
					actor: "u",
					kind: "bot",
					...fields,
				}),
			},
		);
	expect((await decision({ csrf_token: "wrong" })).status).toBe(403);
	expect((await decision({}, { "sec-fetch-site": "cross-site" })).status).toBe(
		403,
	);
	expect((await decision({}, read.headers)).status).toBe(403);
	expect((await decision({}, manage.headers)).status).toBe(403);
	expect((await decision({ redirect: "//elsewhere.example" })).status).toBe(
		400,
	);
	expect((await decision({ type: "visitor", actor: "u" })).status).toBe(400);
	const saved = await decision({ actor: "//elsewhere.example/?a&b#c" });
	expect(saved.status).toBe(303);
	expect(saved.headers.get("location")).toBe(
		"/s/a/timeline?type=user&actor=%2F%2Felsewhere.example%2F%3Fa%26b%23c",
	);
	expect(writes).toBe(4);
	expect((await decision({ mode: "test" })).headers.get("location")).toContain(
		"&mode=test",
	);
	expect((await decision({ mode: "bogus" })).status).toBe(400);
});
