import { afterEach, expect, it, vi } from "vitest";
import { funnelApi, PermissionError } from "./server";

const id = crypto.randomUUID();
const revision = crypto.randomUUID();
const csrf = crypto.randomUUID();
const origin = "http://127.0.0.1:45874";
const definition = {
	name: "Trial",
	slug: "trial",
	purpose: "activation" as const,
	window_days: 14,
	steps: [
		{ path: "/" },
		{ event: "try", filters: [{ key: "paid", value: false }] },
	],
};
const saved = { ...definition, managed_by: "dashboard" as const, revision };

function browser() {
	vi.stubGlobal("window", { location: { origin } });
	return funnelApi(id, csrf);
}
afterEach(() => vi.unstubAllGlobals());

it("keeps all three writes same origin, rejects redirects, and projects only allowed fields", async () => {
	const seen: Request[] = [];
	const bodies: unknown[] = [];
	vi.stubGlobal("fetch", async (req: Request) => {
		seen.push(req);
		const body = await req.json();
		bodies.push(body);
		if (req.method === "PATCH")
			return Response.json({ id, settings: body.settings });
		return Response.json(saved, { status: req.method === "POST" ? 201 : 200 });
	});
	const api = browser();
	const injected = {
		...saved,
		managed_by: "config",
		extra: "bad",
		steps: [
			{ path: "/", extra: true },
			{ event: "try", filters: [{ key: "paid", value: false, extra: "bad" }] },
		],
	};
	expect(await api.save(injected, null)).toBeNull();
	expect(await api.save(injected, saved)).toBeNull();
	expect(await api.primary("trial")).toBeNull();
	expect(await api.primary(null)).toBeNull();
	const path = `${origin}/v1/sites/${id}`;
	expect(seen.map((r) => [r.method, r.url])).toEqual([
		["POST", `${path}/funnels`],
		["PUT", `${path}/funnels/trial?if_revision=${revision}`],
		["PATCH", path],
		["PATCH", path],
	]);
	for (const req of seen) {
		expect(req.headers.get("x-csrf-token")).toBe(csrf);
		expect(req.headers.has("authorization")).toBe(false);
		expect(req.credentials).toBe("same-origin");
		expect(req.redirect).toBe("error");
	}
	expect(bodies).toEqual([
		definition,
		definition,
		{ settings: { primary_funnel: "trial" } },
		{ settings: { primary_funnel: null } },
	]);
});

it("refuses server use, missing CSRF, ownership changes, slug changes and missing revisions", async () => {
	const send = vi.fn();
	vi.stubGlobal("fetch", send);
	expect(() => funnelApi(id, csrf)).toThrow(PermissionError);
	const api = browser();
	expect(() => funnelApi(id, "")).toThrow(PermissionError);
	for (const existing of [
		{ ...saved, managed_by: "config" as const },
		{ ...saved, slug: "other" },
		{ ...saved, revision: "" },
	]) {
		await expect(api.save(definition, existing)).rejects.toThrow();
	}
	expect(send).not.toHaveBeenCalled();
});

it("distinguishes stale edits from slug conflicts and rejects mismatched replies", async () => {
	vi.stubGlobal("fetch", async () => Response.json({}, { status: 409 }));
	const api = browser();
	expect(await api.save(definition, saved)).toMatch(/changed/);
	expect(await api.save(definition, null)).toMatch(/slug/);
	vi.stubGlobal("fetch", async () => Response.json({ ...saved, steps: [] }));
	await expect(browser().save(definition, saved)).rejects.toThrow();
	vi.stubGlobal("fetch", async () =>
		Response.json({ id, settings: { primary_funnel: "other" } }),
	);
	await expect(browser().primary("trial")).rejects.toThrow();
});
