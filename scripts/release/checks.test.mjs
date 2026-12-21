import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { checkContents, checkNotes, checkVersions } from "./checks.mjs";
import { inspectStage } from "./packages.mjs";

const version = "0.2.1";
const evidence = {
	tag: "v0.2.1",
	image: "local:0.2.1",
	packages: [version, version, version],
	cli: version,
	commit: "a".repeat(40),
	health: { status: "ok", version, commit: "a".repeat(40) },
};
it("rejects version drift in the package, image, installed CLI or running server", () => {
	expect(() => checkVersions(evidence)).not.toThrow();
	for (const change of [
		{ tag: "v0.2.2" },
		{ tag: "v01.2.3" },
		{ packages: [version, version, "0.1.1"] },
		{ packages: [version, version] },
		{ image: "local:latest" },
		{ cli: "0.1.1" },
		{ health: { ...evidence.health, version: "0.1.1" } },
		{ health: { ...evidence.health, commit: "unknown" } },
	]) {
		expect(() => checkVersions({ ...evidence, ...change })).toThrow();
	}
});
it("requires a changelog entry and specific upgrade notes under that version", () => {
	const valid =
		"## 0.2.1\n\nSmall fix.\n\n### If you installed an earlier version\n\nNothing to do.\n";
	expect(() => checkNotes(version, valid)).not.toThrow();
	expect(() => checkNotes(version, "")).toThrow("Expected one changelog entry");
	for (const text of [
		"",
		valid.replace("0.2.1", "0.2.10"),
		valid.replace("Nothing to do.", ""),
		valid.replace("Nothing to do.", "## 0.2.0\nNothing to do."),
	]) {
		expect(() => checkNotes(version, text)).toThrow();
	}
});
it("refuses planted environment files, source maps, fixtures and traversal paths", () => {
	const files = [
		"package.json",
		"README.md",
		"LICENSE",
		"dist/bin/main.js",
		"THIRD_PARTY_NOTICES.md",
	];
	expect(() => checkContents(files, "cli")).not.toThrow();
	for (const forbidden of [
		"dist/not-a-module.js",
		".env",
		"dist/.env.local",
		"dist/example.js.map",
		"dist/fixture.js",
		"dist/nested/test.js",
		"dist/files.test.js",
		"dist/../../main.js",
		"dist/../main.js",
		"dist/source.ts",
	]) {
		expect(() => checkContents([...files, forbidden], "cli")).toThrow();
	}
});

it("fails before packing when a private file is planted on disk", () => {
	const temp = mkdtempSync(join(tmpdir(), "mm-rehearsal-test-"));
	try {
		mkdirSync(join(temp, "dist/bin"), { recursive: true });
		for (const path of [
			"README.md",
			"LICENSE",
			"package.json",
			"dist/bin/main.js",
			"THIRD_PARTY_NOTICES.md",
		])
			writeFileSync(join(temp, path), "");
		expect(() => inspectStage(temp, "cli")).not.toThrow();
		for (const content of [
			"//# sourceMappingURL=data:example",
			'import "@folkstats/core";',
			'import "@folkstats/api-client";',
			'import "@molted-metrics/core";',
			'import "@molted-metrics/api-client";',
		]) {
			writeFileSync(join(temp, "dist/bin/main.js"), content);
			expect.soft(() => inspectStage(temp, "cli"), content).toThrow();
		}
		writeFileSync(join(temp, "dist/bin/main.js"), "");
		writeFileSync(join(temp, "dist/.env"), "");
		expect(() => inspectStage(temp, "cli")).toThrow();
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
});
it("keeps the existing CI workflow manual and the rehearsal read-only", () => {
	const yaml = readFileSync(
		new URL("../../.github/workflows/ci.yml", import.meta.url),
		"utf8",
	).replace(/^\s*#.*$/gm, "");
	expect(yaml.match(/^on:[\s\S]*?^permissions:/m)?.[0].trim()).toMatch(
		/^on:\s+workflow_dispatch:\s+permissions:$/,
	);
	expect(yaml).toContain("run: pnpm release:rehearse");
	expect(yaml).not.toMatch(
		/(?:npm|pnpm) (?:stage )?publish|docker (?:push|login)|packages:\s*write|id-token:\s*write/,
	);
});

it("rejects a package with missing declarations or another SDK's files", () => {
	const base = ["package.json", "README.md", "LICENSE"];
	expect(() => checkContents([...base, "dist/index.js"], "node")).toThrow();
	expect(() =>
		checkContents(
			[
				...base,
				"dist/bin/main.js",
				"THIRD_PARTY_NOTICES.md",
				"dist/browser.js",
			],
			"cli",
		),
	).toThrow();
	expect(() =>
		checkContents(
			[...base, "dist/bin/main.js", "THIRD_PARTY_NOTICES.md"],
			"cli",
		),
	).not.toThrow();
});
