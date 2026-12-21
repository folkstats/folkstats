import { globSync, readFileSync } from "node:fs";
import { matchesGlob, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import config, { WORKERS } from "../vitest.integration.config.js";
import { DEFAULT_LIMIT_MS, RAISES } from "./testing/raised-limits.js";

/**
 * The integration suite's own rules (#218).
 *
 * - A file that looks like an integration test but that the suite does not
 *   run would never run, and nothing else would say so. So every file named
 *   like one, in any package of the repository and with any script
 *   extension, must be a file the suite runs.
 * - The suite runs a few files at once, not one for every core, and nothing
 *   on its command line overrides that.
 * - A limit raised above 30 seconds is checked at run time, by
 *   `src/testing/limits-setup.ts`, against the list in
 *   `src/testing/raised-limits.ts`. This test holds that the setup file is
 *   loaded and that every file on the list is one the suite runs.
 */
const server = resolve(import.meta.dirname, "..");
const repo = resolve(server, "../..");
const test = (
	config as {
		test: {
			include: string[];
			exclude?: string[];
			setupFiles?: string[];
			maxWorkers?: number;
			testTimeout?: number;
			hookTimeout?: number;
		};
	}
).test;

/** Directories never searched: dependencies, builds and reports. */
const SKIP = new Set([
	"node_modules",
	"dist",
	".next",
	".turbo",
	".git",
	"test-results",
	"playwright-report",
]);

/** Every file of the repository named like an integration test, as a path from the server package. */
function itestLikeFiles(): string[] {
	return globSync("**/*.itest.{ts,mts,cts,tsx,js,mjs,cjs,jsx}", {
		cwd: repo,
		exclude: (name) => SKIP.has(name),
	})
		.map((file) => relative(server, resolve(repo, file)).split("\\").join("/"))
		.sort();
}

const runs = (file: string) =>
	!file.startsWith("../") &&
	test.include.some((glob) => matchesGlob(file, glob)) &&
	!(test.exclude ?? []).some((glob) => matchesGlob(file, glob));

describe("the integration suite (#218)", () => {
	it("finds the files to check", () => {
		expect(itestLikeFiles().filter(runs).length).toBeGreaterThan(40);
	});

	it("runs every file of the repository named like an integration test", () => {
		expect(itestLikeFiles().filter((file) => !runs(file))).toEqual([]);
	});

	it("runs a few files at once, and keeps the limits of 30 seconds", () => {
		expect(test.maxWorkers).toBe(WORKERS);
		expect(WORKERS).toBeGreaterThanOrEqual(1);
		expect(WORKERS).toBeLessThanOrEqual(4);
		expect(test.testTimeout).toBe(DEFAULT_LIMIT_MS);
		expect(test.hookTimeout).toBe(DEFAULT_LIMIT_MS);
		expect(DEFAULT_LIMIT_MS).toBe(30_000);
	});

	it("has nothing on its command line that overrides the config", () => {
		const own = JSON.parse(
			readFileSync(resolve(server, "package.json"), "utf8"),
		) as { scripts: Record<string, string> };
		expect(own.scripts["test:integration"]).toBe(
			"vitest run --config vitest.integration.config.ts",
		);
		const root = JSON.parse(
			readFileSync(resolve(repo, "package.json"), "utf8"),
		) as { scripts: Record<string, string> };
		expect(root.scripts["test:integration"]).toBe(
			"TURBO_TELEMETRY_DISABLED=1 turbo run test:integration",
		);
	});

	it("loads the check of raised limits, and lists only files it runs, each with a reason", () => {
		expect(test.setupFiles).toContain("src/testing/limits-setup.ts");
		const files = new Set(itestLikeFiles().filter(runs));
		for (const [file, reason] of Object.entries(RAISES)) {
			expect(files.has(file), file).toBe(true);
			expect(reason.length, file).toBeGreaterThan(20);
		}
	});
});
