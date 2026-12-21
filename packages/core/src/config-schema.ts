import { readFileSync } from "node:fs";
import { renderConfigJsonSchema } from "./config.js";

/**
 * The JSON Schema of the config file (#82) is generated from the zod schema
 * in `config.ts` and committed as `packages/core/metrics.config.schema.json`.
 * Nobody edits that file by hand. `pnpm config:generate` writes it and
 * `pnpm config:check` fails when it is stale, as `openapi:check` does for the
 * API. The unit test in config-schema.test.ts makes the same comparison.
 *
 * Biome does not check the file. Its line breaks are decided here.
 */

export const CONFIG_SCHEMA_STALE_MESSAGE =
	"packages/core/metrics.config.schema.json does not match the config file's schema. Run `pnpm config:generate` and commit the result.";

const COMMITTED = new URL("../metrics.config.schema.json", import.meta.url);

export function committedConfigSchemaPath(): URL {
	return COMMITTED;
}

/** The text of the committed file, or null when there is none. */
export function readCommittedConfigSchema(): string | null {
	try {
		return readFileSync(COMMITTED, "utf8");
	} catch {
		return null;
	}
}

export function checkConfigSchema(
	committed: string | null = readCommittedConfigSchema(),
	generated: string = renderConfigJsonSchema(),
): { ok: boolean; message: string } {
	return committed === generated
		? { ok: true, message: "" }
		: { ok: false, message: CONFIG_SCHEMA_STALE_MESSAGE };
}
