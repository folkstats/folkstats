import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	checkMigrationNames,
	MigrationFolderError,
} from "./migrations-check.js";

const realFolder = new URL("../../../../db/migrations/", import.meta.url);
const made: string[] = [];

afterEach(() => {
	for (const dir of made.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function fixture(names: string[]): string[] {
	const dir = mkdtempSync(join(tmpdir(), "mm-migrations-"));
	made.push(dir);
	for (const name of names) writeFileSync(join(dir, name), "select 1;\n");
	return readdirSync(dir);
}

describe("the migration numbering check", () => {
	it("accepts numbers that start at 1 and run without a gap", () => {
		const names = fixture(["0001_a.sql", "0002_b_c.sql", "0003_d.sql"]);
		expect(() => checkMigrationNames(names)).not.toThrow();
	});

	it("accepts an empty folder", () => {
		expect(() => checkMigrationNames([])).not.toThrow();
	});

	it("fails on a duplicate number", () => {
		const names = fixture(["0001_a.sql", "0002_b.sql", "0002_c.sql"]);
		expect(() => checkMigrationNames(names)).toThrow(MigrationFolderError);
		expect(() => checkMigrationNames(names)).toThrow(/0002.*twice|duplicate/i);
	});

	it("fails on a gap", () => {
		const names = fixture(["0001_a.sql", "0003_b.sql"]);
		expect(() => checkMigrationNames(names)).toThrow(MigrationFolderError);
		expect(() => checkMigrationNames(names)).toThrow(/0002/);
	});

	it("fails when the numbers do not start at 1", () => {
		expect(() => checkMigrationNames(["0002_a.sql"])).toThrow(/0001/);
	});

	it.each([
		"1_a.sql",
		"0001-a.sql",
		"0001_A.sql",
		"0001_a.txt",
		"0001.sql",
		"00001_a.sql",
		"0001_a b.sql",
		"notes.sql",
	])("fails on the badly named file %s", (bad) => {
		expect(() => checkMigrationNames(["0001_ok.sql", bad])).toThrow(
			MigrationFolderError,
		);
		expect(() => checkMigrationNames(["0001_ok.sql", bad])).toThrow(bad);
	});

	it("passes on the real folder", () => {
		const names = readdirSync(realFolder).filter((n) => n !== "README.md");
		expect(names.length).toBeGreaterThan(0);
		expect(() => checkMigrationNames(names)).not.toThrow();
	});
});
