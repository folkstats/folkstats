import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";

/**
 * The size budget of the tracker. It measures `dist/script.js`, the file the
 * server reads and serves, with Node's `gzipSync` at its default level. The
 * `test` script builds first, so the file is never older than the source.
 *
 * The number is the whole budget for the script as it will be when consent,
 * identify and the exclusion list are in it (see "Browser" in
 * `docs/architecture.md`). It is not changed to make a build pass.
 */
const BUDGET_BYTES = 3072;

describe("the size of the tracker", () => {
	const built = readFileSync(new URL("../dist/script.js", import.meta.url));

	it("is at most 3 KB gzipped as it is served", () => {
		const size = gzipSync(built).length;
		expect(size, `script.js is ${size} bytes gzipped`).toBeLessThanOrEqual(
			BUDGET_BYTES,
		);
	});

	it("is one classic script, with no module syntax", () => {
		const text = built.toString("utf8");
		expect(text).not.toMatch(/^\s*(import|export)\b/m);
		expect(text).not.toMatch(/\bimport\s*\(/);
		expect(text.length).toBeGreaterThan(1000);
	});
});
