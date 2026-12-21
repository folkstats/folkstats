import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkContents, checkPackages } from "./checks.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
export const names = ["cli", "node", "web"];
const packagePath = (name, ...parts) => join(root, "packages", name, ...parts);
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const readSource = (name) => readJson(packagePath(name, "package.json"));

export function checkSource(version) {
	const packages = names.map(readSource);
	checkPackages(
		version,
		packages.map((pkg) => pkg.version),
	);
	for (const [i, pkg] of packages.entries()) {
		if (!pkg.private || pkg.name !== `@folkstats/${names[i]}`)
			throw new Error(
				"Review the proposed package name and private source manifest.",
			);
	}
	if (readJson(join(root, "apps/server/package.json")).version !== version)
		throw new Error("Server and tag versions must match.");
}

export function inspectStage(directory, name) {
	const files = [];
	for (const entry of readdirSync(directory, {
		recursive: true,
		withFileTypes: true,
	})) {
		if (entry.isDirectory()) continue;
		if (!entry.isFile())
			throw new Error("Release contents must be regular files.");
		files.push(relative(directory, join(entry.parentPath, entry.name)));
	}
	checkContents(files, name);
	for (const file of files.filter(
		(path) => path.endsWith(".js") || path.endsWith(".d.ts"),
	)) {
		const built = readFileSync(join(directory, file), "utf8");
		if (
			/sourceMappingURL=|["']@(?:folkstats|molted-metrics)\/(?:api-client|core)["']/.test(
				built,
			)
		)
			throw new Error("Source maps and private workspace imports cannot ship.");
	}
	return files.sort();
}

function run(cmd, args, cwd, home, expected = 0) {
	// A fresh cache, no inherited npm settings or login, and never relay
	// subprocess output. Only inspect it locally for the named checks.
	const child = spawnSync(cmd, args, {
		cwd,
		env: {
			PATH: process.env.PATH,
			HOME: home,
			NPM_CONFIG_USERCONFIG: join(home, "empty-user"),
			NPM_CONFIG_GLOBALCONFIG: join(home, "empty-global"),
			NPM_CONFIG_CACHE: join(home, "cache"),
			NPM_CONFIG_OFFLINE: "true",
			NPM_CONFIG_IGNORE_SCRIPTS: "true",
			NPM_CONFIG_AUDIT: "false",
			NPM_CONFIG_FUND: "false",
			NPM_CONFIG_UPDATE_NOTIFIER: "false",
		},
		encoding: "utf8",
		timeout: 60000,
	});
	if (child.status !== expected)
		throw new Error(`Failed offline package check for ${args[0]}.`);
	return (expected === 0 ? child.stdout : child.stderr).trim();
}

async function bundleCli(stage) {
	// Reuse the pinned browser build dependency only at rehearsal time.
	const resolve = createRequire(packagePath("web", "package.json")).resolve;
	const { build } = await import(pathToFileURL(resolve("rolldown")).href);
	const result = await build({
		input: packagePath("cli", "dist/main.js"),
		platform: "node",
		logLevel: "silent",
		write: false,
		transform: { define: { MM_PACKAGED_CLI: "true" } },
		output: { format: "esm", codeSplitting: false },
	});
	const entry = result.output[0];
	if (
		result.output.length !== 1 ||
		entry?.type !== "chunk" ||
		!entry.code.startsWith("#!/usr/bin/env node") ||
		entry.imports.some((id) => !id.startsWith("node:")) ||
		entry.dynamicImports.length
	)
		throw new Error("The CLI must be one standalone executable.");
	// Both commands/version.js in the checkout and bin/main.js in the
	// tarball read ../../package.json relative to import.meta.url.
	mkdirSync(join(stage, "dist/bin"), { recursive: true });
	writeFileSync(join(stage, "dist/bin/main.js"), entry.code, { mode: 0o755 });
	const notices = [
		["core", "zod"],
		["api-client", "openapi-fetch"],
	].map(
		([pkg, dependency]) =>
			dependency +
			"\n\n" +
			readFileSync(
				packagePath(pkg, "node_modules", dependency, "LICENSE"),
				"utf8",
			),
	);
	writeFileSync(join(stage, "THIRD_PARTY_NOTICES.md"), notices.join("\n\n"));
	return {
		bin: {
			folkstats: "dist/bin/main.js",
			"molted-metrics": "dist/bin/main.js",
		},
		engines: { node: "26.14.0" },
	};
}

