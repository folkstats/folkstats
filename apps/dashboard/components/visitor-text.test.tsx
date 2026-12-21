// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { describeBlank } from "@/lib/visible-text";
import { INLINE_MAX, VisitorText } from "./visitor-text";

const HOSTILE = [
	"<script>alert(1)</script>",
	'<img src=x onerror="alert(1)">',
	"javascript:alert(document.cookie)",
	"=1+1",
	'" onmouseover="alert(1)',
	"</span><a href=javascript:alert(1)>x</a>",
	"invoice\u202egpj.exe",
	"&lt;b&gt;&amp;",
	`{{7*7}} \${7*7} <%= 7*7 %>`,
];

/** An element or an attribute that a value could have made, besides the ones the component owns. */
function strangers(root: HTMLElement) {
	return root.querySelectorAll(
		"script,img,a,iframe,object,embed,style,svg,form",
	);
}

describe("VisitorText", () => {
	it("shows a short value as plain text in a span and has no control for it", () => {
		const { container } = render(<VisitorText value="/pricing" />);
		expect(container.textContent).toBe("/pricing");
		expect(screen.queryByRole("button")).toBeNull();
		expect(container.firstElementChild?.tagName).toBe("SPAN");
	});

	for (const value of HOSTILE) {
		it(`shows ${JSON.stringify(value).slice(0, 40)} as text, short or long`, () => {
			for (const text of [value, `${value}${"x".repeat(INLINE_MAX)}`]) {
				const { container, unmount } = render(<VisitorText value={text} />);
				expect(container.textContent).toBe(text);
				expect(strangers(container)).toHaveLength(0);
				for (const el of container.querySelectorAll("*")) {
					for (const name of el.getAttributeNames()) {
						expect(name.startsWith("on"), `${name} on ${el.tagName}`).toBe(
							false,
						);
						expect(el.getAttribute(name)).not.toBe(text);
					}
				}
				unmount();
			}
		});
	}

	it("holds the value in no title or other attribute that a long press or a hover could show", () => {
		const value = "v".repeat(80);
		const { container } = render(<VisitorText value={value} />);
		for (const el of container.querySelectorAll("*")) {
			for (const name of el.getAttributeNames()) {
				expect(el.getAttribute(name)).not.toContain(value);
			}
		}
	});

	it("makes a long value a button that opens the whole value as text", () => {
		const value = `<script>alert(1)</script>${"w".repeat(300)}`;
		render(<VisitorText value={value} />);
		const button = screen.getByRole("button");
		expect(button.getAttribute("aria-haspopup")).toBe("dialog");
		expect(button.getAttribute("aria-expanded")).toBe("false");
		fireEvent.click(button);
		expect(button.getAttribute("aria-expanded")).toBe("true");
		const dialog = screen.getByRole("dialog");
		const whole = dialog.querySelector('[data-slot="visitor-text-full"]');
		expect(whole?.textContent).toBe(value);
		expect(whole?.children).toHaveLength(0);
		expect(strangers(dialog)).toHaveLength(0);
		expect(dialog.querySelector("script")).toBeNull();
	});

	it("closes on Escape and on a second press", () => {
		render(<VisitorText value={"q".repeat(INLINE_MAX + 5)} />);
		const button = screen.getByRole("button");
		fireEvent.click(button);
		expect(screen.queryByRole("dialog")).not.toBeNull();
		fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
		expect(screen.queryByRole("dialog")).toBeNull();
		fireEvent.click(button);
		expect(screen.queryByRole("dialog")).not.toBeNull();
		fireEvent.click(button);
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("keeps the longest value a field holds whole", () => {
		const value = `/${"p".repeat(511)}`;
		render(<VisitorText value={value} />);
		fireEvent.click(screen.getByRole("button"));
		expect(screen.getByRole("dialog").textContent).toBe(value);
	});

	it("keeps a bidirectional override from reaching the text around it", () => {
		const { container } = render(
			<VisitorText value={"invoice\u202egpj.exe"} />,
		);
		const el = container.firstElementChild as HTMLElement;
		expect(el.className).toContain("[unicode-bidi:isolate]");
	});

	for (const value of [
		"",
		" ",
		"\u200b",
		" ".repeat(500),
		" \u200b\u202e\u2060",
	]) {
		it(`shows ${JSON.stringify(value.slice(0, 8))} (${value.length}) as a visible marker and opens what it holds`, () => {
			const { container } = render(<VisitorText value={value} />);
			const marker = container.querySelector(
				'[data-slot="visitor-text-blank"]',
			);
			expect(marker?.textContent).toBe("(blank)");
			expect(marker?.className).toContain("italic");
			expect(marker?.className).toContain("border-dashed");
			// The marker is a button, so what the value holds is one press away.
			const button = screen.getByRole("button", { name: /^Blank value\. / });
			fireEvent.click(button);
			const full = screen.getByRole("dialog").textContent ?? "";
			expect(full).toBe(describeBlank(value));
		});
	}

	it("keeps a real value of the marker's own text a plain value, told apart by its look and its lack of a marker", () => {
		const { container } = render(<VisitorText value="(blank)" />);
		expect(
			container.querySelector('[data-slot="visitor-text-blank"]'),
		).toBeNull();
		expect(screen.queryByRole("button")).toBeNull();
		expect(container.firstElementChild?.className).not.toContain("italic");
	});
});
