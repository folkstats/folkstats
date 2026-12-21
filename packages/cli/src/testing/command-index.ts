import type { CommandSpec } from "../command.js";

// Use the CLI's actual help for positionals, options and API calls. Registry
// metadata also tells us which flags can appear more than once.
export function renderIndex(
	specs: readonly CommandSpec[],
	help: (spec: CommandSpec) => string,
) {
	const sorted = [...specs].sort((a, b) =>
		a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
	);
	const lines = [
		"# Folkstats CLI commands and flags",
		"",
		"Generated from the CLI registry. Run `pnpm cli:index` to refresh this file.",
		"",
		"Start with [the setup guide](../AGENTS.md) for owner decisions and",
		"[the operations reference](agent-reference.md) for permissions and recovery.",
		"Keep private values out of chat and command arguments.",
		"",
		"Use `folkstats --help` for the command list or `folkstats --version` for the version.",
		"The compatibility name `molted-metrics` runs the same CLI.",
		"In a built checkout, use `node packages/cli/dist/main.js` in place of `folkstats`.",
		"",
	];
	const groups = new Map<string, string[]>();
	for (const { name } of sorted) {
		const group = name.split(" ")[0] ?? name;
		if (!groups.has(group)) groups.set(group, []);
		groups
			.get(group)
			?.push(`[\`${name}\`](#folkstats-${name.replaceAll(" ", "-")})`);
	}
	for (const links of groups.values()) lines.push(`- ${links.join(" · ")}`);
	for (const spec of sorted) {
		lines.push(
			"",
			`## folkstats ${spec.name}`,
			"",
			"```text",
			help(spec),
			"```",
		);
		const repeated = Object.entries(spec.options)
			.filter(([, flag]) => flag.multiple)
			.map(([name]) => `\`--${name}\``);
		if (repeated.length)
			lines.push("", `Repeatable flags include ${repeated.join(", ")}.`);
	}
	return `${lines.join("\n")}\n`;
}

export function checkIndex(actual: string, expected: string) {
	if (actual !== expected)
		throw new Error(
			"The CLI index is stale. Run pnpm cli:index and commit docs/cli-index.md.",
		);
}
