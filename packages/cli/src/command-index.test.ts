import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { GLOBAL_OPTIONS, REGISTRY } from "./registry.js";
import { commandHelp } from "./run.js";
import { checkIndex, renderIndex } from "./testing/command-index.js";

const render = () => renderIndex(REGISTRY, commandHelp);
const file = new URL("../../../docs/cli-index.md", import.meta.url);

it("indexes each registered command and every flag with the live help", () => {
	const doc = render();
	expect(doc).toContain("molted-metrics");
	expect(doc).toContain("folkstats --version");
	expect(doc).toContain("folkstats --help");
	expect(doc.match(/^## /gm)).toHaveLength(REGISTRY.length);
	for (const spec of REGISTRY) {
		const heading = `## folkstats ${spec.name}\n`;
		expect(doc.split(heading)).toHaveLength(2);
		expect(doc).toContain(`(#folkstats-${spec.name.replaceAll(" ", "-")})`);
		const entry = doc.split(heading)[1]?.split("\n## ")[0] ?? "";
		expect(entry).toContain(commandHelp(spec));
		for (const [name, flag] of Object.entries({
			...GLOBAL_OPTIONS,
			...spec.options,
		})) {
			expect(entry).toContain(`--${name}`);
			expect(entry).toContain(flag.summary);
			if (flag.multiple) expect(entry).toContain(`\`--${name}\``);
		}
	}
});
it("is independent of registration order and detects a stale flag", () => {
	const current = render();
	expect(renderIndex([...REGISTRY].reverse(), commandHelp)).toBe(current);
	const old = current.replace("--json", "--old-option");
	expect(old).not.toEqual(current);
	expect(() => checkIndex(old, current)).toThrow(/pnpm cli:index/);
});
it("keeps the checked-in Markdown current", () => {
	checkIndex(readFileSync(file, "utf8"), render());
});
