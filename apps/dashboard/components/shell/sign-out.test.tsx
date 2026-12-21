// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
	useParams: () => ({}),
	usePathname: () => "/",
	useSearchParams: () => new URLSearchParams(),
}));

import { TopBar } from "./top-bar";

describe("the sign-out button", () => {
	it("is a plain form that posts the session's CSRF token to the sign-out route", () => {
		const token = crypto.randomUUID();
		const { container } = render(
			<TopBar sites={[]} theme="system" csrfToken={token} />,
		);
		const button = screen.getByRole("button", { name: "Sign out" });
		const form = button.closest("form");
		expect(form?.getAttribute("method")).toBe("post");
		expect(form?.getAttribute("action")).toBe("/v1/auth/sign-out");
		const hidden = container.querySelector('input[name="csrf_token"]');
		expect(hidden?.getAttribute("type")).toBe("hidden");
		expect(hidden?.getAttribute("value")).toBe(token);
	});

	it("is not there, and neither is the site switcher, for a page without a session", () => {
		render(<TopBar sites={null} theme="system" csrfToken={null} />);
		expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
		expect(screen.getAllByText("Folkstats")).toHaveLength(1);
		expect(document.querySelector('input[name="csrf_token"]')).toBeNull();
	});
});
