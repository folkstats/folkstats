// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const nav = vi.hoisted(() => ({
	pathname: "/s/shop",
	search: "",
	slug: undefined as string | undefined,
}));
vi.mock("next/navigation", () => ({
	useParams: () => ({ slug: nav.slug }),
	usePathname: () => nav.pathname,
	useSearchParams: () => new URLSearchParams(nav.search),
}));

import { DateRange } from "./date-range";
import { FilterChips } from "./filter-chips";
import { PageControls } from "./page-controls";
import { ReportToolbar } from "./report-toolbar";
import { SiteNav } from "./site-nav";
import { TopBar } from "./top-bar";

beforeEach(() => {
	nav.pathname = "/s/shop";
	nav.search = "";
	nav.slug = undefined;
});

describe("DateRange", () => {
	it("shows the report's complete days instead of highlighting the URL fallback", async () => {
		nav.pathname = "/s/shop/acquisition";
		nav.search = "filter=channel%3Aeq%3Asearch";
		render(
			<ReportToolbar
				name="Shop"
				hostname="shop.test"
				range={{
					kind: "dates",
					from: "2026-03-25",
					to: "2026-03-31",
					menuLabel: "Last 7 complete days",
				}}
				dates={null}
				count={1}
			>
				<span>Filters</span>
			</ReportToolbar>,
		);
		const button = screen.getByRole("button", { name: "Date range" });
		expect(button.textContent).toBe("2026-03-25 to 2026-03-31");
		fireEvent.click(button);
		const rolling = await screen.findByRole("link", { name: "Last 7 days" });
		expect(rolling.hasAttribute("aria-current")).toBe(false);
		expect(rolling.getAttribute("href")).toBe(
			"/s/shop/acquisition?filter=channel%3Aeq%3Asearch&range=7d",
		);
		expect(
			screen.getByText("Last 7 complete days").getAttribute("aria-current"),
		).toBe("true");
	});

	it("marks the default range and links to the others, keeping the filters", () => {
		nav.search = "filter=source%3Aeq%3Anews";
		render(<DateRange />);
		const links = screen.getAllByRole("link");
		expect(links.map((a) => a.textContent)).toEqual([
			"Today",
			"Yesterday",
			"7d",
			"30d",
			"90d",
		]);
		expect(
			links
				.filter((a) => a.getAttribute("aria-current") === "true")
				.map((a) => a.textContent),
		).toEqual(["7d"]);
		expect(links[3]?.getAttribute("href")).toBe(
			"/s/shop?filter=source%3Aeq%3Anews&range=30d",
		);
	});
	it("marks no preset for two dates, and a preset link drops them", () => {
		nav.search = "from=2026-11-10&to=2026-11-23&filter=source%3Aeq%3Anews";
		render(<DateRange />);
		const links = screen.getAllByRole("link");
		expect(links.some((a) => a.getAttribute("aria-current") === "true")).toBe(
			false,
		);
		// The control says the range in its own place.
		expect(screen.getByText("2026-11-10 to 2026-11-23")).toBeTruthy();
		expect(links[2]?.getAttribute("href")).toBe(
			"/s/shop?filter=source%3Aeq%3Anews&range=7d",
		);
	});
	it("marks the range in the address and ignores a value it does not know", () => {
		nav.search = "range=90d";
		const { unmount } = render(<DateRange />);
		expect(
			screen
				.getAllByRole("link")
				.find((a) => a.getAttribute("aria-current") === "true")?.textContent,
		).toBe("90d");
		unmount();
		nav.search = "range=%3Cscript%3E";
		render(<DateRange />);
		expect(
			screen
				.getAllByRole("link")
				.find((a) => a.getAttribute("aria-current") === "true")?.textContent,
		).toBe("7d");
	});
});

