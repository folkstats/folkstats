import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configFileSchema } from "@folkstats/core";
import { expect, it } from "vitest";
import { REGISTRY } from "./registry.js";
import { run } from "./run.js";

const read = (path: string) =>
	readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
const guide = read("AGENTS.md");
const prompt = (source: string) =>
	source.match(
		/## Paste this prompt\n\n\x60\x60\x60text\n([\s\S]*?)\n\x60\x60\x60/,
	)?.[1];
const noNetwork = async () => {
	throw Error("The guide check must make no request");
};
const fences = (language: string) =>
	Array.from(
		guide.matchAll(
			new RegExp(`^\\x60{3}${language}\\n([\\s\\S]*?)\\n\\x60{3}$`, "gm"),
		),
		(m) => m[1] ?? "",
	);
const inline = Array.from(
	guide.matchAll(/(?<!\x60)\x60([^\n\x60]+)\x60(?!\x60)/g),
	(m) => m[1] ?? "",
);
async function cli(args: string[], env: Record<string, string> = {}) {
	const lines: string[] = [];
	const code = await run(args, {
		env,
		out: (s) => lines.push(s),
		err: () => {},
		fetch: noNetwork,
	});
	expect(code, args.join(" ")).toBe(0);
	return lines.join("\n");
}
it("runs help on every Folkstats invocation, including its flags and positional count (#105)", async () => {
	const lines = fences("sh")
		.flatMap((block) => block.split("\n"))
		.filter(Boolean);
	const commands = lines.filter((line) => line.startsWith("folkstats "));
	expect(lines.filter((line) => !line.startsWith("folkstats "))).toEqual([
		"pnpm install --frozen-lockfile",
		"pnpm build",
	]);
	expect(commands.length).toBeGreaterThan(10);
	expect(
		guide.match(/\b(?:folkstats|molted-metrics)[ \t]+(?=[a-z-])/g)?.length,
		"keep commands on their own sh lines",
	).toBe(commands.length);
	const listed = new Set<string>();
	for (const line of commands) {
		const args = line.split(" ").slice(1);
		const spec = REGISTRY.find(
			(s) => args.slice(0, s.name.split(" ").length).join(" ") === s.name,
		);
		expect(spec, line).toBeDefined();
		if (!spec) continue;
		const help = await cli(
			args.includes("--help") ? args : [...args, "--help"],
		);
		expect(help.startsWith(`Usage: folkstats ${spec.name} `)).toBe(true);
		listed.add(spec.name);
		// --help returns before positional validation. Reject a misspelled
		// subcommand that could otherwise pass as a trailing argument.
		const rest = args.slice(spec.name.split(" ").length);
		let count = 0;
		for (let i = 0; i < rest.length; i++) {
			const word = rest[i] ?? "";
			if (!word.startsWith("--")) count++;
			else if (spec.options[word.slice(2)]?.type === "string") i++;
		}
		expect(count, line).toBeGreaterThanOrEqual(
			spec.positionals.filter((p) => !p.optional).length,
		);
		expect(count, line).toBeLessThanOrEqual(spec.positionals.length);
	}
	for (const command of [
		"setup",
		"validate",
		"plan",
		"apply",
		"doctor",
		"privacy notice",
		"stripe connect",
		"revenue list",
		"funnels show",
		"query overview",
		"query events",
		"query funnel",
		"migrate plausible verify",
		"migrate plausible compare",
		"pull",
	])
		expect(listed.has(command), command).toBe(true);
	const pkg = JSON.parse(read("package.json"));
	const cliBin = JSON.parse(read("packages/cli/package.json")).bin.folkstats;
	expect(guide).toContain(
		`node /absolute/path/to/checkout/packages/cli/${cliBin.replace(/^\.\//, "")}`,
	);
	for (const cmd of guide.matchAll(/\bpnpm ([\w:-]+)/g))
		expect(["install", ...Object.keys(pkg.scripts)]).toContain(cmd[1]);
});
it("validates every JSON example and resolves each inline config path in the examples (#105)", () => {
	const docs = fences("json");
	expect(docs.length).toBeGreaterThan(0);
	const paths = new Set<string>();
	function visit(v: unknown, base: string) {
		if (Array.isArray(v)) {
			for (const row of v) visit(row, base);
			return;
		}
		if (!v || typeof v !== "object") return;
		for (const [key, value] of Object.entries(v)) {
			const path = base ? `${base}.${key}` : key;
			paths.add(path);
			visit(value, path);
		}
	}
	for (const source of docs) {
		const example = JSON.parse(source);
		expect(
			configFileSchema.safeParse(example).success,
			"invalid config in AGENTS.md",
		).toBe(true);
		visit(example, "");
	}
	for (const path of inline.filter(
		(key) =>
			/^[a-z_]\w*(?:\.[a-z_]\w*)+$/.test(key) &&
			!/\.(?:json|env|md|js|mjs)$/.test(key),
	))
		expect(paths.has(path), path).toBe(true);
	for (const key of [
		"privacy.mode",
		"privacy.require_consent",
		"privacy.respect_gpc",
		"site.hostnames",
		"funnels",
		"tracking_plan.events",
	])
		expect(paths.has(key), key).toBe(true);
});
it("compares setup's exact ordered human list for local and existing handoffs (#105)", async () => {
	const steps = Array.from(
		guide.matchAll(/^\d+\. \x60([a-z_]+)\x60 /gm),
		(m) => m[1],
	);
	const ask = async (args: string[], env?: Record<string, string>) => {
		const answer = JSON.parse(
			await cli(["setup", "--json", "--yes", ...args], env),
		);
		return answer.human.map((entry: { step: string; why: string }) => {
			expect(entry.why).toMatch(/\S.{20}/);
			return entry.step;
		});
	};
	expect(steps).toEqual(await ask([]));
	expect(
		await ask(["--existing", "--claim"], {
			METRICS_URL: "https://setup.invalid",
		}),
	).toEqual(steps);
	const fixed = steps.filter((s) => s !== "site" && s !== "owner");
	expect(
		await ask(["--existing"], { METRICS_URL: "https://setup.invalid" }),
	).toEqual([...fixed, "site"]);
	const dir = mkdtempSync(join(tmpdir(), "mm-guide-"));
	try {
		const inputs = [
			"--directory",
			dir,
			"--slug",
			"studio",
			"--hostname",
			"studio.test",
		];
		expect(await ask(inputs)).toEqual([...fixed, "owner"]);
		expect(
			await ask(inputs, {
				METRICS_OWNER_EMAIL: "owner@example.invalid",
				METRICS_OWNER_PASSWORD: "synthetic fixture only",
			}),
		).toEqual(fixed);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
it("keeps the short paste prompt identical and the copy safe (#105)", () => {
	const text = prompt(guide);
	expect(text).toBeTruthy();
	expect(text).toBe(prompt(read("README.md")));
	expect(text?.length).toBeLessThan(560);
	expect(text?.split("\n").length).toBeLessThan(10);
	expect(guide).not.toMatch(/anonymous|compliant|no\s+consent\s+needed|—/i);
	expect(
		guide
			.replace(/\x60{3}[\s\S]+?\x60{3}/g, "")
			.replace(/\x60[^\x60\n]*\x60/g, ""),
	).not.toContain(":");
	for (const name of [
		"METRICS_OWNER_EMAIL",
		"METRICS_OWNER_PASSWORD",
		"METRICS_BOOTSTRAP_TOKEN",
		"METRICS_URL",
		"METRICS_API_KEY",
		"METRICS_STRIPE_TEST_KEY",
		"METRICS_STRIPE_LIVE_KEY",
	])
		expect(guide).toContain(name);
});

const reference = read("docs/agent-reference.md");
const setupDocs = [read("README.md"), guide, reference].join("\n");

it("keeps the setup instructions free of shell credential interpolation and unsafe key writes (#443)", () => {
	const unsafe = setupDocs
		.split("\n")
		.filter((line) =>
			/\$\{?METRICS_(?:SESSION_COOKIE|CSRF_TOKEN|API_KEY|OWNER_PASSWORD|BOOTSTRAP_TOKEN|STRIPE_(?:TEST|LIVE)_KEY)\b|\.metrics-key\.env|writeFileSync\(|\bprocess\.env\.SITE_ID\b|(?:^|;)\s*(?:source|\.)\s+\.\/\.env\b/.test(
				line,
			),
		);
	// Never echo a suspect line into test output.
	expect(unsafe.length).toBe(0);
});

it("requires an explicit site for the agent key and a dedicated environment (#443)", () => {
	const commands = setupDocs.match(
		/^[ \t]*(?:folkstats|molted-metrics) keys create .+$/gm,
	);
	expect(commands?.length).toBeGreaterThan(0);
	for (const line of commands ?? [])
		expect(/ --site \S+/.test(line)).toBe(true);
	expect(reference.includes("Missing or null `site_id` means every site")).toBe(
		true,
	);
	expect(reference.includes("verify the returned `site_id` and scopes")).toBe(
		true,
	);
	expect(guide.includes("Never fall back to a saved key")).toBe(true);
});

it("separates approval of the reviewed plan from app changes and distinguishes withheld evidence (#443)", () => {
	const normalized = guide.replace(/\s+/g, " ");
	const steps = [
		"approval to apply this plan",
		"folkstats apply folkstats plan --json",
		"separate approval to edit the application",
		"The default funnel summary omits the steps",
		"Record the live totals before delivery",
		"The default payment list hides the source name",
	];
	let offset = 0;
	for (const step of steps) {
		const index = normalized.indexOf(step, offset);
		expect(index, step).toBeGreaterThanOrEqual(offset);
		offset = index + step.length;
	}
});
