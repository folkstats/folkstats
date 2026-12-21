import { randomBytes, randomUUID } from "node:crypto";
import { normalizeTrackingPlan } from "@folkstats/core";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { serverFor } from "./server.js";

const keyId = "testkey00001";
const token = `mmk_${keyId}_${randomBytes(32).toString("base64url")}`;
const siteId = randomUUID();
const origin = "http://127.0.0.1:3210";
const env = {
	METRICS_URL: origin,
	METRICS_API_KEY: token,
	METRICS_SITE_ID: siteId,
};
const site = {
	id: siteId,
	slug: "studio",
	site_key: `mm_${"0".repeat(32)}`,
	archived_at: null,
	hostnames: ["studio.test"],
	time_zone: "UTC",
	name: "Private site name",
	settings: {
		analytics_mode: "privacy",
		identity_mode: "cookieless",
		require_consent: true,
		respect_gpc: true,
		excluded_paths: ["/private"],
		allowed_params: [],
		strict: false,
		email: { recipients: ["private@example.test"] },
	},
};
const path = `/v1/sites/${siteId}`;
const session = async (setup = false) => {
	const server = serverFor({
		...env,
		...(setup ? { METRICS_MCP_SETUP: "true" } : {}),
	});
	const [s, c] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: "local-test", version: "1" });
	await server.connect(s);
	await client.connect(c);
	clients.push(client);
	const call = (name: string, args: Record<string, unknown> = {}) =>
		client.callTool({ name, arguments: args }) as Promise<{
			isError?: boolean;
			structuredContent?: Record<string, unknown>;
		}>;
	return { client, call };
};
const clients: Client[] = [];
let events: Record<string, unknown>;
let fields: Record<string, unknown>;
let admin: object;
const writes: { path: string; body: Record<string, unknown> }[] = [];
const send = vi.fn(async (req: Request) => {
	const url = new URL(req.url);
	if (
		url.origin !== origin ||
		req.redirect !== "error" ||
		req.headers.get("authorization") !== `Bearer ${token}`
	)
		throw new Error("unsafe");
	if (url.pathname === path) return Response.json(site);
	if (url.pathname === "/v1/keys") return Response.json({ keys: [admin] });
	if (req.method !== "GET")
		writes.push({
			path: url.pathname,
			body: (await req.clone().json()) as Record<string, unknown>,
		});
	if (url.pathname === `${path}/tracking-plan`) {
		if (req.method === "PUT") {
			const body = (await req.json()) as { events: Record<string, unknown> };
			events = normalizeTrackingPlan(
				body as Parameters<typeof normalizeTrackingPlan>[0],
			).events;
		}
		return Response.json({
			site_id: siteId,
			events,
			page_properties: fields,
			strict: false,
		});
	}
	if (url.pathname === `${path}/funnels` && req.method === "POST")
		return Response.json(await req.json(), { status: 201 });
	if (url.pathname.startsWith(`${path}/funnels/`))
		return new Response(null, { status: 404 });
	throw new Error("unhandled route");
});
beforeEach(() => {
	events = {};
	fields = {};
	writes.length = 0;
	send.mockClear();
	admin = {
		id: keyId,
		site_id: siteId,
		revoked_at: null,
		scopes: ["read", "manage"],
	};
	vi.stubGlobal("fetch", send);
});
afterEach(async () => {
	for (const client of clients.splice(0)) await client.close();
	vi.unstubAllGlobals();
});

