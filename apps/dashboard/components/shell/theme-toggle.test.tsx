// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import {
	nextTheme,
	parseTheme,
	THEME_COOKIE,
	type ThemeChoice,
	themeAttribute,
	themeCookie,
} from "@/lib/theme";
import { ThemeToggle } from "./theme-toggle";

function Toggle({ initial }: { initial: ThemeChoice }) {
	const [choice, setChoice] = useState(initial);
	return <ThemeToggle choice={choice} onChange={setChoice} />;
}

afterEach(() => {
	document.documentElement.removeAttribute("data-theme");
	// biome-ignore lint/suspicious/noDocumentCookie: clearing the cookie between tests
	document.cookie = `${THEME_COOKIE}=; Max-Age=0; Path=/`;
});

describe("the theme choice", () => {
	it("follows the system when nothing is stored or the value is unknown", () => {
		expect(parseTheme(undefined)).toBe("system");
		expect(parseTheme("")).toBe("system");
		expect(parseTheme("blue")).toBe("system");
		expect(parseTheme("<script>")).toBe("system");
		expect(themeAttribute("system")).toBeUndefined();
	});
	it("reads light and dark", () => {
		expect(parseTheme("light")).toBe("light");
		expect(parseTheme("dark")).toBe("dark");
		expect(themeAttribute("dark")).toBe("dark");
	});
	it("goes system, light, dark and round again", () => {
		expect(nextTheme("system")).toBe("light");
		expect(nextTheme("light")).toBe("dark");
		expect(nextTheme("dark")).toBe("system");
	});
	it("stores a choice for a year and clears the cookie for the system", () => {
		expect(themeCookie("dark")).toContain("mm_theme=dark");
		expect(themeCookie("dark")).toContain("Max-Age=31536000");
		expect(themeCookie("system")).toContain("Max-Age=0");
	});
});

describe("ThemeToggle", () => {
	it("starts on the system and sets no attribute", () => {
		render(<Toggle initial="system" />);
		expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
		expect(screen.getByRole("button").getAttribute("aria-label")).toContain(
			"system",
		);
	});

	it("overrides the system, remembers the choice and goes back", () => {
		render(<Toggle initial="system" />);
		const button = screen.getByRole("button");
		fireEvent.click(button);
		expect(document.documentElement.getAttribute("data-theme")).toBe("light");
		expect(document.cookie).toContain("mm_theme=light");
		fireEvent.click(button);
		expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
		expect(document.cookie).toContain("mm_theme=dark");
		fireEvent.click(button);
		expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
		expect(document.cookie).not.toContain("mm_theme=");
	});

	it("starts from the choice the server read", () => {
		render(<Toggle initial="dark" />);
		fireEvent.click(screen.getByRole("button"));
		expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
	});
});
