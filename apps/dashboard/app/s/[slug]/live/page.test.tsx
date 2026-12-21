import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const lookupSite = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/owner", () => ({ ownerSession: async () => null }));
vi.mock("@/lib/sites", () => ({ lookupSite }));
vi.mock("next/navigation", () => ({
	notFound: () => {
		throw new Error("not found");
	},
}));
vi.mock("@/components/live-activity", () => ({
	LiveActivity: ({ id }: { id: string }) => <section data-live={id} />,
}));

import LivePage from "./page";

const page = () => LivePage({ params: Promise.resolve({ slug: "store" }) });

describe("Live", () => {
	it.each(["privacy", "extended"])(
		"uses only the resolved site's id in %s mode",
		async (analyticsMode) => {
			lookupSite.mockResolvedValueOnce({
				status: "found",
				analyticsMode,
				id: "resolved-id",
				site: {
					slug: "store",
					name: "Store",
					hostnames: ["store.example", "other.example"],
				},
			});
			const html = renderToStaticMarkup(await page());
			expect(lookupSite).toHaveBeenCalledWith("store");
			expect(html).toMatch(
				/<h1[^>]*>.*store\.example.*class="sr-only">Store<\/bdi><\/h1>/,
			);
			expect(html).toContain('data-live="resolved-id"');
			expect(html).not.toMatch(
				/other\.example|Date range|data-freshness|>store</,
			);
		},
	);

	it("falls back to the saved name as text if the site has no domain", async () => {
		lookupSite.mockResolvedValueOnce({
			status: "found",
			id: "resolved-id",
			site: { slug: "store", name: "<img>", hostnames: [] },
		});
		const html = renderToStaticMarkup(await page());
		expect(html).toContain("&lt;img&gt;");
		expect(html).not.toContain("<img");
	});

	it("returns not found for an unknown site", async () => {
		lookupSite.mockResolvedValueOnce({ status: "missing" });
		await expect(page()).rejects.toThrow("not found");
	});

	it("does not start activity or show zero when lookup fails", async () => {
		lookupSite.mockResolvedValueOnce({ status: "unavailable" });
		const html = renderToStaticMarkup(await page());
		expect(html).toContain("This site could not be looked up.");
		expect(html).not.toMatch(/data-live|>0</);
	});
});
