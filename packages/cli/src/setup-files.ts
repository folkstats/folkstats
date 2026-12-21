import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Failure } from "./client.js";
import { inspectDestination, publishConfig } from "./config-file.js";

const unsafe = () =>
	new Failure(
		"Setup files must be owned, private and unchanged. Check .molted-metrics and metrics.config.json.",
	);
const own = (uid: number) => process.getuid?.() === uid;

// No shell and no interpolation of environment files. Refuse linked,
// group-readable and foreign files even when they have valid contents.
export async function saved(path: string) {
	const stat = await inspectDestination(path);
	if (!stat) return null;
	if (
		!own(Number(stat.uid)) ||
		(stat.mode & 0o777n) !== 0o600n ||
		stat.nlink !== 1n ||
		stat.size > 16384n
	)
		throw unsafe();
	const handle = await open(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const actual = await handle.stat({ bigint: true });
		if (
			stat.dev !== actual.dev ||
			stat.ino !== actual.ino ||
			stat.ctimeNs !== actual.ctimeNs
		)
			throw unsafe();
		return { text: await handle.readFile("utf8"), stat };
	} finally {
		await handle.close();
	}
}

export async function files(directory: string, target: object) {
	const folder = join(directory, ".molted-metrics");
	const file = (name: string) => join(folder, name);
	const config = join(directory, "metrics.config.json");
	const current = await saved(config);
	const prior = await lstat(folder).catch((error) => {
		if (error.code === "ENOENT") return null;
		throw unsafe();
	});
	if (!prior) {
		if (current) throw unsafe();
		await mkdir(folder, { mode: 0o700 });
	} else if (
		!prior.isDirectory() ||
		!own(prior.uid) ||
		(prior.mode & 0o777) !== 0o700
	)
		throw unsafe();
	const ignore = file(".gitignore");
	const rule = await saved(ignore);
	if (!rule) await publishConfig(ignore, "*\n", null);
	else if (rule.text !== "*\n") throw unsafe();
	const path = file("setup.json");
	const state = await saved(path);
	const binding = createHash("sha256")
		.update(JSON.stringify(target))
		.digest("hex");
	const nonce: string = state ? JSON.parse(state.text).nonce : randomUUID();
	const encoded = `${JSON.stringify({ version: 1, nonce, binding })}\n`;
	if (
		typeof nonce !== "string" ||
		!/^[a-f0-9-]{36}$/.test(nonce) ||
		(state && state.text !== encoded)
	)
		throw unsafe();
	const repository = file("repository.env");
	const repo = await saved(repository);
	if (!state) {
		if (current || repo || (await saved(file("server.env")))) throw unsafe();
		await publishConfig(path, encoded, null);
	}
	return { file, current, config, nonce, repository, repo };
}

export type Files = Awaited<ReturnType<typeof files>>;

// Docker resolves the build context in the shipped checkout, never the
// caller's project. The explicit env file also suppresses ambient .env.
// Only local Docker Desktop / default local daemon settings are inherited.
export async function localStack(
	storage: Files,
	port: string,
	env: Readonly<Record<string, string | undefined>>,
) {
	const path = storage.file("server.env");
	const project = `mm-setup-${storage.nonce}`;
	const previous = await saved(path);
	if (!previous && storage.repo) throw unsafe();
	const token =
		previous?.text.split("\n")[2]?.split("=")[1] ??
		randomBytes(32).toString("base64url");
	const prefix =
		previous?.text.split("\n").slice(0, 2).join("\n") ??
		[
			`POSTGRES_PASSWORD=${randomBytes(24).toString("hex")}`,
			`METRICS_ENCRYPTION_KEY=${randomBytes(32).toString("hex")}`,
		].join("\n");
	const content = [
		prefix,
		`METRICS_BOOTSTRAP_TOKEN=${token}`,
		`METRICS_PORT=${port}`,
		`COMPOSE_PROJECT_NAME=${project}`,
		`METRICS_IMAGE=${project}:local`,
		"",
	].join("\n");
	if (
		!/^POSTGRES_PASSWORD=[a-f0-9]{48}\nMETRICS_ENCRYPTION_KEY=[a-f0-9]{64}$/.test(
			prefix,
		) ||
		!/^[a-zA-Z0-9_-]{43}$/.test(token) ||
		(previous && previous.text !== content)
	)
		throw unsafe();
	if (!previous) await publishConfig(path, content, null);
	const cwd = fileURLToPath(new URL("../../../", import.meta.url));
	const docker = {
		PATH: env.PATH,
		HOME: env.HOME,
		DOCKER_CONTEXT: env.DOCKER_CONTEXT,
	};
	const context = spawnSync(
		"docker",
		["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
		{ env: docker, cwd, timeout: 10000, encoding: "utf8" },
	);
	if (context.status !== 0 || !context.stdout.trim().startsWith("unix://"))
		throw new Failure(
			"Local setup requires a Docker context with a local Unix socket.",
		);
	// Compose waits for the one-off migration before checking the server.
	// A fixed deadline here would report a slow upgrade as a failed one.
	const result = spawnSync(
		"docker",
		[
			"compose",
			"--env-file",
			path,
			"--project-name",
			project,
			"up",
			"--wait",
			"--no-recreate",
			...(previous ? [] : ["--build"]),
		],
		{
			cwd,
			env: docker,
			stdio: "ignore",
		},
	);
	if (result.status !== 0)
		throw new Failure(
			"Docker Compose could not start the local project. Check the migrate service, the shipped checkout, Docker and METRICS_PORT. Let any running migration finish before retrying.",
		);
	return token;
}
