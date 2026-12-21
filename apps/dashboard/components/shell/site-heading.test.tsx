// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { SiteHeading } from "./site-heading";

it("shows the primary domain and falls back to the saved name without a slug", () => {
	const view = render(
		<SiteHeading name="Willow" hostname="willow.example" slug="demo-willow" />,
	);
	const heading = screen.getByRole("heading", { level: 1 });
	expect(heading.textContent).toContain("willow.example");
	expect(heading.textContent).not.toContain("demo-willow");
	view.rerender(<SiteHeading name="Willow" slug="demo-willow" />);
	expect(heading.textContent).toBe("Willow");
});
