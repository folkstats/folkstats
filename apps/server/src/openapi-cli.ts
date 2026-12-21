import { writeFileSync } from "node:fs";
import {
	buildOpenApiDocument,
	checkOpenApi,
	committedPath,
	renderOpenApiDocument,
} from "./openapi.js";

const command = process.argv[2];

if (command === "generate") {
	writeFileSync(committedPath(), renderOpenApiDocument(buildOpenApiDocument()));
	console.log("Wrote apps/server/openapi.json.");
} else if (command === "check") {
	const result = checkOpenApi();
	if (!result.ok) {
		console.error(result.message);
		process.exit(1);
	}
	console.log("apps/server/openapi.json matches the routes.");
} else {
	console.error("Usage: openapi-cli generate | check");
	process.exit(2);
}