describe("FilterChips", () => {
	it("shows the current audience once even when Advanced is collapsed", () => {
		nav.search =
			"range=30d&filter=channel:eq:search&filter=device:eq:mobile&compare=0";
		render(
			<ReportToolbar
				showAudience
				name="Shop"
				hostname="shop.test"
				range={{ kind: "preset", preset: "30d" }}
				dates={null}
				count={3}
			>
				<span>Settings</span>
			</ReportToolbar>,
		);
		const advanced = screen.getByRole("button", { name: /^Advanced/ });
		expect(advanced.getAttribute("aria-expanded")).toBe("false");
		expect(screen.getByTestId("advanced-count").textContent).toBe("3");
		const filters = screen.getByRole("list", { name: "Filters" });
		expect(filters.querySelectorAll("li")).toHaveLength(2);
		const remove = screen.getByRole("link", {
			name: /Remove the filter Device is mobile/,
		});
		expect(remove.getAttribute("href")).toBe(
			"/s/shop?range=30d&filter=channel%3Aeq%3Asearch&compare=0",
		);
		fireEvent.click(advanced);
		expect(screen.getByRole("list", { name: "Filters" })).toBe(filters);
	});

	it("shows nothing without filters", () => {
		const { container } = render(<FilterChips />);
		expect(container.firstChild).toBeNull();
	});
	it("shows a hostile value as text, with the one link being the one that removes it", () => {
		nav.search = `filter=${encodeURIComponent("page_path:eq:<img src=x onerror=alert(1)>")}&filter=${encodeURIComponent("referrer_host:eq:javascript:alert(1)")}`;
		const { container } = render(<FilterChips />);
		expect(container.querySelector("img")).toBeNull();
		expect(screen.getByText("<img src=x onerror=alert(1)>")).toBeTruthy();
		expect(screen.getByText("javascript:alert(1)")).toBeTruthy();
		const links = screen.getAllByRole("link");
		expect(links).toHaveLength(2);
		for (const link of links) {
			expect(link.getAttribute("href")).toMatch(/^\/s\/shop(\?|$)/);
			expect(link.getAttribute("href")).not.toMatch(/javascript:/);
		}
		expect(links[0]?.getAttribute("href")).toBe(
			`/s/shop?${new URLSearchParams([["filter", "referrer_host:eq:javascript:alert(1)"]])}`,
		);
	});
});

