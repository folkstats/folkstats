import { writeFileSync } from "node:fs";
import { renderConfigJsonSchema } from "./config.js";
import {
	checkConfigSchema,
	committedConfigSchemaPath,
} from "./config-schema.js";

const command = process.argv[2];

if (command === "generate") {
	writeFileSync(committedConfigSchemaPath(), renderConfigJsonSchema());
	console.log("Wrote packages/core/metrics.config.schema.json.");
} else if (command === "check") {
	const result = checkConfigSchema();
	if (!result.ok) {
		console.error(result.message);
		process.exit(1);
	}
	console.log(
		"packages/core/metrics.config.schema.json matches the config file's schema.",
	);
} else {
	console.error("Usage: config-schema-cli generate | check");
	process.exit(2);
}
