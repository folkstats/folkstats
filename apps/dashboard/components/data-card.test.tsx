// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { DataCard } from "./data-card";

const value = <span data-testid="value">0</span>;

describe("DataCard", () => {
	it("shows its content when it is ready", () => {
		render(
			<DataCard title="Page views" state={{ kind: "ready" }}>
				{value}
			</DataCard>,
		);
		expect(screen.getByTestId("value").textContent).toBe("0");
		expect(screen.getByText("Page views")).toBeTruthy();
	});

	it("has its title as a heading", () => {
		render(<DataCard title="Page views" state={{ kind: "ready" }} />);
		expect(
			screen.getByRole("heading", { name: "Page views", level: 2 }),
		).toBeTruthy();
	});

	it("keeps a card's value, heading and optional help separate", () => {
		render(
			<DataCard
				title="Visitors"
				help="Counts visitor IDs."
				state={{ kind: "ready" }}
			>
				{value}
			</DataCard>,
		);
		const heading = screen.getByRole("heading", { name: "Visitors", level: 2 });
		const help = screen.getByRole("button", {
			name: "About Visitors",
			description: "Counts visitor IDs.",
		});
		expect(heading.contains(help)).toBe(false);
		expect(screen.getByTestId("value").textContent).toBe("0");
	});

	it("loading shows placeholders, says it is busy and shows no content", () => {
		const { container } = render(
			<DataCard title="Page views" state={{ kind: "loading" }}>
				{value}
			</DataCard>,
		);
		expect(screen.queryByTestId("value")).toBeNull();
		expect(screen.getByText("Loading")).toBeTruthy();
		expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
		expect(container.querySelector('[data-slot="skeleton"]')).not.toBeNull();
		expect(container.textContent).not.toMatch(/(^|\D)0(\D|$)/);
	});

	it("empty says there is nothing yet and shows no number", () => {
		const { container } = render(
			<DataCard title="Page views" state={{ kind: "empty" }}>
				{value}
			</DataCard>,
		);
		expect(screen.queryByTestId("value")).toBeNull();
		expect(screen.getByText("No data yet.")).toBeTruthy();
		expect(container.querySelector('[data-state="empty"]')).not.toBeNull();
		expect(container.textContent).not.toMatch(/(^|\D)0(\D|$)/);
	});

	it("empty can say why in its own words", () => {
		render(
			<DataCard
				title="Page views"
				state={{ kind: "empty", message: "No page views in this range." }}
			/>,
		);
		expect(screen.getByText("No page views in this range.")).toBeTruthy();
	});

	it("error is an alert, says the number is not available and shows no content", () => {
		const { container } = render(
			<DataCard title="Page views" state={{ kind: "error" }}>
				{value}
			</DataCard>,
		);
		expect(screen.queryByTestId("value")).toBeNull();
		const alert = screen.getByRole("alert");
		expect(alert.textContent).toContain("not available");
		expect(container.textContent).not.toMatch(/(^|\D)0(\D|$)/);
	});

	it("never prints a zero for a state that has no data", () => {
		for (const kind of ["loading", "empty", "error"] as const) {
			const { container, unmount } = render(
				<DataCard title="Visitors" state={{ kind }}>
					<span>0</span>
				</DataCard>,
			);
			expect(container.textContent, kind).not.toContain("0");
			unmount();
		}
	});

	it("renders a title from a visitor as text", () => {
		const hostile = '<img src=x onerror="alert(1)">';
		const { container } = render(
			<DataCard title={hostile} state={{ kind: "ready" }} />,
		);
		expect(container.querySelector("img")).toBeNull();
		expect(container.textContent).toContain(hostile);
	});
});
