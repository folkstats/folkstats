// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ReferrerLink } from "./referrer-link";

describe("ReferrerLink", () => {
	it("links a host to https and the host only, in a new tab that sends no referrer", () => {
		render(<ReferrerLink value="news.example" />);
		const link = screen.getByRole("link");
		expect(link.getAttribute("href")).toBe("https://news.example");
		expect(link.getAttribute("rel")).toBe("noreferrer noopener");
		expect(link.getAttribute("target")).toBe("_blank");
		expect(link.getAttribute("aria-label")).toBe(
			"Open news.example in a new tab",
		);
	});

	it("shows the host as text next to the link", () => {
		const { container } = render(<ReferrerLink value="news.example" />);
		expect(container.textContent).toContain("news.example");
	});

	for (const value of [
		"javascript:alert(1)",
		"JAVASCRIPT:alert(1)",
		"data:text/html,<script>alert(1)</script>",
		"https://news.example/path",
		"//news.example",
		"news.example/a?b=c",
		"<script>alert(1)</script>.example",
		"javascript:alert(document.cookie).example",
		"user@news.example",
		"localhost",
		"127.0.0.1",
		"invoice\u202egpj.exe.example",
	]) {
		it(`makes no link from ${JSON.stringify(value)} and shows it as text`, () => {
			const { container } = render(<ReferrerLink value={value} />);
			expect(screen.queryByRole("link")).toBeNull();
			expect(container.querySelector("a,[href]")).toBeNull();
			expect(container.textContent).toBe(value);
		});
	}

	it("shows a missing referrer as nothing to link", () => {
		const { container } = render(<ReferrerLink value="" />);
		expect(container.querySelector("a")).toBeNull();
	});
});
