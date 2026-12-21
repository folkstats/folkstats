// Manual smoke for #95. Run after building the CLI. Uses Docker and one free
// loopback port. No caller credentials or repositories enter the fixture.
// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: standalone Docker harness
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { newOwner, signIn } from "./owner.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const cli = resolve(root, "packages/cli/dist/main.js");
const base = mkdtempSync(join(tmpdir(), "mm-setup-"));
const local = mkdtempSync(join(base, "local-"));
const remote = mkdtempSync(join(base, "remote-"));
const serverFile = join(local, ".molted-metrics/server.env");
const active = {
	PATH: process.env.PATH,
	HOME: process.env.HOME,
	DOCKER_CONTEXT: process.env.DOCKER_CONTEXT,
};
function check(ok, step) {
	if (!ok) throw new Error(step);
}
function cleanup() {
	if (existsSync(serverFile)) {
		const env = parseEnv(readFileSync(serverFile, "utf8"));
		const project = env.COMPOSE_PROJECT_NAME;
		check(/^mm-setup-[a-f0-9-]{36}$/.test(project), "unsafe teardown");
		const docker = (...args) =>
			spawnSync("docker", args, {
				cwd: root,
				env: active,
				stdio: "ignore",
				timeout: 120000,
			});
		check(
			docker(
				"compose",
				"--env-file",
				serverFile,
				"--project-name",
				project,
				"down",
				"-v",
				"--remove-orphans",
			).status === 0,
			"teardown",
		);
		docker("image", "rm", `${project}:local`);
	}
	rmSync(base, { recursive: true, force: true });
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
	process.once(signal, () => {
		cleanup();
		process.exit(1);
	});
const owner = newOwner();
const secrets = [owner.email, owner.password];
const listener = createServer();
await new Promise((r) => listener.listen(0, "127.0.0.1", r));
const port = String(listener.address().port);
await new Promise((r) => listener.close(r));
const origin = `http://127.0.0.1:${port}`;

function exercise(dir, argv, env, expected = 0, kill = false) {
	const result = spawnSync(process.execPath, [cli, ...argv, "--json"], {
		env: { ...active, ...env },
		cwd: dir,
		stdio: ["ignore", "pipe", "pipe"],
		encoding: "utf8",
		timeout: 660000,
	});
	const file = (name) => join(dir, ".molted-metrics", name);
	const saved = (name) =>
		existsSync(file(name)) ? readFileSync(file(name), "utf8") : "";
	for (const value of Object.values(parseEnv(saved("server.env"))).slice(0, 3))
		secrets.push(value);
	const repository = parseEnv(saved("repository.env"));
	if (repository.METRICS_API_KEY) secrets.push(repository.METRICS_API_KEY);
	const messages =
		result.stdout + result.stderr + saved("setup.json") + saved("site.json");
	for (const secret of secrets) check(!messages.includes(secret), "leak");
	check((statSync(file("setup.json")).mode & 0o777) === 0o600, "permissions");
	if (kill) {
		check(
			result.signal === "SIGKILL" && !repository.METRICS_API_KEY,
			"kill at site creation",
		);
		return;
	}
	check(result.status === expected, "unexpected exit");
	return { text: result.stdout, repository };
}
let stage = "local";
try {
	const env = {
		METRICS_PORT: port,
		METRICS_OWNER_EMAIL: owner.email,
		METRICS_OWNER_PASSWORD: owner.password,
		METRICS_SITE_SLUG: "local",
		METRICS_HOSTNAME: "local.example",
		METRICS_REQUIRE_CONSENT: "true",
	};
	const hook = join(base, "kill.mjs");
	writeFileSync(
		hook,
		'const real=fetch;globalThis.fetch=async req=>{const response=await real(req);if(req.method==="POST"&&new URL(req.url).pathname==="/v1/sites"&&response.status===201)process.kill(process.pid,"SIGKILL");return response}',
	);
	const args = ["setup", "--yes"];
	exercise(
		local,
		args,
		{ ...env, NODE_OPTIONS: `--import=${pathToFileURL(hook).href}` },
		0,
		true,
	);
	stage = "resume";
	const first = exercise(local, args, env);
	check(first.text === exercise(local, args, env).text, "local rerun");
	exercise(local, ["validate"], {});
	stage = "owner";
	const { headers } = await signIn(origin, owner);
	const api = async (path, body) => {
		const response = await fetch(origin + path, {
			method: body ? "POST" : "GET",
			headers: { ...headers, "content-type": "application/json" },
			body: body ? JSON.stringify(body) : undefined,
			signal: AbortSignal.timeout(10000),
			redirect: "manual",
		});
		check(response.ok, "operator call");
		return response.json();
	};
	const key = async (scopes) => {
		const { key } = await api("/v1/keys", { name: "setup fixture", scopes });
		secrets.push(key);
		return { METRICS_URL: origin, METRICS_API_KEY: key };
	};
	stage = "existing";
	const flags = [
		"setup",
		"--existing",
		"--hostname",
		"next.example",
		"--slug",
		"next",
		"--require-consent",
		"false",
		"--analytics-mode",
		"extended",
	];
	exercise(remote, flags, await key(["manage"]), 1);
	const access = await key(["read", "manage"]);
	const second = exercise(remote, flags, access);
	check(second.text === exercise(remote, flags, access).text, "existing rerun");
	exercise(remote, ["validate"], {});
	stage = "verify";
	const { sites } = await api("/v1/sites");
	check(
		sites.length === 2 &&
			sites.some(
				(s) =>
					s.slug === "local" &&
					s.settings.analytics_mode === "privacy" &&
					s.settings.require_consent === true,
			) &&
			sites.some(
				(s) =>
					s.slug === "next" &&
					s.settings.analytics_mode === "extended" &&
					s.settings.require_consent === false,
			),
		"modes",
	);
	const { keys } = await api("/v1/keys");
	check(keys.filter((k) => k.site_id !== null).length === 2, "key count");
	for (const [dir, entry, slug] of [
		[local, first, "local"],
		[remote, second, "next"],
	]) {
		const { repository } = entry;
		const listed = exercise(dir, ["sites", "list"], repository);
		const visible = JSON.parse(listed.text).sites;
		check(visible.length === 1 && visible[0].slug === slug, "restricted key");
		exercise(dir, ["plan"], repository);
	}
	console.log(
		"Setup smoke passed. Killed after site creation, resumed, repeated, scoped both keys and checked two plans.",
	);
} catch (error) {
	console.error(
		`Setup smoke failed at ${stage} (${["unexpected exit", "leak", "permissions", "kill at site creation", "restricted key", "key count", "modes", "operator call"].includes(error.message) ? error.message : "check failed"}).`,
	);
	process.exitCode = 1;
} finally {
	cleanup();
}
