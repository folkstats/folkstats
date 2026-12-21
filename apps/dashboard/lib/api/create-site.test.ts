import { afterEach, expect, it, vi } from "vitest";
import { createSiteApi, PermissionError } from "./server";

const input = {
	name: "Shop",
	slug: "shop",
	hostname: "shop.test",
	time_zone: "Europe/Stockholm",
	analytics_mode: "extended",
	require_consent: false,
	respect_gpc: true,
} as const;
const { name, slug, hostname, time_zone, ...settings } = input;
const body = {
	name,
	slug,
	hostnames: [hostname],
	time_zone,
	base_currency: "USD",
	settings,
};
const saved = {
	...body,
	id: crypto.randomUUID(),
	site_key: "public",
	archived_at: null,
	demo: false,
	settings: { ...settings, identity_mode: "cookieless", retention_months: 24 },
};
afterEach(() => vi.unstubAllGlobals());

function browser(reply: unknown, status = 201) {
	const send = vi.fn(async (_: Request) => Response.json(reply, { status }));
	vi.stubGlobal("window", { location: { origin: "https://studio.test" } });
	vi.stubGlobal("fetch", send);
	return send;
}

it("creates only one site on the owner's origin with CSRF and no extra fields", async () => {
	const send = browser(saved);
	const draft = {
		...input,
		hostnames: ["extra.test"],
		base_currency: "EUR",
		identity_mode: "persistent",
		settings: { email: {} },
		archived: true,
	};
	await expect(createSiteApi("synthetic", draft)).resolves.toBe("created");
	expect(send).toHaveBeenCalledTimes(1);
	const request = send.mock.calls[0]?.[0] as Request;
	expect([request.method, request.url]).toEqual([
		"POST",
		"https://studio.test/v1/sites",
	]);
	expect(request.headers.get("x-csrf-token")).toBe("synthetic");
	expect(request.headers.has("authorization")).toBe(false);
	expect(request.redirect).toBe("error");
	expect(request.credentials).toBe("same-origin");
	expect(await request.json()).toStrictEqual(body);
});

it("requires a browser and owner CSRF before making a request", () => {
	expect(() => createSiteApi("synthetic", input)).toThrow(PermissionError);
	const send = browser(saved);
	expect(() => createSiteApi("", input)).toThrow(PermissionError);
	expect(send).not.toHaveBeenCalled();
});

it.each([
	{ slug: "other" },
	{ name: "other" },
	{ hostnames: ["extra.test"] },
	{ hostnames: [hostname, "extra.test"] },
	{ id: "" },
	{ site_key: "" },
	{ time_zone: "UTC" },
	{ archived_at: "today" },
	{ demo: true },
	{ settings: { ...saved.settings, analytics_mode: "privacy" } },
	{ settings: { ...saved.settings, require_consent: true } },
	{ settings: { ...saved.settings, respect_gpc: false } },
	{ settings: { ...saved.settings, identity_mode: "persistent" } },
	{ settings: { ...saved.settings, retention_months: null } },
])(
	"rejects a response that changes the site or decisions %#",
	async (change) => {
		browser({ ...saved, ...change });
		await expect(createSiteApi("synthetic", input)).rejects.toThrow();
	},
);

it.each([
	[409, "slug", "slug"],
	[409, "hostnames", "domain"],
	[400, "time_zone", "zone"],
	[400, "unknown", "invalid"],
] as const)(
	"returns only the fixed recovery for %s %s",
	async (status, field, expected) => {
		browser({ error: { fields: [field], message: "do not display" } }, status);
		await expect(createSiteApi("synthetic", input)).resolves.toBe(expected);
	},
);
it.each([401, 403])("reports an expired session for %s", async (status) => {
	browser({}, status);
	await expect(createSiteApi("synthetic", input)).rejects.toThrow(
		PermissionError,
	);
});
