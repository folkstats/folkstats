import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

const root = new URL("../../", import.meta.url);
const read = (name) => readFileSync(new URL(name, root), "utf8");
it("keeps the self-hosted inputs independent of the private checkout", () => {
	const db = readdirSync(new URL("db/", root), { withFileTypes: true })
		.filter((d) => d.isDirectory())
		.map((d) => d.name);
	expect(db.sort()).toEqual(["migrations"]);
	for (const dir of [
		"apps/server/src/",
		"apps/dashboard/",
		"scripts/",
		"e2e/",
		"docs/",
	])
		expect(
			readdirSync(new URL(dir, root)).filter((name) =>
				/^cloud(?:$|-)/.test(name),
			),
		).toEqual([]);
	const dockerfile = read("Dockerfile");
	expect(dockerfile.match(/\/repo\/db\/\S+/g)).toEqual(["/repo/db/migrations"]);
});
it("requires the seeded rejection controls and all four release scans", () => {
	const script = read("scripts/release/rehearse.mjs");
	expect(
		[...script.matchAll(/\binspect\("([^"]+)"/g)].map((m) => m[1]).sort(),
	).toEqual(["context", "image", "outputs", "packages", "self-test"]);
	expect(script).toContain('"scripts/release/standalone.py"');
});