it.each([
	{ METRICS_URL: "" },
	{ METRICS_URL: "http://example.test" },
	{ METRICS_URL: "https://owner@invalid.test" },
	{ METRICS_URL: "https://example.test/path" },
	{ METRICS_API_KEY: "" },
	{ METRICS_API_KEY: "bad" },
	{ METRICS_SITE_ID: "slug" },
	{ METRICS_MCP_SETUP: "yes" },
])("requires an explicit private handoff %#", (patch) => {
	expect(() => serverFor({ ...env, ...patch })).toThrow();
	expect(send).not.toHaveBeenCalled();
});
it("offers a native completion prompt, reports and previews without write access", async () => {
	const { client, call } = await session();
	const names = (await client.listTools()).tools.map((t) => t.name).sort();
	expect(names).toEqual([
		"check_tracking",
		"get_funnel",
		"get_overview",
		"get_site",
		"preview_funnel",
		"preview_goal",
	]);
	const prompt = await client.getPrompt({ name: "finish_setup" });
	expect(JSON.stringify(prompt)).toContain("check_tracking");
	expect(send).not.toHaveBeenCalled();
	const result = await call("get_site");
	expect(result.structuredContent).toMatchObject({
		slug: site.slug,
		site_key: site.site_key,
		require_consent: true,
		respect_gpc: true,
		excluded_paths: 1,
		setup_enabled: false,
	});
	expect(JSON.stringify(result)).not.toMatch(/mmk_|private|recipient/i);
	expect(send).toHaveBeenCalledTimes(1);
	expect(send.mock.calls[0]?.[0].url).toBe(origin + path);
	const preview = await call("preview_goal", { event: "signup" });
	expect(preview.structuredContent).toMatchObject({ can_confirm: false });
	expect(preview.structuredContent).not.toHaveProperty("preview_id");
	expect(writes).toEqual([]);
});
it("never sends an API request for client-selected sites, credentials or URLs", async () => {
	const { call } = await session();
	for (const input of [
		{ site_id: randomUUID() },
		{ url: "https://bad.example" },
		{ api_key: "dummy" },
	]) {
		await call("get_site", input).then(
			(r) => expect(r.isError).toBe(true),
			() => {},
		);
	}
	expect(send).not.toHaveBeenCalled();
});
it("withholds untrusted errors, redirects and mismatched or archived sites", async () => {
	const { call } = await session();
	for (const response of [
		Response.json({ ...site, id: randomUUID() }),
		Response.json({ ...site, archived_at: "today" }),
		Response.json({ ...site, time_zone: "Bad" }),
		Response.json({ ...site, slug: "not a slug" }),
		Response.json({ ...site, hostnames: ["do bad things"] }),
		Response.json({ error: { message: token } }, { status: 403 }),
		Response.redirect("https://unexpected.example"),
	]) {
		send.mockResolvedValueOnce(response);
		const result = await call("get_site");
		expect(result.isError).toBe(true);
		expect(JSON.stringify(result)).not.toMatch(/mmk_|unexpected|bad things/);
	}
	send.mockRejectedValueOnce(new Error(token));
	expect(JSON.stringify(await call("get_site"))).not.toContain(token);
});
it("requires a one-site read and manage key for a confirmable preview", async () => {
	const { call } = await session(true);
	for (const invalid of [
		{ site_id: null },
		{ site_id: randomUUID() },
		{ revoked_at: "today" },
		{ scopes: ["read"] },
		{ scopes: ["read", "manage", "ingest"] },
	]) {
		const former = admin;
		admin = { ...former, ...invalid };
		const result = await call("preview_goal", { event: "signup" });
		expect(result.isError).toBe(true);
		admin = former;
	}
	expect(writes).toEqual([]);
});
it("previews only an empty plan, consumes a preview once and refuses changes after preview", async () => {
	const { call } = await session(true);
	const plan = () => call("preview_goal", { event: "signup" });
	const first = (await plan()).structuredContent?.preview_id;
	expect(first).toBeTruthy();
	const confirm = (preview_id: unknown) =>
		call("confirm_setup", { preview_id });
	const second = (await plan()).structuredContent?.preview_id;
	expect((await confirm(first)).isError).toBe(true);
	fields = { page_id: {} };
	expect((await confirm(second)).isError).toBe(true);
	expect((await plan()).isError).toBe(true);
	fields = {};
	expect((await confirm(second)).isError).toBe(true);
	const ticket = (await plan()).structuredContent?.preview_id;
	expect(writes).toEqual([]);
	const results = await Promise.all([confirm(ticket), confirm(ticket)]);
	expect(results.filter((x) => !x.isError)).toHaveLength(1);
	expect(writes).toEqual([
		{
			path: `${path}/tracking-plan`,
			body: {
				only_if_empty: true,
				events: {
					signup: { description: expect.any(String), conversion: true },
				},
			},
		},
	]);
	expect((await plan()).isError).toBe(true);
});
it("creates only a new two-step funnel ending in a declared event", async () => {
	const { call } = await session(true);
	const args = { slug: "pricing", path: "/pricing", event: "signup" };
	const preview = () => call("preview_funnel", args);
	expect((await preview()).isError).toBe(true);
	events = { signup: { properties: {}, description: "private" } };
	const result = await preview();
	expect(result.structuredContent).toMatchObject({ can_confirm: true });
	expect(JSON.stringify(result)).not.toContain("private");
	expect(writes).toEqual([]);
	const confirmed = await call("confirm_setup", {
		preview_id: result.structuredContent?.preview_id,
	});
	expect(confirmed.isError).not.toBe(true);
	expect(writes).toEqual([
		{
			path: `${path}/funnels`,
			body: {
				slug: "pricing",
				name: expect.any(String),
				steps: [{ path: "/pricing" }, { event: "signup" }],
				window_days: 7,
				managed_by: "dashboard",
			},
		},
	]);
});
it("expires previews after five minutes", async () => {
	const { call } = await session(true);
	const preview_id = (await call("preview_goal", { event: "signup" }))
		.structuredContent?.preview_id;
	expect(preview_id).toBeTruthy();
	const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 301000);
	try {
		expect((await call("confirm_setup", { preview_id })).isError).toBe(true);
	} finally {
		now.mockRestore();
	}
	expect(writes).toEqual([]);
});

