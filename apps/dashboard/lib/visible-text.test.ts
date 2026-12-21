import { describe, expect, it } from "vitest";
import { describeBlank, hasVisibleCharacter } from "./visible-text";

const INVISIBLE = [
	"",
	" ",
	"  ",
	"\t",
	"\n",
	"\r\n",
	"\u00a0",
	"\u2003",
	"\u3000",
	"\u2028",
	"\u200b",
	"\u200c",
	"\u200d",
	"\u2060",
	"\ufeff",
	"\u00ad",
	"\u180e",
	"\u034f",
	"\u061c",
	"\u200e",
	"\u200f",
	"\u202a",
	"\u202b",
	"\u202c",
	"\u202d",
	"\u202e",
	"\u2066",
	"\u2067",
	"\u2068",
	"\u2069",
	"\u3164",
	"\u115f",
	"\u1160",
	"\u2800",
	"\ufe0f",
	"\u{e0001}",
	"\u{e0020}",
	" ".repeat(500),
	"\u200b".repeat(500),
	" \u200b\u202e\u2060\u00a0\ufeff\t",
	"\u202e \u200d",
];

const VISIBLE = [
	"a",
	"/",
	".",
	"0",
	"-",
	"(blank)",
	"\ufffd",
	"\u00e9",
	"\u0301a",
	"\u{1F468}\u200d\u{1F469}",
	" x ",
	"\u200bx\u200b",
	"\u202egpj.exe",
	"\u4f8b",
	"=1+1",
];

describe("hasVisibleCharacter", () => {
	for (const value of INVISIBLE) {
		it(`finds nothing visible in ${JSON.stringify(value.slice(0, 12))} (${value.length})`, () => {
			expect(hasVisibleCharacter(value)).toBe(false);
		});
	}
	for (const value of VISIBLE) {
		it(`finds something visible in ${JSON.stringify(value)}`, () => {
			expect(hasVisibleCharacter(value)).toBe(true);
		});
	}
});

describe("describeBlank", () => {
	it("names the length and each code point once with how often it occurs", () => {
		expect(describeBlank("")).toBe("Empty, no characters.");
		expect(describeBlank(" ")).toBe("1 character, U+0020 x 1.");
		expect(describeBlank(" ".repeat(500))).toBe(
			"500 characters, U+0020 x 500.",
		);
		expect(describeBlank(" \u200b \u200b\u202e")).toBe(
			"5 characters, U+0020 x 2, U+200B x 2, U+202E x 1.",
		);
	});

	it("counts a character outside the first plane once", () => {
		expect(describeBlank("\u{e0020}")).toBe("1 character, U+E0020 x 1.");
	});

	it("names at most ten different code points", () => {
		const many = Array.from({ length: 14 }, (_, i) =>
			String.fromCharCode(0x2000 + i),
		).join("");
		const text = describeBlank(many);
		expect(text.startsWith("14 characters, ")).toBe(true);
		expect(text.endsWith(" and more.")).toBe(true);
		expect(text.match(/U\+/g)).toHaveLength(10);
	});
});
