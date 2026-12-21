import { afterEach, expect, it, vi } from "vitest";
import { setupDetails } from "./onboarding";

const GET = vi.hoisted(() => vi.fn());
vi.mock("./api/owner", () => ({ serverApi: async () => ({ GET }) }));
const settings = {
	analytics_mode: "privacy",
	identity_mode: "cookieless",
	require_consent: false,
	respect_gpc: true,
	allowed_params: [],
	excluded_paths: [],
};
const info = {
	id: crypto.randomUUID(),
	slug: "shop",
	hostnames: ["shop.test"],
	site_key: `mm_${"1".repeat(32)}`,
	settings,
};
const site = {
	...info,
	archived_at: null,
	time_zone: "UTC",
};
afterEach(() => GET.mockReset());
it("projects only installation fields from the exact active site", async () => {
	GET.mockResolvedValue({
		data: {
			sites: [
				{ ...site, slug: "shop-two" },
				{ ...site, name: "private", settings: { ...settings, email: {} } },
			],
		},
	});
	expect(await setupDetails("shop")).toEqual({
		id: site.id,
		timeZone: "UTC",
		site: info,
	});
});
it("withholds setup on an invalid slug, archive, missing site or failed read", async () => {
	expect(await setupDetails("../shop")).toBe("missing");
	expect(GET).not.toHaveBeenCalled();
	GET.mockResolvedValue({
		data: {
			sites: [
				{ ...site, archived_at: "today" },
				{ ...site, slug: "shop-two" },
			],
		},
	});
	expect(await setupDetails("shop")).toBe("missing");
	GET.mockResolvedValue({ data: { sites: [{ ...site, id: [site.id] }] } });
	expect(await setupDetails("shop")).toBe("unavailable");
	GET.mockRejectedValue(new Error("network"));
	expect(await setupDetails("shop")).toBe("unavailable");
	GET.mockResolvedValue({ data: { sites: [{ ...site, settings: null }] } });
	expect(await setupDetails("shop")).toBe("unavailable");
});