it("rejects a changed exclusion even when the number of exclusions stays the same", async () => {
	const { call } = await session(true);
	const preview = await call("preview_goal", { event: "signup" });
	send.mockResolvedValueOnce(
		Response.json({
			...site,
			settings: { ...site.settings, excluded_paths: ["/pricing"] },
		}),
	);
	expect(
		(
			await call("confirm_setup", {
				preview_id: preview.structuredContent?.preview_id,
			})
		).isError,
	).toBe(true);
	expect(writes).toEqual([]);
});
it("refuses excluded, normalized and overly long paths before offering a preview", async () => {
	const { call } = await session(true);
	events = { signup: { properties: {}, description: "private" } };
	for (const value of ["/private", "/a/../pricing", "/part".repeat(41)]) {
		const result = await call("preview_funnel", {
			event: "signup",
			slug: "test",
			path: value,
		}).catch(() => ({ isError: true }));
		expect(result.isError).toBe(true);
	}
	expect(writes).toEqual([]);
});
it("does not claim success when a different goal comes back", async () => {
	const { call } = await session(true);
	const preview = await call("preview_goal", { event: "signup" });
	const responder = send.getMockImplementation();
	if (!responder) throw new Error();
	send.mockImplementation(async (req) => {
		const result = await responder(req);
		if (req.method !== "PUT") return result;
		return Response.json({
			...((await result.json()) as object),
			events: {
				signup: { description: "other", conversion: true, properties: {} },
			},
		});
	});
	try {
		const result = await call("confirm_setup", {
			preview_id: preview.structuredContent?.preview_id,
		});
		expect(result.isError).toBe(true);
		expect(writes).toHaveLength(1);
	} finally {
		send.mockImplementation(responder);
	}
});
it("refuses to report setup enabled when the key is too broad", async () => {
	const { call } = await session(true);
	admin = { ...admin, site_id: null };
	expect((await call("get_site")).isError).toBe(true);
});
