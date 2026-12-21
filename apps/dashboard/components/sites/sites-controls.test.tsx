// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { parseSitesView } from "@/lib/sites-view";
import { SitesControls } from "./sites-controls";
import { TotalsLine } from "./totals-line";

describe("compact Sites controls (#516)", () => {
	it.each([
		["Show archived sites", ""],
		["Hide archived sites", "archived=1"],
	])("names icon-only controls for %s", (label, query) => {
		render(<SitesControls view={parseSitesView(new URLSearchParams(query))} />);
		const search = screen.getByRole("button", { name: "Search" });
		const archive = screen.getByRole("link", { name: label });
		for (const control of [search, archive]) {
			expect(control.textContent).toBe("");
			expect(control.title).toBe(control.getAttribute("aria-label"));
			expect(control.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
		}
		expect(screen.queryByText("Sort by")).toBeNull();
		expect(screen.getByRole("link", { current: true }).textContent).toContain(
			"most first",
		);
	});

	it.each([
		[80, 100, "down", "20%", "Down 20%"],
		[125, 100, "up", "25%", "Up 25%"],
		[1, 0, "up", "from none", "Up from none"],
		[999, 1000, "down", "less than 1%", "Down less than 1%"],
	])(
		"shows the %s vs %s direction once and reads it aloud",
		(pageviews, previousPageviews, arrow, visible, spoken) => {
			render(
				<TotalsLine
					pageviews={pageviews}
					previousPageviews={previousPageviews}
					sites={1}
				/>,
			);
			expect(screen.getByTestId("totals").textContent).toContain(
				"Page views · Last 24 hours · 1 site",
			);
			const change = screen.getByTestId("pageviews-change");
			expect(change.querySelector(`.lucide-arrow-${arrow}`)).not.toBeNull();
			expect(
				change.querySelector('span[aria-hidden="true"]')?.textContent,
			).toBe(visible);
			expect(change.querySelector(".sr-only")?.textContent).toBe(
				`${spoken} on the period before`,
			);
		},
	);
});
