import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import * as module from "./server";

afterEach(() => vi.unstubAllGlobals());
it("scopes owner Search requests, prevents redirects and rejects an unexpected site or property (#448)", async () => {
	expect(module).toHaveProperty("searchApi");
	const id = randomUUID(),
		csrf = randomUUID(),
		revision = randomUUID(),
		origin = "https://studio.test";
	const grant = {
		site_id: id,
		revision,
		property: "https://studio.test/",
		hosts: ["studio.test"],
		state: "connected",
	};
	const sync = {
		...grant,
		connection_id: randomUUID(),
		state: "done",
		pending_days: [],
		data_through: "2026-10-31",
	};
	const calls: Request[] = [];
	let reply: unknown = grant;
	vi.stubGlobal("window", { location: { origin } });
	vi.stubGlobal("fetch", async (r: Request) => {
		calls.push(r);
		return Response.json(reply);
	});
	const signal = new AbortController().signal;
	const make = (extended = true) =>
		module.searchApi({ id, csrf, extended }, signal);
	expect(() =>
		module.searchApi({ id, csrf: "", extended: true }, signal),
	).toThrow(module.PermissionError);
	const api = make();
	const selected = await api.grant();
	reply = sync;
	const active = await api.sync(selected);
	const dates = { from: "2026-10-25", to: "2026-10-31" };
	const selection = {
		...dates,
		sort: "impressions" as const,
		offset: 0,
		touch: "first" as const,
		term: "DO NOT FORWARD",
	};
	reply = { site_id: randomUUID() };
	await expect(api.report(active, selection)).rejects.toThrow();
	const n = calls.length;
	await expect(make(false).terms(active, selection)).rejects.toThrow(
		module.PermissionError,
	);
	expect(calls).toHaveLength(n);
	reply = { ...selection, site_id: id, property: "https://other.test/" };
	await expect(api.terms(active, selection)).rejects.toThrow();
	expect(calls.map((r) => r.url)).toEqual(
		[
			"search-console",
			"search-console/sync",
			"query/search-console",
			"search-console/terms",
		].map((path) => `${origin}/v1/sites/${id}/${path}`),
	);
	for (const r of calls) {
		expect(r.redirect).toBe("error");
		expect(r.credentials).toBe("same-origin");
		expect(r.cache).toBe("no-store");
		if (r.method === "POST") expect(r.headers.get("x-csrf-token")).toBe(csrf);
	}
	expect(await calls[2]?.json()).toEqual({
		...dates,
		compare: true,
		touch: "first",
		sort: "impressions",
		offset: 0,
	});
	expect(await calls[3]?.json()).toEqual({
		...dates,
		compare: true,
		revision,
		confirm: true,
	});
	reply = { ...grant, site_id: randomUUID() };
	await expect(api.grant()).rejects.toThrow();
});

it("keeps live results bound to the exact site, property, revision, connection and both periods (#448)", async () => {
	const id = randomUUID(),
		csrf = randomUUID(),
		token = randomUUID();
	const property = "https://study.test/";
	const grant = {
		site_id: id,
		property,
		revision: token,
		state: "connected",
		hosts: ["study.test"],
	};
	const sync = {
		...grant,
		state: "done",
		connection_id: randomUUID(),
		pending_days: [],
	};
	const selection = {
		from: "2026-10-25",
		to: "2026-10-31",
		sort: "impressions" as const,
		offset: 0,
		touch: "first" as const,
	};
	const dates = { from: selection.from, to: selection.to };
	const previous = { from: "2026-10-18", to: "2026-10-24" };
	const report = {
		site_id: id,
		property,
		...selection,
		current: dates,
		previous,
		changes: {},
		zone: "America/Los_Angeles",
		mode: "extended",
		pages: [],
	};
	const windowData = {
		site_id: id,
		property,
		scope: "overall",
		aggregation: "byProperty",
		terms: [{ term: "sample" }],
	};
	const terms = {
		...windowData,
		...dates,
		previous: { ...windowData, ...previous },
		comparisons: [],
	};
	let latest: object = sync;
	let response: object = report;
	vi.stubGlobal("window", { location: { origin: "https://studio.test" } });
	vi.stubGlobal("fetch", async (r: Request) =>
		Response.json(
			r.method === "POST"
				? response
				: r.url.endsWith("/sync")
					? latest
					: { ...grant, revision: Reflect.get(latest, "revision") },
		),
	);
	const api = module.searchApi(
		{ id, csrf, extended: true },
		new AbortController().signal,
	);
	const active = await api.sync(await api.grant());
	await expect(api.report(active, selection)).resolves.toEqual(report);
	for (const bad of [
		{ mode: "privacy" },
		{
			property: "https://other.test/",
			current: { ...dates, property },
			previous: { ...previous, property },
		},
		{ previous: dates },
		{ pages: [{ host: null, path: 5 }] },
	]) {
		response = { ...report, ...bad };
		await expect(api.report(active, selection)).rejects.toThrow(
			module.SearchChanged,
		);
	}
	response = terms;
	await expect(api.terms(active, selection)).resolves.toEqual(terms);
	for (const bad of [
		{ site_id: randomUUID() },
		{ property: "https://other.test/" },
		{ previous: { ...terms.previous, site_id: randomUUID() } },
		{ previous: { ...terms.previous, ...dates } },
		{ comparisons: [{ term: {} }] },
		{ terms: [{ term: "x".repeat(201) }] },
		{ terms: [{ term: "copy" }, { term: "copy" }] },
	]) {
		response = { ...terms, ...bad };
		await expect(api.terms(active, selection)).rejects.toThrow(
			module.SearchChanged,
		);
	}
	response = terms;
	for (const changed of [
		{ connection_id: randomUUID() },
		{ revision: randomUUID() },
		{ state: "blocked" },
		{ failure: "quota" },
		{ next_day: previous.from },
		{ today: "2026-11-02" },
		{ delay_days: 7 },
		{ retry_at: "2026-11-03T03:21:00.000Z" },
		{ pending_days: [selection.from] },
		{ last_success: "2026-11-02T03:21:00.000Z" },
	]) {
		latest = { ...sync, ...changed };
		await expect(api.terms(active, selection)).rejects.toThrow(
			module.SearchChanged,
		);
	}
});

