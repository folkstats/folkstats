import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// The generator is a script, because it runs on its own TypeScript 5. The test
// calls the same function that `pnpm client:generate` calls.
import {
	DOCUMENT_PATH,
	renderSchema,
	SCHEMA_PATH,
} from "../scripts/generate.mjs";

const STALE =
	"The generated client is stale. Run `pnpm client:generate` and commit packages/api-client/src/schema.ts.";

describe("the generated types", () => {
	it("match apps/server/openapi.json", async () => {
		const generated: string = await renderSchema(
			readFileSync(DOCUMENT_PATH, "utf8"),
		);
		const committed = readFileSync(SCHEMA_PATH, "utf8");
		expect(committed === generated ? "" : STALE).toBe("");
	});

	it("differ when the document gains a route, so the check can fail", async () => {
		const doc = JSON.parse(readFileSync(DOCUMENT_PATH, "utf8")) as {
			paths: Record<string, unknown>;
		};
		doc.paths["/v1/__added"] = {
			get: { responses: { "200": { description: "ok" } } },
		};
		const changed: string = await renderSchema(JSON.stringify(doc));
		expect(changed).toContain("/v1/__added");
		expect(changed).not.toBe(readFileSync(SCHEMA_PATH, "utf8"));
	});

	it("covers every route of the document", async () => {
		const doc = JSON.parse(readFileSync(DOCUMENT_PATH, "utf8")) as {
			paths: Record<string, unknown>;
		};
		const committed = readFileSync(SCHEMA_PATH, "utf8");
		for (const path of Object.keys(doc.paths)) {
			expect(committed, path).toContain(`"${path}"`);
		}
	});
});
