import { writeFileSync } from "node:fs";
import { REGISTRY } from "../packages/cli/dist/registry.js";
import { commandHelp } from "../packages/cli/dist/run.js";
import { renderIndex } from "../packages/cli/src/testing/command-index.ts";

writeFileSync(
	new URL("../docs/cli-index.md", import.meta.url),
	renderIndex(REGISTRY, commandHelp),
);
