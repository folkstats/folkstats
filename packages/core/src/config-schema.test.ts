import { describe, expect, it } from "vitest";
import { configJsonSchema, renderConfigJsonSchema } from "./config.js";
import {
	CONFIG_SCHEMA_STALE_MESSAGE,
	checkConfigSchema,
	readCommittedConfigSchema,
} from "./config-schema.js";

/**
 * The JSON Schema of the config file (#82) is generated from the zod schema
 * and committed as `packages/core/metrics.config.schema.json`. Nobody edits
 * it by hand. `pnpm config:generate` writes it and `pnpm config:check` fails
 * when it is stale, and this test makes the same comparison.
 */

interface JsonSchema {
	$schema?: string;
	title?: string;
	description?: string;
	type?: string;
	required?: string[];
	additionalProperties?: unknown;
	properties?: Record<string, JsonSchema & { not?: unknown }>;
}

describe("the committed JSON Schema of the config file", () => {
	it("matches the one generated from the zod schema", () => {
		// When this fails, run `pnpm config:generate` and commit the file.
		const result = checkConfigSchema();
		expect(result.message).toBe("");
		expect(result.ok).toBe(true);
		expect(readCommittedConfigSchema()).toBe(renderConfigJsonSchema());
	});

	it("fails with a message when the committed file is stale or missing", () => {
		const generated = renderConfigJsonSchema();
		const stale = generated.replace('"version"', '"versions"');
		expect(stale).not.toBe(generated);
		expect(checkConfigSchema(stale, generated)).toEqual({
			ok: false,
			message: CONFIG_SCHEMA_STALE_MESSAGE,
		});
		expect(checkConfigSchema(null, generated).ok).toBe(false);
		expect(CONFIG_SCHEMA_STALE_MESSAGE).toContain("pnpm config:generate");
	});

	it("describes version, site and privacy, requires them and refuses any other key", () => {
		const schema = configJsonSchema() as JsonSchema;
		expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
		expect(schema.type).toBe("object");
		expect(schema.additionalProperties).toBe(false);
		expect(schema.required?.sort()).toEqual(["privacy", "site", "version"]);
		const privacy = schema.properties?.privacy as JsonSchema;
		expect(privacy.required).toEqual(["require_consent"]);
		const site = schema.properties?.site as JsonSchema;
		expect(site.required).toEqual(["slug"]);
		expect(Object.keys(site.properties ?? {}).sort()).toEqual([
			"base_currency",
			"hostnames",
			"name",
			"settings",
			"slug",
			"time_zone",
		]);
	});

	it("documents working recipient and tracking plan sections", () => {
		const schema = configJsonSchema() as JsonSchema;
		expect(schema.properties?.email?.not).toBeUndefined();
		expect(JSON.stringify(schema.properties?.email)).toContain("recipients");
		// The tracking plan was reserved until #192 built it.
		expect(schema.properties?.tracking_plan?.not).toBeUndefined();
		expect(schema.properties?.tracking_plan?.description).toContain(
			"tracking plan",
		);
	});
});
