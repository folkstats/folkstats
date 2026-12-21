import { describe, expect, it } from "vitest";
import { escapeText } from "./escape.js";
import { HOSTILE_TERMINAL, RAW_UNSAFE } from "./testing/hostile.js";

describe("escapeText for human output", () => {
	it("leaves ordinary text, accents, other scripts and emoji as they are", () => {
		for (const text of [
			"Shop",
			"shop.example",
			"Café Zürich",
			"東京の店",
			"متجر",
			"\u{1F600}",
			"",
		]) {
			expect(escapeText(text)).toBe(text);
		}
	});

	it("shows every C0 character, DEL and every C1 character as a visible escape", () => {
		for (let code = 0; code <= 0x9f; code += 1) {
			if (code > 0x1f && code < 0x7f) continue;
			const out = escapeText(`a${String.fromCodePoint(code)}b`);
			expect(out, `U+${code.toString(16)}`).toBe(`a\\u{${code.toString(16)}}b`);
		}
	});

	it("shows format characters, bidi controls included, as visible escapes", () => {
		expect(escapeText(HOSTILE_TERMINAL.rtl_override)).toBe(
			"invoice\\u{202e}gpj.exe",
		);
		expect(escapeText(HOSTILE_TERMINAL.zero_width)).toBe(
			"sign\\u{200b}up\\u{2060}now",
		);
		expect(escapeText(HOSTILE_TERMINAL.tag_character)).toBe("a\\u{e0041}b");
		expect(escapeText(HOSTILE_TERMINAL.line_separator)).toBe("a\\u{2028}b");
	});

	it("doubles a backslash, so a written escape cannot pass for a real one", () => {
		expect(escapeText(HOSTILE_TERMINAL.backslash)).toBe("a\\\\u{1b}b");
	});

	it("leaves no character a terminal acts on in any hostile value", () => {
		for (const [kind, value] of Object.entries(HOSTILE_TERMINAL)) {
			const out = escapeText(value);
			expect(RAW_UNSAFE.test(out), kind).toBe(false);
			expect(out, kind).not.toContain("\u001b");
		}
	});
});

describe("escapeText for JSON output", () => {
	it("escapes DEL, C1 and format characters as JSON escapes, so the value parses back the same", () => {
		const value = { names: Object.values(HOSTILE_TERMINAL) };
		const out = escapeText(JSON.stringify(value), "json");
		expect(RAW_UNSAFE.test(out)).toBe(false);
		expect(JSON.parse(out)).toEqual(value);
		expect(out).toContain("\\u202e");
		expect(out).toContain("\\u009b");
		// A character outside the basic plane is written as its two halves.
		expect(out).toContain("\\udb40\\udc41");
	});
});