it("binds Search setup and removal to the owner, current site and reviewed choices (#508)", async () => {
	const id = randomUUID(),
		csrf = randomUUID(),
		revision = randomUUID(),
		flow_id = randomUUID();
	const hosts = ["site.test"],
		property = "https://site.test/";
	const origin = "https://studio.test";
	const active = {
		site_id: id,
		property,
		hosts,
		revision,
		state: "connected" as const,
		checked_at: null,
	};
	const initial = {
		...active,
		state: "disconnected" as const,
		property: null,
		revision: null,
	};
	const idle = {
		site_id: id,
		property: null,
		hosts,
		enabled: true,
		state: "idle",
		method: null,
		properties: [],
		flow_id: null,
		expires_at: null,
		schedule: "manual",
		refresh_days: 5,
	};
	const ready = {
		...idle,
		state: "ready",
		properties: [property],
		flow_id,
		expires_at: new Date(Date.now() + 600000).toISOString(),
	};
	const calls: Request[] = [];
	let reply: unknown = ready;
	vi.stubGlobal("window", { location: { origin } });
	vi.stubGlobal("fetch", async (r: Request) => {
		calls.push(r);
		return Response.json(reply);
	});
	const api = module.searchApi(
		{ id, csrf, extended: false },
		new AbortController().signal,
	);
	const review = await api.oauth(initial);
	const selected = {
		property,
		schedule: "daily" as const,
		refresh_days: 3,
		term: "discard",
	};
	reply = active;
	await api.confirm(review, selected);
	reply = idle;
	await api.cancel(flow_id);
	reply = { ...initial, property };
	await api.disconnect(active);
	expect(calls.map((r) => `${r.method} ${r.url.slice(origin.length)}`)).toEqual(
		[
			`GET /v1/sites/${id}/search-console/oauth`,
			`POST /v1/sites/${id}/search-console/oauth/confirm`,
			`POST /v1/sites/${id}/search-console/oauth/cancel`,
			`DELETE /v1/sites/${id}/search-console`,
		],
	);
	for (const r of calls) {
		expect(r.redirect).toBe("error");
		expect(r.credentials).toBe("same-origin");
		expect(r.cache).toBe("no-store");
		if (r.method !== "GET") expect(r.headers.get("x-csrf-token")).toBe(csrf);
	}
	expect(await calls[1]?.json()).toEqual({
		flow_id,
		property,
		schedule: "daily",
		refresh_days: 3,
	});
	expect(await calls[2]?.json()).toEqual({ flow_id });
	expect(await calls[3]?.json()).toEqual({ property, hosts, revision });
	const count = calls.length;
	for (const changed of [
		{ site_id: randomUUID() },
		{ enabled: false },
		{ state: "pending" as const },
		{ flow_id: null },
		{ properties: [] },
		{ expires_at: "2020-01-01T00:00:00Z" },
	]) {
		await expect(
			api.confirm({ ...review, ...changed }, selected),
		).rejects.toThrow(module.SearchChanged);
	}
	await expect(
		api.disconnect({ ...active, site_id: randomUUID() }),
	).rejects.toThrow(module.SearchChanged);
	await expect(api.disconnect(initial)).rejects.toThrow(module.SearchChanged);
	expect(calls).toHaveLength(count);
	for (const mismatch of [
		{ site_id: randomUUID() },
		{ hosts: ["other.test"] },
		{ property },
		{ properties: ["https://other.test/"] },
		{ properties: ["<script>"] },
		{ properties: [property, property] },
		{ properties: [] },
		{ flow_id: null },
		{ enabled: "true" },
		{ schedule: "hourly" },
		{ refresh_days: 0 },
		{ refresh_days: 8 },
		{ enabled: false },
		{ method: "unknown" },
		{ state: "idle", properties: [] },
		{ expires_at: "invalid" },
	]) {
		reply = { ...ready, ...mismatch };
		await expect(api.oauth(initial)).rejects.toThrow(module.SearchChanged);
	}
	for (const failure of [
		{ state: "denied" },
		{ site_id: randomUUID() },
		{ property: "https://other.test/" },
		{ hosts: [] },
		{ revision: null },
	]) {
		reply = { ...active, ...failure };
		await expect(api.confirm(review, selected)).rejects.toThrow(
			module.SearchChanged,
		);
	}
	reply = active;
	await expect(api.disconnect(active)).rejects.toThrow(module.SearchChanged);
	reply = { ...active, state: "disconnected" };
	await expect(api.disconnect(active)).rejects.toThrow(module.SearchChanged);
	reply = { ...idle, state: "pending" };
	await expect(api.cancel(flow_id)).rejects.toThrow(module.SearchChanged);
});

