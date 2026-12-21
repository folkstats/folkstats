import { expect, it } from "vitest";
import { checkSurface, type Inventory } from "./testing/surface.js";

const example: Inventory = {
	paths: {
		"/v1/widgets": { parameters: [], put: {} },
		"/v1/widgets/{id}": { get: {} },
	},
	commands: [
		{ name: "apply", operations: ["PUT /v1/widgets"] },
		{ name: "show", operations: ["GET /v1/widgets/{id}"] },
	],
	properties: {
		$schema: { type: "string" },
		version: { const: 1 },
		widgets: { type: "array" },
		reserved: { not: {} },
	},
	bindings: { widgets: ["PUT /v1/widgets"] },
	exceptions: [],
};
const issues = (change: Partial<Inventory>) =>
	checkSurface({ ...example, ...change }).issues;
it("covers a collection and item and ignores OpenAPI metadata and forbidden config keys (#71)", () => {
	expect(issues({})).toEqual([]);
});
it("fails an API operation without a command, including an extra method of an existing resource (#71)", () => {
	const paths = {
		...example.paths,
		"/v1/widgets": { put: {}, head: {}, trace: {}, options: {}, "x-note": {} },
	};
	expect(issues({ paths })).toEqual([
		"No command for HEAD /v1/widgets",
		"No command for OPTIONS /v1/widgets",
		"No command for TRACE /v1/widgets",
	]);
});
it("rejects a new config resource without a declaration even with an invoked operation (#71)", () => {
	const paths = { ...example.paths, "/v1/widgets/{id}/labels": { post: {} } };
	const commands = [
		...example.commands,
		{ name: "tag", operations: ["POST /v1/widgets/{id}/labels"] },
	];
	expect(issues({ paths, commands })).toEqual([
		"No config for /v1/widgets/{id}/labels",
	]);
});
it("requires a real config declaration, matching API write and apply operation in the reverse direction (#71)", () => {
	expect(
		issues({
			properties: { ...example.properties, other: { type: "object" } },
		}),
	).toContain("Unmapped config section other");
	expect(issues({ properties: { widgets: { not: {} } } })).toContain(
		"Undeclarable config section widgets",
	);
	expect(issues({ paths: {} })).toContain(
		"No API write for widgets: PUT /v1/widgets",
	);
	expect(issues({ bindings: { widgets: ["GET /v1/widgets/{id}"] } })).toContain(
		"No API write for widgets: GET /v1/widgets/{id}",
	);
	expect(
		issues({
			commands: [
				{
					name: "other",
					operations: ["PUT /v1/widgets", "GET /v1/widgets/{id}"],
				},
			],
		}),
	).toContain("Apply does not call PUT /v1/widgets");
});
it("refuses blank reasons and stale, redundant or repeated exceptions on both surfaces (#71)", () => {
	const paths = { ...example.paths, "/health": { get: {} } };
	const cli = {
		surface: "cli",
		names: ["GET /health"],
		reason: "Only the load balancer uses it.",
	} as const;
	const config = {
		surface: "config",
		names: ["/health"],
		reason: "A probe is a runtime observation.",
	} as const;
	expect(issues({ paths, exceptions: [cli, config] })).toEqual([]);
	for (const entry of [cli, config]) {
		expect(
			issues({ paths, exceptions: [{ ...entry, reason: "   " }] }),
		).toContain(`Missing ${entry.surface} exception reason`);
		expect(issues({ paths, exceptions: [entry, entry] })).toContain(
			`Repeated ${entry.surface} exception ${entry.names[0]}`,
		);
		expect(issues({ exceptions: [entry] })).toContain(
			`Stale ${entry.surface} exception ${entry.names[0]}`,
		);
	}
	expect(
		issues({ exceptions: [{ ...cli, names: ["PUT /v1/widgets"] }] }),
	).toContain("Redundant cli exception PUT /v1/widgets");
	expect(
		issues({ exceptions: [{ ...config, names: ["/v1/widgets"] }] }),
	).toContain("Redundant config exception /v1/widgets");
});