describe("SiteNav", () => {
	it("keeps founder reports available while the basic views are collapsed", () => {
		nav.search = "range=30d&filter=channel:eq:search&step=2";
		render(<SiteNav extended={false} slug="shop" />);
		const group = screen.getByRole("button", { name: "Data views" });
		fireEvent.click(group);
		expect(group.getAttribute("aria-expanded")).toBe("false");
		expect(screen.queryByRole("link", { name: "Events" })).toBeNull();
		for (const name of ["Acquisition", "Conversion", "Changes"]) {
			expect(screen.getByRole("link", { name }).getAttribute("href")).toBe(
				`/s/shop/${name.toLowerCase()}?range=30d&filter=channel%3Aeq%3Asearch`,
			);
		}
		fireEvent.click(group);
		expect(screen.getByRole("link", { name: "Events" })).toBeTruthy();
		expect(screen.queryByRole("link", { name: "Revenue" })).toBeNull();
	});
	it("lists reports first and keeps setup links inside site settings", () => {
		render(<SiteNav extended slug="shop" />);
		expect(
			screen.queryByRole("link", { name: "Privacy & consent" }),
		).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Site settings" }));
		const links = screen.getAllByRole("link");
		expect(links.map((a) => a.textContent)).toEqual([
			"Overview",
			"Live",
			"Acquisition",
			"Conversion",
			"Changes",
			"Traffic",
			"Visitors",
			"Events",
			"Funnels",
			"Revenue",
			"Search",
			"Entry pages",
			"Sources",
			"Privacy & consent",
			"Email",
		]);
		expect(links.map((a) => a.getAttribute("href"))).toEqual([
			"/s/shop",
			"/s/shop/live",
			"/s/shop/acquisition",
			"/s/shop/conversion",
			"/s/shop/changes",
			"/s/shop/traffic",
			"/s/shop/visitors",
			"/s/shop/events",
			"/s/shop/funnels",
			"/s/shop/revenue",
			"/s/shop/search",
			"/s/shop?pages=entry#pages",
			"/s/shop?sources=source#sources",
			"/s/shop/privacy",
			"/s/shop/email",
		]);
		expect(links[0]?.getAttribute("aria-current")).toBe("page");
		expect(screen.queryByText("Settings")).toBeNull();
	});
	it("keeps jump results, pins and their links local to each site and mode", () => {
		nav.search = "range=7d&actor=secret&after=cursor";
		const view = render(<SiteNav extended slug="shop" />);
		fireEvent.click(
			screen.getByRole("button", { name: "Edit pinned reports" }),
		);
		fireEvent.click(screen.getByRole("button", { name: "Pin Revenue" }));
		expect(
			screen.getByRole("link", { name: "Pinned Revenue" }).getAttribute("href"),
		).toBe("/s/shop/revenue?range=7d");
		view.rerender(<SiteNav extended={false} slug="studio" />);
		expect(screen.queryByRole("link", { name: "Pinned Revenue" })).toBeNull();
		fireEvent.keyDown(document, { key: "/" });
		const input = screen.getByRole("searchbox", { name: "Find a page" });
		fireEvent.change(input, { target: { value: "revenue" } });
		expect(screen.getByText("No matching pages")).toBeTruthy();
		fireEvent.change(input, { target: { value: "privacy" } });
		expect(
			screen
				.getByRole("link", { name: "Privacy & consent" })
				.getAttribute("href"),
		).toBe("/s/studio/privacy?range=7d");
		localStorage.clear();
	});
	it.each([false, true])(
		"links to Live without report dates or filters (extended=%s)",
		(extended) => {
			nav.pathname = "/s/shop/live";
			nav.search = "range=30d&kinds=bot&filter=channel%3Aeq%3Asearch&compare=1";
			render(<SiteNav extended={extended} slug="shop" />);
			const live = screen.getByRole("link", { name: "Live" });
			expect(live.getAttribute("href")).toBe("/s/shop/live");
			expect(live.getAttribute("aria-current")).toBe("page");
		},
	);
	it("shows nothing when it is given no page", () => {
		const { container } = render(<SiteNav extended slug="shop" items={[]} />);
		expect(container.textContent).toBe("");
	});
	it("lists the pages it is given, and marks the current one", () => {
		nav.pathname = "/s/shop/revenue";
		render(
			<SiteNav
				extended
				slug="shop"
				items={[
					{ label: "Overview", path: [] },
					{ label: "Revenue", path: ["revenue"] },
				]}
			/>,
		);
		const links = screen.getAllByRole("link");
		expect(links.map((a) => a.getAttribute("href"))).toEqual([
			"/s/shop",
			"/s/shop/revenue",
		]);
		expect(links[1]?.getAttribute("aria-current")).toBe("page");
		expect(links[0]?.getAttribute("aria-current")).toBeNull();
	});
	it("carries the range and the filters to the next page, and nothing that belongs to one page", () => {
		nav.pathname = "/s/shop";
		nav.search =
			"from=2026-11-10&to=2026-11-23&filter=channel%3Aeq%3Asearch&metric=pageviews&sources_offset=10&sort=sessions&after=abc.def&touch=last&mode=test&by=source&revenue_offset=10";
		render(<SiteNav extended slug="shop" />);
		const visitors = screen.getByRole("link", { name: "Visitors" });
		expect(visitors.getAttribute("href")).toBe(
			"/s/shop/visitors?from=2026-11-10&to=2026-11-23&filter=channel%3Aeq%3Asearch",
		);
		expect(
			screen.getByRole("link", { name: "Revenue" }).getAttribute("href"),
		).toBe(
			"/s/shop/revenue?from=2026-11-10&to=2026-11-23&filter=channel%3Aeq%3Asearch",
		);
		// The current page is still marked, with a query on its address.
		expect(
			screen
				.getByRole("link", { name: "Overview" })
				.getAttribute("aria-current"),
		).toBe("page");
	});
	it("marks Visitors as the section of a timeline (#80), and goes back with the range and not the actor", () => {
		nav.pathname = "/s/shop/timeline";
		nav.search =
			"type=user&actor=user_1&from=2026-11-10&to=2026-11-23&after=abc.def";
		render(<SiteNav extended slug="shop" />);
		const visitors = screen.getByRole("link", { name: "Visitors" });
		expect(visitors.getAttribute("aria-current")).toBe("true");
		expect(visitors.getAttribute("href")).toBe(
			"/s/shop/visitors?from=2026-11-10&to=2026-11-23",
		);
		expect(
			screen
				.getByRole("link", { name: "Overview" })
				.getAttribute("aria-current"),
		).toBeNull();
	});
});

