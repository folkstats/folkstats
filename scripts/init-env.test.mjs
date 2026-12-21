import { spawnSync } from "node:child_process";
import {
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = new URL("./init-env.mjs", import.meta.url).pathname;
let dir;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "mm-init-env-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function run(file) {
	return spawnSync(process.execPath, [script, file], { encoding: "utf8" });
}

function values(file) {
	const out = {};
	for (const line of readFileSync(file, "utf8").split("\n")) {
		const match = /^([A-Z_]+)=(.+)$/.exec(line);
		if (match) out[match[1]] = match[2];
	}
	return out;
}

describe("init-env", () => {
	it("creates the file with mode 0600 and the three secrets", () => {
		const file = join(dir, "env");
		const result = run(file);
		expect(result.status).toBe(0);
		expect(statSync(file).mode & 0o777).toBe(0o600);
		const found = values(file);
		expect(Object.keys(found).sort()).toEqual([
			"METRICS_BOOTSTRAP_TOKEN",
			"METRICS_ENCRYPTION_KEY",
			"POSTGRES_PASSWORD",
		]);
		expect(found.METRICS_ENCRYPTION_KEY).toMatch(/^[0-9a-f]{64}$/);
		expect(found.METRICS_BOOTSTRAP_TOKEN).toMatch(/^[A-Za-z0-9_-]{32,}$/);
		expect(found.POSTGRES_PASSWORD).toMatch(/^[0-9a-f]{32,}$/);
	});

	it("prints the variable names and none of the generated values", () => {
		const file = join(dir, "env");
		const result = run(file);
		const output = `${result.stdout}${result.stderr}`;
		for (const [name, value] of Object.entries(values(file))) {
			expect(output).toContain(name);
			expect(output).not.toContain(value);
		}
	});

	it("generates different values on each run", () => {
		const a = join(dir, "a");
		const b = join(dir, "b");
		run(a);
		run(b);
		expect(values(a).METRICS_ENCRYPTION_KEY).not.toBe(
			values(b).METRICS_ENCRYPTION_KEY,
		);
	});

	it("refuses to overwrite an existing file and leaves it unchanged", () => {
		const file = join(dir, "env");
		writeFileSync(file, "KEEP=me\n", { mode: 0o600 });
		const result = run(file);
		expect(result.status).not.toBe(0);
		expect(readFileSync(file, "utf8")).toBe("KEEP=me\n");
		expect(result.stderr).toContain("already exists");
	});
});
