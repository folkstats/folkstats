// Every browser spec takes `test` from e2e/fixtures.mjs, which puts the guard
// against requests that leave the machine on every context. A spec that took
// it from @playwright/test would be unguarded, so this fails on it.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const dir = new URL("../e2e/", import.meta.url);
const specs = readdirSync(dir).filter((name) => name.endsWith(".spec.mjs"));

describe("the browser specs", () => {
	it("finds the specs", () => {
		expect(specs.length).toBeGreaterThanOrEqual(5);
	});
	for (const name of specs) {
		it(`${name} takes test from the guarded fixtures`, () => {
			const text = readFileSync(new URL(name, dir), "utf8");
			expect(text).toMatch(
				/import \{[^}]*\btest\b[^}]*\} from "\.\/fixtures\.mjs";/,
			);
			expect(text).not.toMatch(/from "@playwright\/test"/);
		});
	}
});