describe("SiteNav after a late hydration (#80)", () => {
	it("marks Traffic on its own route and keeps the selected audience", () => {
		nav.pathname = "/s/shop/traffic";
		nav.search = "range=7d&kinds=bot&filter=channel:eq:search&sort=recent";
		render(<SiteNav extended slug="shop" />);
		const traffic = screen.getByRole("link", { name: "Traffic" });
		expect(traffic.getAttribute("href")).toBe(
			"/s/shop/traffic?range=7d&kinds=bot&filter=channel%3Aeq%3Asearch",
		);
		expect(traffic.getAttribute("aria-current")).toBe("page");
		expect(
			screen
				.getByRole("link", { name: "Overview" })
				.getAttribute("aria-current"),
		).toBeNull();
	});
	it("shows the address the browser is on when it hydrates after a navigation", async () => {
		// The server drew the nav on the Visitors page. A press on a row
		// navigated to a timeline before the nav's own boundary hydrated, so it
		// hydrates on the new address against the old HTML. React does not
		// patch an attribute that differs while it hydrates, so the nav must
		// draw itself again once hydrated.
		nav.pathname = "/s/shop/visitors";
		nav.search = "range=30d&sort=sessions";
		const container = document.createElement("div");
		container.innerHTML = renderToString(<SiteNav extended slug="shop" />);
		document.body.append(container);
		expect(
			container
				.querySelector('a[href^="/s/shop/visitors"]')
				?.getAttribute("aria-current"),
		).toBe("page");
		nav.pathname = "/s/shop/timeline";
		nav.search = "type=user&actor=u&from=2026-11-10&to=2026-11-23";
		await act(async () => {
			hydrateRoot(container, <SiteNav extended slug="shop" />, {
				onRecoverableError: () => {},
			});
		});
		const visitors = container.querySelector('a[href^="/s/shop/visitors"]');
		expect(visitors?.getAttribute("aria-current")).toBe("true");
		expect(visitors?.getAttribute("href")).toBe(
			"/s/shop/visitors?from=2026-11-10&to=2026-11-23",
		);
		container.remove();
	});
});

describe("TopBar", () => {
	it("keeps the owner's theme when moving from a site to All sites", () => {
		nav.slug = "shop";
		const shell = () => (
			<TopBar sites={[]} csrfToken="fixture" theme="system">
				<SiteNav extended slug="shop" />
			</TopBar>
		);
		const view = render(shell());
		fireEvent.click(screen.getByRole("button", { name: /Theme follows/ }));
		nav.slug = undefined;
		view.rerender(shell());
		fireEvent.click(screen.getByRole("button", { name: /Theme is light/ }));
		fireEvent.click(screen.getByRole("button", { name: /Theme is dark/ }));
	});
	it("has one small wordmark and no marketing", () => {
		render(<TopBar sites={[]} theme="system" />);
		expect(screen.getAllByText("Folkstats")).toHaveLength(1);
		const home = screen.getByRole("link", { name: "Folkstats" });
		expect(home.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
		expect(home.querySelector("path")?.getAttribute("fill-rule")).toBe(
			"evenodd",
		);
		expect(document.body.textContent).not.toMatch(/powered by|upgrade/i);
	});

	it("shows neither the date range nor the filter chips, which a page opts into", () => {
		nav.search = "range=30d&filter=source%3Aeq%3Anews";
		const { container } = render(<TopBar sites={[]} theme="system" />);
		expect(container.querySelector('[aria-label="Date range"]')).toBeNull();
		expect(container.querySelector('[aria-label="Filters"]')).toBeNull();
	});
});

describe("PageControls", () => {
	it("is where a page that honours both puts them", () => {
		nav.search = "filter=source%3Aeq%3Anews";
		const { container } = render(<PageControls />);
		expect(container.querySelector('[aria-label="Date range"]')).not.toBeNull();
		expect(container.querySelector('[aria-label="Filters"]')).not.toBeNull();
	});
});
