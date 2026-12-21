export interface Exception {
	surface: "cli" | "config";
	names: readonly string[];
	reason: string;
}
export interface Inventory {
	paths: Record<string, Record<string, unknown>>;
	commands: readonly { name: string; operations: readonly string[] }[];
	properties: Record<string, unknown>;
	bindings: Record<string, readonly string[]>;
	exceptions: readonly Exception[];
}

// Path items may also contain parameters, descriptions, extensions etc.
// Only the eight OpenAPI 3.1 operation fields denote operations.
const METHODS = new Set([
	"get",
	"put",
	"post",
	"delete",
	"options",
	"head",
	"patch",
	"trace",
]);
// A collection and a single member are the same resource. Subresources
// and actions get separate decisions, even under query and history.
function resource(path: string) {
	return path.replace(/\/\{[^/{}]+\}$/, "");
}
function forbidden(schema: unknown) {
	if (schema === false) return true;
	if (!schema || typeof schema !== "object" || !("not" in schema)) return false;
	const denied = schema.not;
	return (
		!!denied &&
		typeof denied === "object" &&
		!Array.isArray(denied) &&
		Object.keys(denied).length === 0
	);
}
export function checkSurface({
	paths,
	commands,
	properties,
	bindings,
	exceptions,
}: Inventory) {
	const issues: string[] = [];
	const operations = new Set<string>();
	const resources = new Set<string>();
	for (const [path, item] of Object.entries(paths)) {
		for (const method of Object.keys(item)) {
			if (!METHODS.has(method)) continue;
			operations.add(`${method.toUpperCase()} ${path}`);
			resources.add(resource(path));
		}
	}
	const sections = new Set(
		Object.entries(properties)
			.filter(
				([name, schema]) =>
					!["version", "$schema"].includes(name) && !forbidden(schema),
			)
			.map(([name]) => name),
	);
	const registered = new Set(commands.flatMap((spec) => spec.operations));
	const writes = new Set(
		commands.find((spec) => spec.name === "apply")?.operations ?? [],
	);
	const declared = new Set<string>();
	for (const section of sections) {
		if (!Object.hasOwn(bindings, section) || !bindings[section]?.length)
			issues.push(`Unmapped config section ${section}`);
	}
	for (const [section, targets] of Object.entries(bindings)) {
		if (!sections.has(section)) {
			issues.push(`Undeclarable config section ${section}`);
			continue;
		}
		for (const op of targets) {
			if (!operations.has(op) || !/^(POST|PUT|PATCH) /.test(op)) {
				issues.push(`No API write for ${section}: ${op}`);
				continue;
			}
			if (!writes.has(op)) issues.push(`Apply does not call ${op}`);
			declared.add(resource(op.slice(op.indexOf(" ") + 1)));
		}
	}
	const exempt = { cli: new Set<string>(), config: new Set<string>() };
	for (const { surface, names, reason } of exceptions) {
		if (!reason?.trim()) issues.push(`Missing ${surface} exception reason`);
		if (!names.length) issues.push(`Empty ${surface} exception`);
		const all = surface === "cli" ? operations : resources;
		const covered = surface === "cli" ? registered : declared;
		for (const name of names) {
			if (!all.has(name)) issues.push(`Stale ${surface} exception ${name}`);
			if (covered.has(name))
				issues.push(`Redundant ${surface} exception ${name}`);
			if (exempt[surface].has(name))
				issues.push(`Repeated ${surface} exception ${name}`);
			exempt[surface].add(name);
		}
	}
	for (const op of operations)
		if (!registered.has(op) && !exempt.cli.has(op))
			issues.push(`No command for ${op}`);
	for (const target of resources)
		if (!declared.has(target) && !exempt.config.has(target))
			issues.push(`No config for ${target}`);
	return {
		issues: issues.sort(),
		counts: {
			operations: operations.size,
			commands: commands.length,
			registered: registered.size,
			cliExceptions: exempt.cli.size,
			resources: resources.size,
			declared: declared.size,
			sections: sections.size,
			configExceptions: exempt.config.size,
		},
	};
}

// The generated config schema determines which sections exist. Multiple
// sections update settings on the one site. These are positive requirements,
// verified against both OpenAPI and the actual apply command in registry.test.
const site = ["POST /v1/sites", "PATCH /v1/sites/{id}"];
export const bindings = {
	site,
	privacy: site,
	traffic: site,
	stripe: site,
	polar: site,
	email: site,
	tracking_plan: ["PUT /v1/sites/{id}/tracking-plan"],
	funnels: ["POST /v1/sites/{id}/funnels", "PUT /v1/sites/{id}/funnels/{slug}"],
};
