import { describe, expect, it } from "vitest";
import { decideHome } from "./home";
import type { SitesView } from "./sites-view";

const DEFAULT: SitesView = {
	q: "",
	sort: "visitors",
	direction: "desc",
	archived: false,
};
const site = (slug: string, archived_at: string | null = null) => ({
	slug,
	archived_at,
});

describe("what the home page does", () => {
	it("goes straight to the one site of an install that has one that is not archived", () => {
		expect(decideHome({ sites: [site("shop")], view: DEFAULT })).toEqual({
			kind: "redirect",
			slug: "shop",
		});
	});

	it("shows the list for two sites, and for one that is archived", () => {
		expect(
			decideHome({ sites: [site("a"), site("b")], view: DEFAULT }),
		).toEqual({ kind: "list" });
		expect(
			decideHome({ sites: [site("a", "2026-12-01T00:00:00Z")], view: DEFAULT }),
		).toEqual({ kind: "list" });
	});

	it("shows how to add a site for an install with none", () => {
		expect(decideHome({ sites: [], view: DEFAULT })).toEqual({ kind: "empty" });
	});

	it("never redirects or calls the install empty when the person is searching or looking at archived sites", () => {
		for (const view of [
			{ ...DEFAULT, q: "shop" },
			{ ...DEFAULT, archived: true },
		]) {
			expect(decideHome({ sites: [site("shop")], view })).toEqual({
				kind: "list",
			});
			expect(decideHome({ sites: [], view })).toEqual({ kind: "list" });
		}
		// A sort alone is still the whole install.
		expect(
			decideHome({
				sites: [site("shop")],
				view: { ...DEFAULT, sort: "name", direction: "asc" },
			}),
		).toEqual({ kind: "redirect", slug: "shop" });
	});

	it("says the list is not available when it could not be read, which is not an empty install", () => {
		expect(decideHome({ sites: null, view: DEFAULT })).toEqual({
			kind: "unavailable",
		});
	});

	it("does not redirect to a slug that breaks the server's rule", () => {
		for (const slug of ["Bad_Slug", "a/b", "..", "", "-x", "x".repeat(64)]) {
			expect(decideHome({ sites: [site(slug)], view: DEFAULT })).toEqual({
				kind: "list",
			});
		}
	});
});
