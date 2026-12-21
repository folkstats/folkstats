import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	appendFileSync,
	copyFileSync,
	mkdtempSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { checkNotes, checkVersions, versionOf } from "./checks.mjs";
import { checkSource, rehearsePackages } from "./packages.mjs";

const root = new URL("../../", import.meta.url);
const { values } = parseArgs({
	options: {
		tag: { type: "string" },
		"packages-only": { type: "boolean" },
		"keep-packages": { type: "boolean" },
	},
});
const server = JSON.parse(
	readFileSync(new URL("apps/server/package.json", root), "utf8"),
);
const { GITHUB_REF, DOCKER_CONTEXT, COMPOSE_FILE } = process.env;
if (values["packages-only"] && values["keep-packages"])
	throw new Error("Keeping tarballs requires an image check.");
const ciTag = GITHUB_REF?.startsWith("refs/tags/")
	? GITHUB_REF.slice("refs/tags/".length)
	: undefined;
if (ciTag && (values.tag || values["packages-only"]))
	throw new Error(
		"A tagged rehearsal cannot override or skip the image check.",
	);
const tag = ciTag ?? values.tag ?? `v${server.version}`;
const version = versionOf(tag);
checkSource(version);
checkNotes(version, readFileSync(new URL("CHANGELOG.md", root), "utf8"));

function command(name, args, stage, input) {
	const result = spawnSync(name, args, {
		cwd: root,
		input,
		env: {
			PATH: process.env.PATH,
			HOME: process.env.HOME,
			DOCKER_CONTEXT,
			COMPOSE_FILE,
		},
		encoding: "utf8",
		timeout: 1200000,
		maxBuffer: 64 * 1024 * 1024,
	});
	if (result.status !== 0)
		throw new Error(`Failed local rehearsal step. Check ${stage}.`);
	return result.stdout.trim();
}

function inspect(section, ...files) {
	console.log(
		command(
			"python3",
			["-I", "-B", "scripts/release/standalone.py", section, ...files],
			`standalone ${section}`,
		),
	);
}
function checkImage(base, installed) {
	const project = `mm-release-${randomBytes(8).toString("hex")}`;
	const image = `${project}:${version}`;
	const commit = command("git", ["rev-parse", "--verify", "HEAD"], "checkout");
	if (!/^[a-f0-9]{40}$/.test(commit))
		throw new Error("Expected a commit hash.");
	const endpoint = command(
		"docker",
		["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
		"Docker context",
	);
	if (!endpoint.startsWith("unix://"))
		throw new Error("Use a local Docker Unix socket.");
	command(
		"pnpm",
		[
			"--filter",
			"@folkstats/server...",
			"--filter",
			"@folkstats/mcp...",
			"--filter",
			"@folkstats/dashboard...",
			"run",
			"build",
		],
		"standalone build",
	);
	inspect("outputs");
	// Ask BuildKit to apply its actual context filters using a scratch target.
	const context = join(base, "context.tar");
	command(
		"docker",
		[
			"build",
			"--network=none",
			"--output",
			`type=tar,dest=${context}`,
			"-f",
			"-",
			".",
		],
		"context export",
		"FROM scratch\nCOPY . /\n",
	);
	inspect("context", context);
	const file = join(base, "stack.env");
	command(
		process.execPath,
		["scripts/init-env.mjs", file],
		"temporary environment",
	);
	appendFileSync(
		file,
		[
			`METRICS_IMAGE=${image}`,
			`METRICS_COMMIT=${commit}`,
			"METRICS_PORT=0",
			"METRICS_PUBLIC_URL=http://127.0.0.1:3210",
			"METRICS_JOBS=off",
			"",
		].join("\n"),
	);
	const compose = (...args) =>
		command(
			"docker",
			["compose", "--project-name", project, "--env-file", file, ...args],
			`Compose ${args[0]}`,
		);
	console.log(`Building the local Compose image for ${tag}.`);
	compose("build", "server");
	try {
		const archive = join(base, "layers.tar");
		command(
			"docker",
			["image", "save", "--output", archive, image],
			"image export",
		);
		inspect("image", archive);
		compose("up", "--no-build", "--wait", "--wait-timeout", "240");
		const runningImage = command(
			"docker",
			[
				"inspect",
				"--format",
				"{{.Config.Image}}",
				compose("ps", "-q", "server"),
			],
			"running image tag",
		);
		if (runningImage !== image)
			throw new Error("The running server did not use this rehearsal image.");
		const health = JSON.parse(
			compose(
				"exec",
				"-T",
				"server",
				"node",
				"--input-type=module",
				"-e",
				`
 const response=await fetch("http://127.0.0.1:3210/health",{redirect:"error",signal:AbortSignal.timeout(10000)});
 if(response.status!==200)process.exit(1);
 const {status,version,commit}=await response.json();
 console.log(JSON.stringify({status,version,commit}));`,
			),
		);
		checkVersions({ tag, image: runningImage, commit, health, ...installed });
		console.log(
			"Image tag, running server and installed packages agree at " +
				version +
				" for commit " +
				commit +
				".",
		);
	} finally {
		compose("down", "--volumes", "--remove-orphans");
		command("docker", ["image", "rm", image], "local rehearsal image cleanup");
	}
}
const base = mkdtempSync(join(tmpdir(), "mm-rehearsal-"));
try {
	inspect("self-test");
	const installed = await rehearsePackages(base, version);
	inspect("packages", ...installed.archives);
	console.log(
		`Installed and checked three local packages offline at ${version}.`,
	);
	if (values["packages-only"])
		console.log("Image and running health were skipped.");
	else {
		checkImage(base, installed);
		if (values["keep-packages"]) {
			const dir = mkdtempSync(join(tmpdir(), "mm-packages-"));
			for (const path of installed.archives)
				copyFileSync(path, join(dir, basename(path)));
			console.log(`Local tarballs retained under ${dir}`);
		}
	}
	console.log("Dry run complete. Nothing was published.");
} finally {
	rmSync(base, { recursive: true, force: true });
}