it("accepts only the Google consent endpoint and exact read-only callback for a user-initiated handoff (#508)", async () => {
	const id = randomUUID(),
		csrf = randomUUID(),
		flow_id = randomUUID();
	const origin = "https://studio.test";
	const endpoint = "https://accounts.google.com/o/oauth2/v2/auth";
	const params = new URLSearchParams({
		response_type: "code",
		client_id: "sample.apps.googleusercontent.com",
		redirect_uri: `${origin}/v1/search-console/oauth/callback`,
		access_type: "offline",
		prompt: "consent",
		code_challenge_method: "S256",
		scope: "https://www.googleapis.com/auth/webmasters.readonly",
		state: "s".repeat(43),
		code_challenge: "c".repeat(43),
	});
	const expected = `${endpoint}?${params}`;
	let url = expected;
	vi.stubGlobal("window", { location: { origin } });
	vi.stubGlobal("fetch", async (r: Request) => {
		expect(r.url).toBe(`${origin}/v1/sites/${id}/search-console/oauth/start`);
		expect(r.method).toBe("POST");
		expect(await r.json()).toEqual({});
		expect(r.headers.get("x-csrf-token")).toBe(csrf);
		expect(r.redirect).toBe("error");
		expect(r.credentials).toBe("same-origin");
		expect(r.cache).toBe("no-store");
		return Response.json({ site_id: id, url, flow_id });
	});
	const api = module.searchApi(
		{ id, csrf, extended: false },
		new AbortController().signal,
	);
	expect((await api.start()).url).toBe(expected);
	for (url of [
		"javascript:alert(1)",
		expected.replace("https:", "http:"),
		expected.replace(".com", ".com.example"),
		expected.replace("google.com", "google.org"),
		expected.replace("/v2/", "/v3/"),
		expected.replace("accounts.", "name@accounts."),
		expected.replace("/v2/", "/redirect/"),
		`${expected}#fragment`,
		`${expected}&state=duplicate`,
		`${expected}&login_hint=extra`,
		expected.replace("studio.test", "other.test"),
		expected.replace("sample.apps", "bad!.apps"),
		expected.replace("readonly", "write"),
		expected.replace("S256", "plain"),
		expected.replace("consent", "none"),
		expected.replace("offline", "online"),
		expected.replace("=code", "=token"),
		expected.replace("s".repeat(43), ""),
		expected.replace("c".repeat(43), ""),
	])
		await expect(api.start()).rejects.toThrow(module.SearchChanged);
});

it("cannot enable managed imports by passing a callback to the standalone client (#628)", async () => {
	const id = randomUUID();
	const origin = "https://studio.test";
	vi.stubGlobal("window", { location: { origin } });
	const send = vi.fn();
	vi.stubGlobal("fetch", send);
	const api = module.searchApi(
		{
			id,
			csrf: randomUUID(),
			extended: false,
			searchOrigin: "https://callback.test",
		},
		new AbortController().signal,
	);
	expect(api.imports).toBeUndefined();
	expect(send).not.toHaveBeenCalled();
});
