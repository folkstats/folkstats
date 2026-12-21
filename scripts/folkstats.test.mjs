import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const root = new URL("../", import.meta.url);
const read = (file) => readFileSync(new URL(file, root), "utf8");
const manifest = (folder) => JSON.parse(read(`${folder}/package.json`));

it("keeps the original command available alongside folkstats", () => {
	const { bin } = manifest("packages/cli");
	expect(bin.folkstats).toBe("./dist/main.js");
	expect(bin["molted-metrics"]).toBe(bin.folkstats);
});

it("uses the Folkstats package scope throughout the workspace", () => {
	expect(manifest(".").name).toBe("folkstats");
	for (const name of [
		"cli",
		"web",
		"core",
		"api-client",
		"node",
		"server",
		"dashboard",
	]) {
		const dir = ["server", "dashboard"].includes(name) ? "apps" : "packages";
		expect(manifest(`${dir}/${name}`).name).toBe(`@folkstats/${name}`);
	}
});

it("names Folkstats in the public schemas and credits the email provider", () => {
	expect
		.soft(JSON.parse(read("apps/server/openapi.json")).info.title)
		.toBe("Folkstats API");
	expect
		.soft(
			JSON.parse(read("packages/core/metrics.config.schema.json")).description,
		)
		.toContain("Folkstats");
	expect
		.soft(read("packages/core/src/email-outbox.ts"))
		.toContain("Sent by Folkstats through Molted Email.");
});

// These values were used to derive keys or tag records before the rename.
// Do not use the product name to generate them or rewrite them on upgrade.
it("preserves the original protocol contexts across the rename", () => {
	for (const [file, value] of [
		["packages/core/src/identify.ts", "molted-metrics identify proof v1"],
		["packages/node/src/identify.ts", "molted-metrics identify proof v1"],
		["apps/server/src/store/pg-objections.ts", "molted-metrics objections v1"],
		["apps/server/src/store/pg-polar.ts", "molted-metrics:polar-owner:v1"],
		["apps/server/src/query/cursor.ts", "molted-metrics actors cursor v1"],
		[
			"apps/server/src/query/journey-cursor.ts",
			"molted-metrics journey cursor v1",
		],
		[
			"apps/server/src/query/revenue-cursor.ts",
			"molted-metrics revenue rows cursor v1",
		],
		["packages/cli/src/stripe/api.ts", "molted_metrics_site"],
	])
		expect(read(file), file).toContain(value);
});
