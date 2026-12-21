// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PinForm } from "./pin-form";

const ID = "11111111-1111-4111-8111-111111111111";

describe("the pin button of a site (#147)", () => {
	it("is a plain form that posts the CSRF token and pinned=true to the site's pin route", () => {
		const token = crypto.randomUUID();
		const { container } = render(
			<PinForm
				site={{ id: ID, name: "Shop", pinned: false }}
				csrfToken={token}
			/>,
		);
		const button = screen.getByRole("button", { name: "Pin Shop" });
		expect(button.getAttribute("type")).toBe("submit");
		expect(button.textContent).toBe("");
		expect(button.title).toBe("Pin");
		expect(button.querySelector("svg")?.getAttribute("fill")).toBe("none");
		const form = button.closest("form");
		expect(form?.getAttribute("method")).toBe("post");
		expect(form?.getAttribute("action")).toBe(`/v1/sites/${ID}/pin`);
		const fields = Object.fromEntries(
			[...container.querySelectorAll("input")].map((input) => [
				input.getAttribute("name"),
				[input.getAttribute("type"), input.getAttribute("value")],
			]),
		);
		expect(fields).toEqual({
			csrf_token: ["hidden", token],
			pinned: ["hidden", "true"],
		});
	});

	it("unpins a pinned site, and says so", () => {
		const token = crypto.randomUUID();
		const { container } = render(
			<PinForm
				site={{ id: ID, name: "Shop", pinned: true }}
				csrfToken={token}
			/>,
		);
		const button = screen.getByRole("button", { name: "Unpin Shop" });
		expect(button.textContent).toBe("");
		expect(button.title).toBe("Unpin");
		expect(button.querySelector("svg")?.getAttribute("fill")).toBe(
			"currentColor",
		);
		expect(
			container.querySelector('input[name="pinned"]')?.getAttribute("value"),
		).toBe("false");
		expect(screen.queryByRole("button", { name: /^Pin\b/ })).toBeNull();
	});

	it("shows the site's name as text, so markup in it stays text", () => {
		const name = '<img src=x onerror="alert(1)">';
		const { container } = render(
			<PinForm site={{ id: ID, name, pinned: false }} csrfToken="t" />,
		);
		expect(container.querySelector("img")).toBeNull();
		expect(screen.getByRole("button").getAttribute("aria-label")).toBe(
			`Pin ${name}`,
		);
	});
});
