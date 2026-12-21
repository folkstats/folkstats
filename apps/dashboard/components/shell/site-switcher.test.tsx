// @vitest-environment jsdom
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SiteSwitcher } from "./site-switcher";

const sites = [
	{ slug: "shop", name: "The shop" },
	{ slug: "blog", name: "Blog" },
	{ slug: "docs", name: "Documentation" },
];

function open() {
	fireEvent.click(screen.getByRole("button", { name: /site/i }));
}

describe("SiteSwitcher", () => {
	it("keeps the list reachable for a one-site owner", () => {
		render(<SiteSwitcher sites={sites.slice(0, 1)} current="shop" />);
		open();
		expect(
			screen.getByRole("link", { name: "All sites" }).getAttribute("href"),
		).toBe("/?sites=all");
	});

	it("shows the current site on the button", () => {
		render(<SiteSwitcher sites={sites} current="blog" />);
		expect(screen.getByRole("button", { name: /site/i }).textContent).toContain(
			"Blog",
		);
	});

	it("names the current site in the button's accessible name", () => {
		render(<SiteSwitcher sites={sites} current="blog" />);
		expect(
			screen.getByRole("button", { name: /current one is Blog/ }),
		).toBeTruthy();
	});

	it("hides the browser's own clear button on the search box", () => {
		render(<SiteSwitcher sites={sites} current={null} />);
		open();
		expect(screen.getByRole("searchbox").className).toContain(
			"search-cancel-button",
		);
	});

	it("does not claim a site that the list lacks, and falls back to the slug when there is no list", () => {
		const { unmount } = render(<SiteSwitcher sites={sites} current="nope" />);
		expect(screen.getByRole("button", { name: /site/i }).textContent).toContain(
			"All sites",
		);
		unmount();
		render(<SiteSwitcher sites={null} current="nope" />);
		expect(screen.getByRole("button", { name: /site/i }).textContent).toContain(
			"nope",
		);
	});

	it("shows All sites when no site is current", () => {
		render(<SiteSwitcher sites={sites} current={null} />);
		expect(screen.getByRole("button", { name: /site/i }).textContent).toContain(
			"All sites",
		);
	});

	it("lists every site as a link to its own address", () => {
		render(<SiteSwitcher sites={sites} current={null} />);
		open();
		const links = screen.getAllByRole("link");
		expect(links.map((a) => a.getAttribute("href"))).toEqual([
			"/",
			"/s/shop",
			"/s/blog",
			"/s/docs",
		]);
	});

	it("searches by name and by slug, ignoring case", () => {
		render(<SiteSwitcher sites={sites} current={null} />);
		open();
		const search = screen.getByRole("searchbox");
		fireEvent.change(search, { target: { value: "DOC" } });
		expect(screen.getAllByRole("link").map((a) => a.textContent)).toEqual([
			"All sites",
			"Documentation",
		]);
		fireEvent.change(search, { target: { value: "sho" } });
		expect(screen.getAllByRole("link").map((a) => a.textContent)).toEqual([
			"All sites",
			"The shop",
		]);
	});

	it("also finds a site by one of its host names", () => {
		render(
			<SiteSwitcher
				sites={[
					{ slug: "shop", name: "The shop", hostnames: ["www.example.shop"] },
				]}
				current={null}
			/>,
		);
		open();
		fireEvent.change(screen.getByRole("searchbox"), {
			target: { value: "example.sh" },
		});
		expect(screen.getAllByRole("link").map((a) => a.textContent)).toEqual([
			"All sites",
			"The shop",
		]);
	});

	it("says when nothing matches", () => {
		render(<SiteSwitcher sites={sites} current={null} />);
		open();
		fireEvent.change(screen.getByRole("searchbox"), {
			target: { value: "zzz" },
		});
		expect(screen.getByText("No site matches.")).toBeTruthy();
	});

	it("says there are no sites yet, and not that nothing matched", () => {
		render(<SiteSwitcher sites={[]} current={null} />);
		open();
		expect(screen.getByText("No sites yet.")).toBeTruthy();
	});

	it("says the list is not available when it could not be read", () => {
		render(<SiteSwitcher sites={null} current={null} />);
		open();
		expect(
			screen.getByText("The list of sites is not available."),
		).toBeTruthy();
		expect(screen.queryByText("No sites yet.")).toBeNull();
	});

	it("marks the current site", () => {
		render(<SiteSwitcher sites={sites} current="docs" />);
		open();
		const current = screen
			.getAllByRole("link")
			.filter((a) => a.getAttribute("aria-current") === "page");
		expect(current.map((a) => a.textContent)).toEqual(["Documentation"]);
	});

	it("renders a hostile name as text and encodes a hostile slug in the address", () => {
		const hostile = [
			{ slug: "a/../b?x=1#y", name: "<img src=x onerror=alert(1)>" },
			{ slug: "javascript:alert(1)", name: "<script>alert(2)</script>" },
		];
		render(<SiteSwitcher sites={hostile} current={null} />);
		open();
		const list = screen.getByRole("list");
		expect(list.querySelector("img")).toBeNull();
		expect(list.querySelector("script")).toBeNull();
		expect(within(list).getByText("<img src=x onerror=alert(1)>")).toBeTruthy();
		const hrefs = screen
			.getAllByRole("link")
			.map((a) => a.getAttribute("href"));
		expect(hrefs).toContain("/s/a%2F..%2Fb%3Fx%3D1%23y");
		expect(hrefs).toContain("/s/javascript%3Aalert(1)");
		for (const href of hrefs) expect(href).toMatch(/^\/(s\/[^/?#:]*)?$/);
	});
});
