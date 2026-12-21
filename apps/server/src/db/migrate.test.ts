import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveMigrationsDirectory } from "./migrate.js";
import { MigrationFolderError } from "./migrations-check.js";

describe("resolveMigrationsDirectory", () => {
	it("throws a MigrationFolderError that names the folder when none is above", () => {
		const dir = mkdtempSync(join(tmpdir(), "mm-nofolder-"));
		try {
			const start = join(dir, "a", "b");
			mkdirSync(start, { recursive: true });
			expect(() => resolveMigrationsDirectory(start)).toThrow(
				MigrationFolderError,
			);
			expect(() => resolveMigrationsDirectory(start)).toThrow(/db\/migrations/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("finds the real folder from this file", () => {
		expect(resolveMigrationsDirectory()).toMatch(/db\/migrations$/);
	});
});