function copySdk(stage, name, pkg) {
	mkdirSync(join(stage, "dist"));
	const dist = packagePath(name, "dist");
	for (const entry of readdirSync(dist, { withFileTypes: true })) {
		if (name === "web" && entry.name === "raw" && entry.isDirectory()) continue;
		if (!entry.isFile())
			throw new Error("Unexpected SDK build directory or symlink.");
		copyFileSync(join(dist, entry.name), join(stage, "dist", entry.name));
	}
	const { main, types, exports, peerDependencies, peerDependenciesMeta } = pkg;
	return { main, types, exports, peerDependencies, peerDependenciesMeta };
}

async function pack(name, base, home) {
	const pkg = readSource(name);
	const stage = join(base, name);
	mkdirSync(stage);
	const fields =
		name === "cli" ? await bundleCli(stage) : copySdk(stage, name, pkg);
	const manifest = {
		name: pkg.name,
		version: pkg.version,
		type: "module",
		license: "MIT",
		...fields,
	};
	writeFileSync(
		join(stage, "package.json"),
		`${JSON.stringify(manifest, null, 2)}\n`,
	);
	copyFileSync(packagePath(name, "README.md"), join(stage, "README.md"));
	copyFileSync(join(root, "LICENSE"), join(stage, "LICENSE"));
	const wanted = inspectStage(stage, name);
	const [archive] = JSON.parse(
		run(
			"npm",
			[
				"pack",
				"--offline",
				"--ignore-scripts",
				"--json",
				"--pack-destination",
				base,
			],
			stage,
			home,
		),
	);
	const files = archive.files.map((file) => file.path).sort();
	checkContents(files, name);
	if (JSON.stringify(files) !== JSON.stringify(wanted))
		throw new Error("Packed files differ from the inspected stage.");
	return join(base, archive.filename);
}

export async function rehearsePackages(base, version) {
	checkSource(version);
	const home = join(base, "home"),
		consumer = join(base, "consumer");
	mkdirSync(home);
	mkdirSync(consumer);
	const archives = [];
	for (const name of names) archives.push(await pack(name, base, home));
	writeFileSync(
		join(consumer, "package.json"),
		JSON.stringify({
			name: "local-rehearsal",
			private: true,
			type: "module",
			version: "0.0.1",
		}),
	);
	run(
		"npm",
		[
			"install",
			"--offline",
			"--ignore-scripts",
			"--no-audit",
			"--no-fund",
			...archives,
		],
		consumer,
		home,
	);
	const installed = names.map((name) => {
		const path = join(consumer, "node_modules", "@folkstats", name);
		inspectStage(path, name);
		return readJson(join(path, "package.json")).version;
	});
	checkPackages(version, installed);
	const bins = ["folkstats", "molted-metrics"].map((command) =>
		join(consumer, "node_modules/.bin", command),
	);
	const [cli] = bins.map((bin) => {
		const reported = run(bin, ["--version"], consumer, home);
		const help = run(bin, ["--help"], consumer, home);
		if (
			reported !== version ||
			run(bin, ["version"], consumer, home) !== `folkstats ${version}` ||
			JSON.parse(run(bin, ["version", "--json"], consumer, home)).cli !==
				version ||
			!help.startsWith("Usage: folkstats ") ||
			!help.includes("validate")
		)
			throw new Error(
				"The installed CLI has the wrong version or command registry.",
			);
		if (
			!run(bin, ["setup"], consumer, home, 2).includes("--existing") ||
			existsSync(join(consumer, ".molted-metrics"))
		)
			throw new Error("An installed CLI must refuse checkout-only setup.");
		return reported;
	});
	writeFileSync(
		join(consumer, "metrics.config.json"),
		JSON.stringify({
			version: 1,
			site: { slug: "studio" },
			privacy: { mode: "privacy", require_consent: true },
		}),
	);
	for (const bin of bins) run(bin, ["validate"], consumer, home);
	run(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`
 import {accessSync} from "node:fs";
 import {createClient} from "@folkstats/node";
 import {scriptFile} from "@folkstats/web";
 import {init} from "@folkstats/web/browser";
 import {trackClicks} from "@folkstats/web/clicks";
 accessSync(scriptFile);
 if(typeof createClient!=="function"||typeof init!=="function"||typeof trackClicks!=="function")process.exitCode=1;`,
		],
		consumer,
		home,
	);
	return { cli, packages: installed, archives };
}
