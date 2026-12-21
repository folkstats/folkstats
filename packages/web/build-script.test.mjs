import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { minifyScript } from "./build-script.mjs";

/**
 * Tests of the build step that minifies the served tracker. They read the
 * file `tsc` writes (`dist/raw/script.js`) and the file the step writes
 * (`dist/script.js`), so the `test` script builds first.
 */
const raw = readFileSync(
	new URL("dist/raw/script.js", import.meta.url),
	"utf8",
);
const served = readFileSync(new URL("dist/script.js", import.meta.url), "utf8");

describe("the minified tracker", () => {
	it("is the same bytes on every build", () => {
		const first = minifyScript(raw);
		const second = minifyScript(raw);
		expect(first).toBe(second);
		expect(served).toBe(first);
	});

	it("is smaller than the source it was made from", () => {
		expect(served.length).toBeLessThan(raw.length / 2);
	});

	it("keeps both global names and every method as written", () => {
		expect(served).toMatch(/(["'`])folkstats\1/);
		expect(served).toMatch(/(["'`])moltedMetrics\1/);
		for (const method of [
			"track",
			"page",
			"reset",
			"identify",
			"ids",
			"consent",
		]) {
			expect(served, `method ${method}`).toMatch(new RegExp(`[{,]${method}:`));
		}
	});

	it("keeps every data attribute name the source reads", () => {
		const names = new Set(raw.match(/data-[a-z]+/g));
		expect(names.size).toBeGreaterThanOrEqual(5);
		for (const name of names) {
			expect(served, `attribute ${name}`).toContain(name);
		}
	});

	it("keeps the marker name and its one value as written", () => {
		expect(served).toContain("googsrc");
		expect(served).toContain("ai-uk");
	});

	it("keeps the field names of the event body as written", () => {
		for (const field of [
			"site",
			"type",
			"url",
			"click_id",
			"referrer",
			"name",
			"properties",
			"traits",
		]) {
			expect(served, `field ${field}`).toMatch(new RegExp(`[{,.]${field}[:=]`));
		}
	});
});

it("exports an optional click helper without adding it to either tracker", async () => {
	const manifest = JSON.parse(
		readFileSync(new URL("package.json", import.meta.url), "utf8"),
	);
	expect(manifest.exports["./clicks"]).toEqual({
		types: "./dist/clicks.d.ts",
		default: "./dist/clicks.js",
	});
	const { trackClicks } = await import(
		new URL(manifest.exports["./clicks"].default, import.meta.url).href
	);
	expect(typeof trackClicks).toBe("function");
	// Import and cleanup on a server with no document.
	expect(() => trackClicks(() => {}, ["test"])()).not.toThrow();
	const built = (file) =>
		readFileSync(new URL(`dist/${file}`, import.meta.url), "utf8");
	expect(built("clicks.d.ts")).toContain("trackClicks");
	expect(built("clicks.js")).not.toMatch(/sendBeacon|fetch\(|\/api\/event/);
	for (const file of ["browser.js", "script.js"])
		expect(built(file)).not.toContain("data-folkstats-event");
});
