import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(resolve(here, "app/globals.css"), "utf8");
const design = readFileSync(resolve(here, "../../docs/design.md"), "utf8");

/** The custom properties declared in the first block that opens with the selector. */
function block(selector: string): Record<string, string> {
	const start = css.indexOf(`${selector} {`);
	if (start === -1) throw new Error(`no block for ${selector}`);
	const body = css.slice(start, css.indexOf("}", start));
	return Object.fromEntries(
		[...body.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2]]),
	);
}

const light = block(":root");
const dark = block(':root[data-theme="dark"]');
const system = block(":root:not([data-theme])");

/** The token table in docs/design.md, as name to light and dark. */
function documented(): Record<string, [string, string]> {
	const rows = design.matchAll(
		/^\| `(--[\w-]+)` \| `([^`]+)` \| `([^`]+)` \|$/gm,
	);
	return Object.fromEntries([...rows].map((m) => [m[1], [m[2], m[3]]]));
}

describe("the theme tokens", () => {
	it("are the ones docs/design.md lists, with the same light and dark values", () => {
		const table = documented();
		const expected = Object.fromEntries(
			Object.entries(light)
				.filter(([name]) => name !== "--radius")
				.map(([name, value]) => [name, [value, dark[name] ?? value]]),
		);
		expect(table).toEqual(expected);
		expect(Object.keys(table).length).toBeGreaterThan(20);
	});

	it("follow the system with the same dark values as the stored dark choice", () => {
		const { "color-scheme": _a, ...systemTokens } = system;
		expect(systemTokens).toEqual(dark);
	});

	it("keep the radius the design file names", () => {
		expect(light["--radius"]).toBe("1rem");
		expect(design).toContain("`--radius: 1rem`");
	});

	it("uses Molted for every appearance, including the system setting", () => {
		expect([light["--chart-line"], light["--chart-bar"]]).toEqual([
			"#7450db",
			"#10b981",
		]);
		for (const theme of [dark, system]) {
			expect([theme["--chart-line"], theme["--chart-bar"]]).toEqual([
				"#b9a4ff",
				"#34d399",
			]);
		}
		expect(css).not.toContain("data-palette");
	});

	it("load only the two bundled fonts and keep a system fallback", () => {
		const fonts = ["google-sans", "montserrat"];
		expect(css.match(/@import[^;]*;/gi)).toEqual([
			'@import "tailwindcss" source(none);',
		]);
		expect(css.match(/@font-face/gi)).toHaveLength(fonts.length);
		expect(css.match(/url\([^)]*\)/gi)?.sort()).toEqual(
			fonts.map((name) => `url("./fonts/${name}.woff2")`),
		);
		for (const name of fonts) {
			const file = readFileSync(resolve(here, `app/fonts/${name}.woff2`));
			expect(file.toString("ascii", 0, 4)).toBe("wOF2");
			expect(
				readFileSync(resolve(here, `public/fonts/${name}-license.txt`), "utf8"),
			).toContain("SIL OPEN FONT LICENSE");
		}
		expect(css).toContain("ui-sans-serif, system-ui");
	});
});
